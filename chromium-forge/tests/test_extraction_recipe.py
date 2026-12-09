import json
import math
import unittest

from forge.extraction_recipe import RecipeValidationError, build_recipe, project_rows, replay_recipe


SOURCE = "https://Shop.Example:443/catalog/first"
SCHEMA = {
    "type": "object",
    "properties": {"sku": {"type": "string"}, "unit_price": {"type": "number"}},
    "required": ["sku", "unit_price"],
}
SAMPLE = [{"SKU": "catalog-item", "Unit Price": "2.50"}]


class ProjectionTests(unittest.TestCase):
    def test_literal_json_scalars_and_table_cells(self):
        types = {"text": "string", "rank": "integer", "paid": "boolean", "price": "number", "discount": "null"}
        schema = {"type": "array", "items": {
            "type": "object", "properties": {k: {"type": v} for k, v in types.items()}, "required": list(types),
        }}
        rows = [
            {"text": "", "rank": "0", "paid": "false", "price": "1.25e1", "discount": "null", "_source_url": SOURCE},
            {"text": "second", "rank": 2.0, "paid": True, "price": 42, "discount": None, "extra": "ignore"},
        ]
        shaped, report = project_rows(rows, schema)
        self.assertEqual(shaped, [
            {"text": "", "rank": 0, "paid": False, "price": 12.5, "discount": None},
            {"text": "second", "rank": 2, "paid": True, "price": 42, "discount": None},
        ])
        self.assertEqual(report, {"row_count": 2, "valid_row_count": 2, "valid": True, "errors": []})

    def test_field_failures_identify_source_and_row_without_returning_wrong_records(self):
        rows = SAMPLE + [
            {"SKU": "absent"},
            {"SKU": "ambiguous", "unit-price": "50", "Unit Price": "51"},
            {"SKU": "wrong", "Unit Price": "$2.50", "_source_url": "https://shop.example/next"},
            {"sku": "catalog-item", "unit_price": 2.5},
            "invalid",
        ]
        shaped, report = project_rows(rows, SCHEMA, SOURCE)
        self.assertEqual(shaped, [{"sku": "catalog-item", "unit_price": 2.5}])
        self.assertFalse(report["valid"])
        self.assertEqual(report["row_count"], 6)
        self.assertEqual(report["valid_row_count"], 1)
        errors = report["errors"]
        self.assertEqual([(e["field"], e["code"]) for e in errors], [
            ("unit_price", "missing_field"), ("unit_price", "ambiguous_field"), ("unit_price", "wrong_type"),
            ("", "duplicate_row"), ("", "invalid_row"),
        ])
        self.assertEqual([e["row"] for e in errors], [1, 2, 3, 4, 5])
        self.assertEqual(len({e["row_id"] for e in errors if e["row_id"]}), 5)
        self.assertEqual(errors[0]["source_url"], SOURCE)
        self.assertEqual(errors[2]["source_url"], "https://shop.example/next")
        self.assertEqual(project_rows(rows, SCHEMA, SOURCE)[1], report)

    def test_wrong_scalar_types_never_become_records(self):
        for kind, bad in (
            ("integer", [True, 1.25, "01", "1,000"]),
            ("number", [False, "Infinity", "1e9999", "1e-9999", "0.1234567890123456789", math.nan, math.inf, []]),
            ("boolean", ["False", 0, None]),
            ("string", [None, 0, {}]),
            ("null", ["", "None", 0]),
        ):
            with self.subTest(kind=kind):
                schema = {"properties": {"value": {"type": kind}}}
                shaped, report = project_rows([{"value": value} for value in bad], schema)
                self.assertEqual(shaped, [])
                self.assertEqual([e["code"] for e in report["errors"]], ["wrong_type"] * len(bad))

    def test_constraints_are_never_silently_ignored(self):
        for schema in (
            {**SCHEMA, "required": ["unknown"]}, {**SCHEMA, "required": ["sku", "sku"]},
            {**SCHEMA, "additionalProperties": False}, {"type": "array", "minItems": 1, "items": SCHEMA},
            {"properties": {"sku": {"type": "string", "pattern": "x"}}},
            {"properties": {"sku": {"type": "integer", "minimum": 1}}},
            {"properties": {"sku": {"type": ["string", "null"]}}},
            {"properties": {"list": {"type": "array"}}}, {"properties": {"_source_url": {"type": "string"}}},
        ):
            with self.subTest(schema=schema), self.assertRaises(ValueError):
                project_rows([], schema)

    def test_two_output_fields_cannot_silently_share_one_source_column(self):
        schema = {"properties": {"unit_price": {"type": "number"}, "unit-price": {"type": "number"}}}
        shaped, report = project_rows(SAMPLE, schema, SOURCE)
        self.assertEqual(shaped, [])
        self.assertEqual([(e["field"], e["code"]) for e in report["errors"]],
                         [("unit_price", "ambiguous_field"), ("unit-price", "ambiguous_field")])
        with self.assertRaises(ValueError):
            build_recipe(SAMPLE, schema, SOURCE, {"unit_price": "Unit Price", "unit-price": "Unit Price"})


