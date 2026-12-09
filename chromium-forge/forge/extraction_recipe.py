"""Validate scalar table projections and replay verified column mappings on fresh rows."""

from collections import defaultdict
from copy import deepcopy
from decimal import Decimal, InvalidOperation
import hashlib
import math
import re
from urllib.parse import urlsplit

_SCALARS = ("string", "integer", "number", "boolean", "null")
_NUMBER = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[Ee][+-]?[0-9]+)?\Z")
_INT = re.compile(r"-?(?:0|[1-9][0-9]*)\Z")
_ANNOTATIONS = {"title", "description"}


class RecipeValidationError(ValueError):
    """Expose only rows validated against both the learned mapping and origin."""

    def __init__(self, valid_rows, report):
        self.valid_rows = valid_rows
        self.report = report
        first = report["errors"][0]
        super().__init__(f"Recipe sample failed validation: {first['field']} {first['code']}")


def _keywords(obj, allowed):
    if not isinstance(obj, dict):
        raise ValueError("Schema nodes must be objects")
    unknown = obj.keys() - allowed - _ANNOTATIONS
    if unknown:
        raise ValueError(f"Unsupported schema keyword: {min(unknown)}")
    for key in _ANNOTATIONS & obj.keys():
        if not isinstance(obj[key], str):
            raise ValueError(f"Schema {key} must be a string")


def _column(value):
    return isinstance(value, str) and bool(value.strip()) and not value.startswith("_")


def schema_fields(schema):
    """Return field types and required names, rejecting unsupported constraints."""
    if not isinstance(schema, dict):
        raise ValueError("schema must be an object")
    if schema.get("type") == "array":
        _keywords(schema, {"type", "items"})
        schema = schema.get("items")
    _keywords(schema, {"type", "properties", "required"})
    if schema.get("type", "object") != "object":
        raise ValueError("Expected an object or an array of objects")
    properties = schema.get("properties")
    if not isinstance(properties, dict) or not properties or not all(_column(name) for name in properties):
        raise ValueError("Schema properties must specify named, non-metadata fields")
    required = schema.get("required", [])
    if (not isinstance(required, list) or any(not isinstance(key, str) or key not in properties for key in required)
            or len(set(required)) != len(required)):
        raise ValueError("Schema required must list distinct declared properties")
    for name, rule in properties.items():
        _keywords(rule, {"type"})
        if rule.get("type") not in _SCALARS:
            raise ValueError(f"Property {name!r} requires one supported scalar type")
    return {name: rule["type"] for name, rule in properties.items()}, set(required)


def canonical_origin(url):
    """Serialize the origin of a browser-reported HTTP(S) page URL."""
    if not isinstance(url, str) or any(c.isspace() or ord(c) < 32 or c == "\\" for c in url):
        raise ValueError("Expected a browser-serialized HTTP(S) source URL")
    parts = urlsplit(url)
    if (parts.scheme not in {"http", "https"} or parts.username is not None or parts.password is not None
            or not parts.hostname or not parts.hostname.isascii() or "%" in parts.hostname):
        raise ValueError("Expected a browser-serialized HTTP(S) source origin without credentials")
    # Browser origins preserve trailing DNS dots, IPv6 brackets and port zero.
    host = f"[{parts.hostname}]" if ":" in parts.hostname else parts.hostname
    port = parts.port
    default = 443 if parts.scheme == "https" else 80
    return f"{parts.scheme}://{host}" + (f":{port}" if port is not None and port != default else "")


def _value(raw, kind):
    if kind == "string" and isinstance(raw, str):
        return raw
    if kind == "integer":
        if type(raw) is int:
            return raw
        if type(raw) is float and raw.is_integer():
            return int(raw)
        if isinstance(raw, str) and _INT.fullmatch(raw):
            return int(raw)
    if kind == "number":
        if type(raw) is int:
            return raw
        if isinstance(raw, str) and _NUMBER.fullmatch(raw):
            if _INT.fullmatch(raw):
                return int(raw)
            parsed = float(raw)
            try:
                if math.isfinite(parsed) and Decimal(str(parsed)) == Decimal(raw):
                    return parsed
            except InvalidOperation:
                pass
        if type(raw) is float and math.isfinite(raw):
            return raw
    if kind == "boolean":
        if type(raw) is bool:
            return raw
        if isinstance(raw, str) and raw in ("true", "false"):
            return raw == "true"
    if kind == "null" and (raw is None or raw == "null"):
        return None
    raise ValueError("wrong_type")


def normalized_column(key):
    """Match table headings independently of case, spaces and punctuation."""
    return "".join(char for char in key.casefold() if char.isalnum())


def _field_map(columns, fields, overrides):
    normalized = defaultdict(list)
    for name in columns:
        normalized[normalized_column(name)].append(name)
    mapping, ambiguous = {}, set()
    for name in fields:
        if name in overrides:
            mapping[name] = overrides[name]
        elif name in columns:
            mapping[name] = name
        else:
            key = normalized_column(name)
            matches = normalized.get(key, []) if key else []
            if len(matches) == 1:
                mapping[name] = matches[0]
            elif matches:
                ambiguous.add(name)
    consumers = defaultdict(list)
    for field, column in mapping.items():
        consumers[column].append(field)
    for group in consumers.values():
        if len(group) > 1:
            ambiguous.update(group)
    return mapping, ambiguous


