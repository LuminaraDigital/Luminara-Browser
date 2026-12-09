"""Read-only repair contracts, budget enforcement and replay on fresh rows."""

import io
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

from forge.extraction_recipe import replay_recipe
from forge.extraction_repair import repair_recipe
from forge.llm_client import CompletionLimitError, call_llm_completion


SOURCE = "https://catalog.test/page/one"
SCHEMA = {"type": "object", "properties": {"SKU": {"type": "string"}, "Price": {"type": "number"}},
          "required": ["SKU", "Price"]}
ROWS = [{"Product code": "A-01", "Unit Price": "12.5", "_source_url": SOURCE}]
RENAMED = [{"Warehouse key": "PRIVATE-VALUE", "Price": "10"}]
ROUTER = SimpleNamespace(get_runtime_config=lambda: {"configured": True, "provider": "custom",
                                                       "base_url": "https://model.test/v1"})
CALL = "forge.extraction_repair.call_llm_completion"


class RepairTests(unittest.TestCase):
    def test_aliases_validate_and_replay_on_second_page(self):
        result = repair_recipe(ROWS, SCHEMA, SOURCE, [], max_steps=1, max_tokens=0, router=ROUTER)
        self.assertEqual((result["status"], result["steps"], result["tokens"], result["model_calls"]),
                         ("repaired", 1, 0, 0))
        self.assertEqual(result["mapping"], {"SKU": "Product code", "Price": "Unit Price"})
        self.assertEqual(result["sample"], [{"SKU": "A-01", "Price": 12.5}])
        url = "https://catalog.test/page/two"
        rows, validation = replay_recipe([{"Product code": "B-02", "Unit Price": "25", "_source_url": url}],
                                         result["recipe"], url)
        self.assertTrue(validation["valid"])
        self.assertEqual(rows, [{"SKU": "B-02", "Price": 25}])
        with self.assertRaises(ValueError):
            replay_recipe(ROWS, result["recipe"], "https://other.test/two")

    def test_opt_in_model_receives_only_columns_schema_and_failed_field_names(self):
        with patch(CALL, return_value='{"SKU":"Warehouse key"}') as provider:
            result = repair_recipe(RENAMED, SCHEMA, SOURCE,
                [{"field": "SKU", "value": "PRIVATE-EVIDENCE", "source_url": SOURCE}], router=ROUTER)
        self.assertEqual(result["status"], "repaired")
        self.assertEqual((result["provider"], result["steps"], result["model_calls"]), ("custom", 2, 1))
        self.assertLessEqual(result["tokens"], 1024)
        request = provider.call_args.kwargs
        self.assertTrue(request["bounded"])
        self.assertEqual(json.loads(request["user_prompt"]), {
            "fields": {"SKU": "string"}, "columns": ["Warehouse key"], "failed_fields": ["SKU"]})
        self.assertEqual(result["sample"][0]["SKU"], "PRIVATE-VALUE")

    def test_exhaustion_and_offline_ambiguity_do_not_call_model(self):
        with patch(CALL) as model:
            for limits, status in [({"max_steps": 0}, "exhausted"), ({"max_steps": 1}, "exhausted"),
                                   ({"max_tokens": 1}, "exhausted"), ({"router": None}, "unresolved")]:
                with self.subTest(limits=limits):
                    args = {"router": ROUTER, **limits}
                    result = repair_recipe(RENAMED, SCHEMA, SOURCE, [], **args)
                    self.assertEqual((result["status"], result["model_calls"]), (status, 0))
            model.assert_not_called()

    def test_cancelled_before_and_after_provider_never_returns_a_recipe(self):
        with patch(CALL) as model:
            before = repair_recipe(RENAMED, SCHEMA, SOURCE, [], router=ROUTER, cancelled=lambda: True)
            model.assert_not_called()
            self.assertEqual((before["status"], before["steps"]), ("cancelled", 0))
            model.return_value = '{"SKU":"Warehouse key"}'
            after = repair_recipe(RENAMED, SCHEMA, SOURCE, [], router=ROUTER,
                                  cancelled=lambda: model.called)
            self.assertEqual((after["status"], after["recipe"], after["sample"], after["model_calls"]),
                             ("cancelled", None, [], 1))

    def test_only_observed_source_columns_can_be_proposed(self):
        for reply, status in [('{"action":"click"}', "unresolved"), ('{"SKU":"_source_url"}', "unresolved"),
                              ('{"SKU":"Price"}', "unresolved"), ('{"SKU":[]}', "unresolved"),
                              ("not JSON", "unresolved"), ("x" * 8200, "exhausted")]:
            with self.subTest(reply=reply[:30]), patch(CALL, return_value=reply):
                result = repair_recipe(RENAMED, SCHEMA, SOURCE, [], router=ROUTER)
                self.assertEqual((result["status"], result["recipe"]), (status, None))

    def test_incompatible_sample_returns_failure_without_teaching(self):
        result = repair_recipe([{"SKU": "A-01", "Price": "twelve"}], SCHEMA, SOURCE, [])
        self.assertEqual((result["status"], result["recipe"]), ("unresolved", None))
        self.assertEqual(result["errors"][0]["code"], "wrong_type")

    def test_partial_sample_only_contains_origin_checked_rows_valid_under_the_new_mapping(self):
        other = "https://unshared.test/private"
        rows = ROWS + [{"Product code": "Foreign", "Unit Price": "50", "_source_url": other},
                       {"Product code": "Bad", "Unit Price": "twelve"}]
        result = repair_recipe(rows, SCHEMA, SOURCE, [])
        self.assertEqual((result["status"], result["recipe"], result["sample"]),
                         ("unresolved", None, [{"SKU": "A-01", "Price": 12.5}]))
        self.assertEqual([item["code"] for item in result["errors"]], ["origin_mismatch", "wrong_type"])
        self.assertNotIn(other, json.dumps(result))

    def test_provider_limit_retains_accounting_and_reports_exhaustion(self):
        with patch(CALL, side_effect=CompletionLimitError("Provider reached output cap")):
            result = repair_recipe(RENAMED, SCHEMA, SOURCE, [], router=ROUTER)
        self.assertEqual((result["status"], result["model_calls"]), ("exhausted", 1))
        self.assertGreater(result["tokens"], 0)

    def test_foreign_row_headers_are_never_sent_to_provider(self):
        rows = RENAMED + [{"Secret field": "value", "_source_url": "https://another.test/"}]
        with patch(CALL, return_value='{"SKU":"Warehouse key"}') as model:
            result = repair_recipe(rows, SCHEMA, SOURCE, [], router=ROUTER)
        self.assertNotIn("Secret field", model.call_args.kwargs["user_prompt"])
        self.assertEqual(result["status"], "unresolved")


