"""Verify that capturing a shared page preserves its state and reports bounded results."""

from pathlib import Path
import unittest

from forge.agent_client import LuminaraAgentClient
from forge.benchmark_catalog import CatalogHandler, CatalogServer, browser_client, serving
from forge.extraction_recipe import project_rows
from forge.extractor import MAX_CAPTURE_BYTES, extract_structured_page
from forge.models import ForkProfile
from forge.verifier_agentic import find_chromium_binary


def table(rows):
    cells = ["<tr><th>SKU</th><th>Price</th></tr>"]
    cells.extend("<tr>" + "".join(f"<td>{cell}</td>" for cell in row) + "</tr>" for row in rows)
    return "<table>" + "".join(cells) + "</table>"


class ReadDocumentCaptureTests(unittest.TestCase):
    def test_absent_cells_and_explicit_empty_strings_survive_projection(self):
        result = extract_structured_page(table([["short"], ["empty", ""], ["", ""], []]), "https://example.test")
        self.assertFalse(result["capture_incomplete"])
        rows = [{k: v for k, v in row.items() if k != "_source_url"} for row in result["rows"]]
        self.assertEqual(rows, [{"SKU": "short"}, {"SKU": "empty", "Price": ""}, {"SKU": "", "Price": ""}, {}])
        schema = {"properties": {"SKU": {"type": "string"}, "Price": {"type": "string"}}, "required": ["SKU", "Price"]}
        shaped, validation = project_rows(result["rows"], schema)
        self.assertEqual(shaped, [{"SKU": "empty", "Price": ""}, {"SKU": "", "Price": ""}])
        self.assertEqual([(e["row"], e["field"]) for e in validation["errors"]], [(0, "Price"), (3, "SKU"), (3, "Price")])

    def test_boundary_counts_and_utf8_input_size(self):
        small = table([["SKU", "x" * 300]] * 59)
        self.assertFalse(extract_structured_page(small)["capture_incomplete"])
        self.assertFalse(extract_structured_page(" " * MAX_CAPTURE_BYTES)["capture_incomplete"])
        for partial in (
            small + table([["another", "2"], ["last", "3"]]),
            table([["SKU", "x" * 301]]),
            table([["SKU", "x"]] * 60),
            table([["SKU", "1"]] * 2) + "🌎" * (MAX_CAPTURE_BYTES // 4),
            table([["SKU", "1", "unexpected extra cell"]]),
            table([["SKU", "1"]]) * 7,
            "<table><tr>" + "<th>x</th>" * 41 + "</tr></table>",
            "<ul>" + "<li>link</li>" * 26 + "</ul>",
            "<a href='https://shop.test'>listing</a>" * 26,
        ):
            with self.subTest(size=len(partial)):
                self.assertTrue(extract_structured_page(partial)["capture_incomplete"])

    def test_live_scoped_extract_preserves_attributes_and_dialog_functions(self):
        binary = find_chromium_binary(Path(__file__).resolve().parents[1], ForkProfile())
        if not binary:
            self.skipTest("Portable Chromium required for live capture")
        html = (
            "<!doctype html><meta charset=utf-8><title>Capture</title>" + table([["item", "9"]]) +
            "<button id='mark' data-luminara-idx='page-owned'>Inspect</button>"
            "<aside id='__luminara_agent_hud'>page-owned</aside><dialog open>Operator dialog</dialog>"
            "<script>window.originalDialogs = [window.alert, window.confirm, window.prompt]</script>"
        )
        state = """({
            mark: document.querySelector('#mark').getAttribute('data-luminara-idx'),
            hud: document.querySelector('#__luminara_agent_hud')?.textContent,
            dialogOpen: document.querySelector('dialog').open,
            original: [alert, confirm, prompt].every((fn, i) => fn === window.originalDialogs[i]),
            dialogHook: Boolean(window.__luminaraDialogHooked)
        })"""
        server = CatalogServer(("127.0.0.1", 0), CatalogHandler)
        server.reset({"/read": html.encode()})
        with serving(server) as origin, browser_client(binary) as (_, _, runtime):
            tid = runtime.cdp.open_tab("about:blank", background=True)["target_id"]
            runtime.cdp.navigate(tid, origin + "/read")
            grant = runtime.shared_tabs.issue({"target_id": tid})
            scoped = LuminaraAgentClient(grant["base_url"], token=grant["token"])
            before = runtime.cdp.evaluate_js(tid, state)
            self.assertEqual(before["mark"], "page-owned")
            self.assertTrue(before["original"] and before["dialogOpen"])
            extracted = scoped.extract(target_id=grant["target_id"])["data"]["extracted"]
            self.assertEqual(extracted["rows"][0]["SKU"], "item")
            self.assertFalse(extracted["capture_incomplete"])
            self.assertEqual(runtime.cdp.evaluate_js(tid, state), before)
            runtime.cdp.evaluate_js(tid, "document.body.append('🌎'.repeat(63000)); true")
            truncated = scoped.extract(target_id=grant["target_id"])["data"]["extracted"]
            self.assertTrue(truncated["capture_incomplete"])
            schema = {"properties": {"SKU": {"type": "string"}}, "required": ["SKU"]}
            projected = scoped.extract(target_id=grant["target_id"], schema=schema, save_recipe=True)
            self.assertFalse(projected["ok"])
            self.assertEqual(projected["structured_data"], [])
            self.assertEqual(projected["schema_validation"]["errors"][0]["code"], "incomplete_capture")
            self.assertNotIn("recipe", projected)
            repair = scoped.repair(target_id=grant["target_id"], schema=schema,
                                   evidence=[{"field": "SKU", "code": "missing_field"}])["data"]["repair"]
            self.assertEqual((repair["status"], repair["model_calls"]), ("unresolved", 0))
            self.assertIsNone(repair["recipe"])
            self.assertEqual(runtime.cdp.evaluate_js(tid, state), before)


if __name__ == "__main__":
    unittest.main()
