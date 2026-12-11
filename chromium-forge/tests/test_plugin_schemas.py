"""Unit tests for Agent Plugins 1.0.0 & multi-platform manifest validator."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import sys
import tempfile
import unittest

FORGE_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = FORGE_ROOT.parent
if str(FORGE_ROOT) not in sys.path:
    sys.path.insert(0, str(FORGE_ROOT))

from forge.plugin_validator import (
    validate_agent_mcp_config,
    validate_agent_plugin_manifest,
    validate_all_repo_plugins,
    validate_plugin_bundle,
)

PLUGIN_SCHEMA_ID = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
MCP_SCHEMA_ID = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"


class TestPluginSchemas(unittest.TestCase):
    def test_validate_all_repo_plugins_passes(self) -> None:
        res = validate_all_repo_plugins(REPO_ROOT)
        self.assertTrue(res["ok"], f"Validation errors: {res['errors']}")
        self.assertEqual(res["errors"], [])
        self.assertIn("plugins/luminara-search", res["checked"])
        self.assertIn(".claude-plugin/plugin.json", res["checked"])
        self.assertIn(".claude-plugin/marketplace.json", res["checked"])
        self.assertIn(".mcp.json", res["checked"])
        self.assertIn("gemini-extension.json", res["checked"])
        self.assertIn("server.json", res["checked"])
        self.assertIn("plugins/adapters/cursor/.cursor-plugin/plugin.json", res["checked"])
        self.assertIn("plugins/adapters/codex/.codex-plugin/plugin.json", res["checked"])
        self.assertTrue(any(c.endswith("desktop-plugin/plugin.js") for c in res["checked"]))
        self.assertIn("plugins/adapters/pi/package.json", res["checked"])

    def test_validate_luminara_search_bundle_direct(self) -> None:
        bundle_dir = REPO_ROOT / "plugins" / "luminara-search"
        self.assertEqual(validate_plugin_bundle(bundle_dir), [])
        plugin_doc = json.loads((bundle_dir / "plugin.json").read_text(encoding="utf-8"))
        mcp_doc = json.loads((bundle_dir / "mcp.json").read_text(encoding="utf-8"))
        self.assertEqual(validate_agent_plugin_manifest(plugin_doc), [])
        self.assertEqual(validate_agent_mcp_config(mcp_doc), [])

    def test_plugin_manifest_rejects_unknown_top_level_and_author_keys(self) -> None:
        bad_doc = {
            "$schema": PLUGIN_SCHEMA_ID,
            "name": "luminara-search",
            "unexpectedKey": True,
        }
        errs = validate_agent_plugin_manifest(bad_doc)
        self.assertTrue(any("unexpectedKey" in e for e in errs), errs)

        bad_author = {
            "$schema": PLUGIN_SCHEMA_ID,
            "name": "luminara-search",
            "author": {"name": "Luminara", "twitter": "@luminara"},
        }
        errs_author = validate_agent_plugin_manifest(bad_author)
        self.assertTrue(any("twitter" in e for e in errs_author), errs_author)

    def test_plugin_manifest_rejects_bad_names(self) -> None:
        for bad_name in ("lum--inara", "lum..inara", "BadName", "-leading", "trailing-", "", "a" * 65):
            errs = validate_agent_plugin_manifest({"$schema": PLUGIN_SCHEMA_ID, "name": bad_name})
            self.assertTrue(errs, f"Expected rejection for name={bad_name!r}")

    def test_plugin_manifest_requires_exact_schema_const(self) -> None:
        errs = validate_agent_plugin_manifest(
            {"$schema": "https://agent-plugins.org/schemas/0.9.0/plugin.schema.json", "name": "ok-name"}
        )
        self.assertTrue(any("$schema" in e for e in errs), errs)

    def test_mcp_config_rejects_forbidden_env_keys(self) -> None:
        for bad_key in ("PLUGIN_ROOT", "PLUGIN_DATA"):
            doc = {
                "$schema": MCP_SCHEMA_ID,
                "mcpServers": {
                    "srv": {
                        "type": "stdio",
                        "command": "python",
                        "env": {bad_key: "/x"},
                    }
                },
            }
            errs = validate_agent_mcp_config(doc)
            self.assertTrue(any(bad_key in e for e in errs), errs)

    def test_mcp_config_rejects_bad_cwd_and_allows_valid_cwd(self) -> None:
        for valid_cwd in ("./bin", "${PLUGIN_ROOT}", "${PLUGIN_ROOT}/scripts", "${PLUGIN_DATA}/cache"):
            doc = {
                "$schema": MCP_SCHEMA_ID,
                "mcpServers": {"srv": {"type": "stdio", "command": "python", "cwd": valid_cwd}},
            }
            self.assertEqual(validate_agent_mcp_config(doc), [], f"Unexpected failure for {valid_cwd}")

        for bad_cwd in ("../escape", "/abs/path", "relative/dir", "./../escape"):
            doc = {
                "$schema": MCP_SCHEMA_ID,
                "mcpServers": {"srv": {"type": "stdio", "command": "python", "cwd": bad_cwd}},
            }
            errs = validate_agent_mcp_config(doc)
            self.assertTrue(errs, f"Expected rejection for cwd={bad_cwd!r}")

    def test_mcp_config_rejects_stdio_with_url_and_unknown_top_level(self) -> None:
        bad_one_of = {
            "$schema": MCP_SCHEMA_ID,
            "mcpServers": {
                "mixed": {
                    "type": "stdio",
                    "command": "python",
                    "url": "http://127.0.0.1:8796/api/agent/mcp",
                }
            },
        }
        errs = validate_agent_mcp_config(bad_one_of)
        self.assertTrue(errs, "Expected oneOf rejection for stdio + url")

        bad_top = {
            "$schema": MCP_SCHEMA_ID,
            "mcpServers": {},
            "extraRoot": 123,
        }
        top_errs = validate_agent_mcp_config(bad_top)
        self.assertTrue(any("extraRoot" in e for e in top_errs), top_errs)

    def test_desktop_plugin_js_has_zero_inner_html_and_validator_blocks_it(self) -> None:
        plugin_js_list = sorted((REPO_ROOT / "plugins" / "adapters").glob("*/desktop-plugin/plugin.js"))
        self.assertTrue(plugin_js_list)
        target_js = plugin_js_list[0]
        rel_js = target_js.relative_to(REPO_ROOT)
        content = target_js.read_text(encoding="utf-8")
        self.assertNotIn("." + "innerHTML", content)
        self.assertIn("document.createElement", content)
        self.assertIn("textContent", content)

        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            shutil.copytree(REPO_ROOT / "plugins", tmp_root / "plugins")
            for root_file in (".mcp.json", "gemini-extension.json", "server.json"):
                shutil.copy2(REPO_ROOT / root_file, tmp_root / root_file)
            shutil.copytree(REPO_ROOT / ".claude-plugin", tmp_root / ".claude-plugin")

            tampered_js = tmp_root / rel_js
            tampered_js.write_text(content + "\n// el." + "innerHTML = '<x/>';\n", encoding="utf-8")
            res = validate_all_repo_plugins(tmp_root)
            self.assertFalse(res["ok"])
            self.assertTrue(any("innerHTML" in e for e in res["errors"]), res["errors"])

    def test_validator_rejects_banned_unicode_dash_in_bundle(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            bundle = Path(tmp) / "luminara-search"
            shutil.copytree(REPO_ROOT / "plugins" / "luminara-search", bundle)
            skill_md = bundle / "skills" / "luminara-search" / "SKILL.md"
            skill_md.write_text(skill_md.read_text(encoding="utf-8") + "\nBad dash \u2014 here.\n", encoding="utf-8")
            errs = validate_plugin_bundle(bundle)
            self.assertTrue(any("banned Unicode dash" in e for e in errs), errs)

    def test_validator_blocks_path_escape_and_newline_extension_key(self) -> None:
        from forge.plugin_validator import validate_agent_plugin_manifest

        bad_ext = {
            "$schema": PLUGIN_SCHEMA_ID,
            "name": "luminara-search",
            "version": "5.0.0",
            "description": "Valid description",
            "extensions": {"com.luminara.test\n": {"k": 1}},
        }
        ext_errs = validate_agent_plugin_manifest(bad_ext)
        self.assertTrue(any("reverse-domain" in e for e in ext_errs), ext_errs)

        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            shutil.copytree(REPO_ROOT / "plugins", tmp_root / "plugins")
            for root_file in (".mcp.json", "gemini-extension.json", "server.json"):
                shutil.copy2(REPO_ROOT / root_file, tmp_root / root_file)
            shutil.copytree(REPO_ROOT / ".claude-plugin", tmp_root / ".claude-plugin")

            c_path = tmp_root / ".claude-plugin" / "plugin.json"
            c_doc = json.loads(c_path.read_text(encoding="utf-8"))
            c_doc["skills"] = "../escape"
            c_path.write_text(json.dumps(c_doc, indent=2), encoding="utf-8")
            res = validate_all_repo_plugins(tmp_root)
            self.assertFalse(res["ok"])
            self.assertTrue(any("invalid or missing within repo" in e for e in res["errors"]), res["errors"])


if __name__ == "__main__":
    unittest.main()