def _validate_mapping(mapping, fields):
    if not isinstance(mapping, dict) or mapping.keys() - fields.keys() or not all(_column(v) for v in mapping.values()):
        raise ValueError("Mapping must bind declared fields to literal public column names")
    if len(set(mapping.values())) != len(mapping):
        raise ValueError("Each mapped field requires its own source column")


def _project(rows, fields, required, source_url, *, mapping=None, origin=None):
    if not isinstance(rows, list):
        raise ValueError("Rows must be an array")
    accepted, errors, seen = [], [], set()
    missing_columns = {mapping[name] for name in fields if name not in required} if mapping is not None else set()
    for idx, row in enumerate(rows):
        source = row.get("_source_url", source_url) if isinstance(row, dict) else source_url
        source = source if isinstance(source, str) else ""
        row_id = hashlib.sha256(f"{source}\0{idx}".encode("utf-8", errors="backslashreplace")).hexdigest()[:16]
        evidence = {"row": idx, "row_id": row_id, "source_url": source}
        if not isinstance(row, dict):
            errors.append({**evidence, "field": "", "code": "invalid_row"})
            continue
        if origin is not None:
            try:
                matches_origin = source == source_url or canonical_origin(source) == origin
            except ValueError:
                matches_origin = False
            if not matches_origin:
                errors.append({**evidence, "field": "", "code": "origin_mismatch"})
                continue
        missing_columns.difference_update(row)
        column_map, ambiguous = (mapping, set()) if mapping is not None else _field_map(
            {name for name in row if _column(name)}, fields, {})
        shaped, row_errors = {}, []
        for name, kind in fields.items():
            column = column_map.get(name)
            if name in ambiguous:
                row_errors.append({"field": name, "code": "ambiguous_field"})
            elif column is None or column not in row:
                if name in required:
                    row_errors.append({"field": name, "code": "layout_drift" if mapping is not None else "missing_field"})
            else:
                try:
                    shaped[name] = _value(row[column], kind)
                except ValueError:
                    row_errors.append({"field": name, "code": "wrong_type", "expected_type": kind, "column": column})
        if not row_errors:
            key = tuple(shaped.items())
            if key in seen:
                row_errors.append({"field": "", "code": "duplicate_row"})
            else:
                seen.add(key)
                accepted.append(shaped)
        errors.extend({**evidence, **error} for error in row_errors)
    if mapping is not None and (not rows or missing_columns):
        # An optional column may be absent from some rows, but must remain
        # observable somewhere on the current page to verify the learned layout.
        accepted = []
        missing = [name for name in fields if mapping[name] in missing_columns]
        errors.extend(
            {"code": "layout_drift" if rows else "no_records", "field": name,
             "row": None, "row_id": "", "source_url": source_url}
            for name in (missing if rows else [""])
        )
    return accepted, {"valid": not errors, "row_count": len(rows), "valid_row_count": len(accepted), "errors": errors}


def project_rows(rows, schema, source_url=""):
    """Return the valid rows and diagnostics. Deduplicate by the complete typed projection."""
    fields, required = schema_fields(schema)
    return _project(rows, fields, required, source_url)


def build_recipe(rows, schema, source_url, mapping=None):
    """Compile literal column names from verified rows. Store no sampled values."""
    fields, _ = schema_fields(schema)
    overrides = {} if mapping is None else mapping
    _validate_mapping(overrides, fields)
    if not isinstance(rows, list) or not rows or any(not isinstance(row, dict) for row in rows):
        raise ValueError("A recipe requires non-empty sample rows")
    columns = {key for row in rows for key in row if _column(key)}
    verified, ambiguous = _field_map(columns, fields, overrides)
    if ambiguous or set(verified) != set(fields) or not columns.issuperset(verified.values()):
        raise ValueError("Each recipe field needs one verified source column")
    recipe = {"version": 1, "origin": canonical_origin(source_url), "schema": deepcopy(schema), "mapping": verified}
    shaped, report = replay_recipe(rows, recipe, source_url)
    if not report["valid"]:
        raise RecipeValidationError(shaped, report)
    return recipe


def replay_recipe(rows, recipe, source_url):
    """Apply a stored mapping to current rows, validating its origin and typed fields again."""
    if (not isinstance(recipe, dict) or set(recipe) != {"version", "origin", "schema", "mapping"}
            or type(recipe["version"]) is not int or recipe["version"] != 1):
        raise ValueError("Unsupported recipe structure or version")
    origin = canonical_origin(source_url)
    if recipe["origin"] != origin:
        raise ValueError("Recipe cannot be applied outside its verified origin")
    fields, required = schema_fields(recipe["schema"])
    mapping = recipe["mapping"]
    _validate_mapping(mapping, fields)
    if set(mapping) != set(fields):
        raise ValueError("Stored mapping must bind every declared field")
    return _project(rows, fields, required, source_url, mapping=mapping, origin=origin)