class BoundedProviderTests(unittest.TestCase):
    def complete(self, provider):
        return call_llm_completion(provider, api_key="", model="fixture", base_url="https://model.test/v1",
                                   user_prompt="Field names", max_tokens=9, bounded=True, json_mode=True)

    def test_provider_payloads_include_exact_requested_limit(self):
        for provider, reply in [
            ("gemini", {"candidates": [{"content": {"parts": [{"text": "{}"}]}}]}),
            ("anthropic", {"content": [{"type": "text", "text": "{}"}]}),
            ("openai", {"choices": [{"message": {"content": "{}"}}]}),
        ]:
            with self.subTest(provider=provider), patch("forge.llm_client._post_json_no_redirect", return_value=reply) as post:
                self.assertEqual(self.complete(provider), "{}")
                body = post.call_args.args[1]
                cap = body["generationConfig"]["maxOutputTokens"] if provider == "gemini" else body["max_tokens"]
                self.assertEqual(cap, 9)
                self.assertEqual(post.call_args.kwargs["max_bytes"], 65536)

    def test_response_byte_limit_and_no_hidden_retries(self):
        with patch("forge.llm_client._NO_REDIRECT_OPENER.open", return_value=io.BytesIO(b"a" * 65537)):
            with self.assertRaisesRegex(ValueError, "byte budget"):
                self.complete("openai")
        with patch("forge.llm_client._post_json_no_redirect", side_effect=HTTPError("", 400, "", {}, None)) as post:
            with self.assertRaises(HTTPError):
                self.complete("openai")
            post.assert_called_once()

    def test_provider_truncation_record_is_exhaustion(self):
        for name, data in [("gemini", {"candidates": [{"finishReason": "MAX_TOKENS"}]}),
                           ("anthropic", {"stop_reason": "max_tokens"}),
                           ("custom", {"choices": [{"finish_reason": "length"}]})]:
            with self.subTest(name=name), patch("forge.llm_client._post_json_no_redirect", return_value=data):
                with self.assertRaises(CompletionLimitError):
                    self.complete(name)

    def test_missing_scalar_or_malformed_provider_choices_return_typed_repair_failure(self):
        for provider, key in [("custom", "choices"), ("gemini", "candidates")]:
            router = SimpleNamespace(get_runtime_config=lambda: {"configured": True, "provider": provider,
                                                                 "base_url": "https://model.test/v1"})
            for payload in [{}, {key: 3}, {key: {}}, {key: [None]}, {key: [{}]}]:
                with self.subTest(provider=provider, payload=payload), patch(
                    "forge.llm_client._post_json_no_redirect", return_value=payload
                ) as post:
                    result = repair_recipe(RENAMED, SCHEMA, SOURCE, [], router=router)
                    self.assertEqual((result["status"], result["errors"]), ("unresolved", [{"code": "provider_failure"}]))
                    self.assertEqual((result["provider"], result["model_calls"]), (provider, 1))
                    post.assert_called_once()
