"""Project live rows and teach or reuse declarative extraction recipes."""

from .extraction_recipe import build_recipe, project_rows, replay_recipe
from .extraction_repair import repair_recipe


def project_sources(items, body):
    accepted, errors = [], []
    total = 0
    for item in items:
        url, rows = item.get("url", ""), item.get("rows", [])
        total += len(rows)
        if item.get("status") != "COMPLETED":
            errors.append({"code": "source_failed", "source_url": url, "field": "", "row": None, "row_id": ""})
            continue
        part = project_extraction(rows, url, body, capture_incomplete=item.get("capture_incomplete", False))
        accepted.extend(part["structured_data"])
        errors.extend(part["schema_validation"]["errors"])
    return {"structured_data": accepted, "schema_validation": {"valid": not errors, "row_count": total,
            "valid_row_count": len(accepted), "errors": errors}}


def project_extraction(rows, source_url, body, store=None, *, capture_incomplete=False):
    if capture_incomplete and any(body.get(key) for key in ("schema", "recipe", "recipe_id")):
        return {"structured_data": [], "schema_validation": {
            "valid": False, "row_count": len(rows), "valid_row_count": 0,
            "errors": [{"code": "incomplete_capture", "field": "", "row": None, "row_id": "", "source_url": source_url}]}}
    recipe = body.get("recipe")
    if "recipe_id" in body:
        if store is None:
            raise ValueError("Supply the inline recipe for this connection")
        recipe = store.load_extraction_recipe(body["recipe_id"])
    if recipe is not None:
        shaped, validation = replay_recipe(rows, recipe, source_url)
    elif body.get("schema") is not None:
        shaped, validation = project_rows(rows, body["schema"], source_url)
    else:
        return {}
    result = {"structured_data": shaped, "schema_validation": validation}
    if body.get("save_recipe") and not rows:
        validation["valid"] = False
        validation["errors"].append({"code": "no_records", "source_url": source_url, "field": "",
                                     "row": None, "row_id": ""})
    if body.get("save_recipe") and validation["valid"]:
        recipe = build_recipe(rows, body["schema"], source_url)
        result["recipe"] = recipe
        if store is not None:
            result["recipe_id"] = store.save_extraction_recipe(recipe)
    return result


def prepare_repair(rows, source_url, body, *, cancelled, router=None, capture_incomplete=False):
    if capture_incomplete:
        return {"status": "unresolved", "recipe": None, "sample": [], "mapping": {}, "steps": 0,
                "model_calls": 0, "tokens": 0, "provider": "deterministic", "errors": [{"code": "incomplete_capture"}]}
    result = repair_recipe(rows, body["schema"], source_url, body["evidence"],
                           max_steps=body.get("max_steps", 2), max_tokens=body.get("max_tokens", 1024),
                           cancelled=cancelled, router=router)
    if result["status"] == "repaired":
        sample, validation = replay_recipe(rows, result["recipe"], source_url)
        result.update(structured_data=sample, schema_validation=validation)
    return result