class RecipeTests(unittest.TestCase):
    def test_current_values_across_pages_without_sample_storage(self):
        recipe = build_recipe(SAMPLE, SCHEMA, SOURCE)
        self.assertEqual(recipe["origin"], "https://shop.example")
        self.assertEqual(recipe["mapping"], {"sku": "SKU", "unit_price": "Unit Price"})
        self.assertNotIn("catalog-item", json.dumps(recipe))
        fresh = [{"SKU": "new-item", "Unit Price": "8.75", "new annotation": "ignore"}]
        shaped, report = replay_recipe(fresh, json.loads(json.dumps(recipe)), "https://shop.example/second")
        self.assertEqual(shaped, [{"sku": "new-item", "unit_price": 8.75}])
        self.assertTrue(report["valid"])

    def test_replay_checks_required_and_previously_present_optional_columns(self):
        changed = [{"SKU": "new-item", "Unit_Price": "8.75"}]
        for schema in (SCHEMA, {**SCHEMA, "required": ["sku"]}):
            with self.subTest(schema=schema):
                recipe = build_recipe(SAMPLE, schema, SOURCE)
                shaped, report = replay_recipe(changed, recipe, SOURCE)
                self.assertEqual(shaped, [])
                self.assertFalse(report["valid"])
                self.assertEqual(report["valid_row_count"], 0)
                self.assertEqual([(e["field"], e["code"]) for e in report["errors"]], [("unit_price", "layout_drift")])
                self.assertEqual(replay_recipe([], recipe, SOURCE)[1]["errors"][0]["code"], "no_records")

    def test_explicit_literal_mapping_must_verify_for_every_sample(self):
        changed = [{"Model": "a", "Price": "22"}]
        proposed = {"sku": "Model", "unit_price": "Price"}
        recipe = build_recipe(changed, SCHEMA, SOURCE, proposed)
        self.assertEqual(recipe["mapping"], proposed)
        for rows, mapping in (
            ([], proposed), (changed, {}), (changed, {"sku": "_source_url", "unit_price": "Price"}),
            (changed, {**proposed, "undeclared": "Price"}), (changed, {**proposed, "sku": {"selector": "td"}}),
            (changed + changed, proposed), (changed + [{"Price": 3}], proposed),
            (changed + [{"Model": "b", "Price": "free"}], proposed),
        ):
            with self.subTest(rows=rows, mapping=mapping), self.assertRaises(ValueError):
                build_recipe(rows, SCHEMA, SOURCE, mapping)

    def test_origin_and_stored_recipe_contract(self):
        recipe = build_recipe(SAMPLE, SCHEMA, SOURCE)
        for address in ("http://shop.example", "https://shop.example:0", "https://shop.example:8443",
                        "https://elsewhere.example", "https://shop.example.", "https://user@shop.example",
                        "file:///catalog", "https://shop.example\\@elsewhere.example"):
            with self.subTest(address=address), self.assertRaises(ValueError):
                replay_recipe(SAMPLE, recipe, address)
        for invalid in ({**recipe, "version": True}, {**recipe, "script": "extra"}, {**recipe, "mapping": {}},
                        {**recipe, "mapping": {"sku": "_source_url", "unit_price": "Unit Price"}}):
            with self.subTest(recipe=invalid), self.assertRaises(ValueError):
                replay_recipe(SAMPLE, invalid, SOURCE)
        unrelated = [{**SAMPLE[0], "_source_url": "https://unrelated.example/products"}]
        shaped, report = replay_recipe(unrelated, recipe, SOURCE)
        self.assertEqual(shaped, [])
        self.assertEqual(report["errors"][0]["code"], "origin_mismatch")
        with self.assertRaises(ValueError):
            build_recipe(unrelated, SCHEMA, SOURCE)
        ipv6 = build_recipe(SAMPLE, SCHEMA, "http://[::1]:80/a")
        self.assertEqual(ipv6["origin"], "http://[::1]")
        self.assertTrue(replay_recipe(SAMPLE, ipv6, "http://[::1]/b")[1]["valid"])

    def test_repair_error_exposes_only_origin_checked_and_mapped_rows(self):
        rows = [
            {"Item": "verified", "Value": "5.50"},
            {"Item": "private", "Value": "77", "_source_url": "https://unrelated.example"},
            {"Item": "invalid", "Value": "text"},
        ]
        with self.assertRaises(RecipeValidationError) as error:
            build_recipe(rows, SCHEMA, SOURCE, {"sku": "Item", "unit_price": "Value"})
        self.assertEqual(error.exception.valid_rows, [{"sku": "verified", "unit_price": 5.5}])
        report = error.exception.report
        self.assertEqual([e["code"] for e in report["errors"]], ["origin_mismatch", "wrong_type"])
        self.assertNotIn("private", json.dumps(report))


if __name__ == "__main__":
    unittest.main()
