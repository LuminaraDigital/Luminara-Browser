"""Pure-stdlib validator for Agent Plugins 1.0.0 and multi-platform manifests."""

from __future__ import annotations

from functools import lru_cache
import json
from pathlib import Path
import re
from typing import Any

_ENCODING = "utf-8"
_SCHEMAS_DIR = Path(__file__).resolve().parent / "schemas"
_BANNED_DASH_RE = re.compile("[\u2013\u2014\u2015]")
_INNER_HTML_RE = re.compile(r"\.innerHTML\b")
_REVERSE_DOMAIN_RE = re.compile(r"^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$")


@lru_cache(maxsize=4)
def _load_schema(filename: str) -> dict[str, Any]:
    path = _SCHEMAS_DIR / filename
    return json.loads(path.read_text(encoding=_ENCODING))


def _check_text_hygiene(text: str, label: str) -> list[str]:
    errors: list[str] = []
    if _BANNED_DASH_RE.search(text):
        errors.append(f"{label}: contains banned Unicode dash (U+2013/U+2014/U+2015)")
    if _INNER_HTML_RE.search(text):
        errors.append(f"{label}: contains forbidden .innerHTML reference")
    return errors


def _read_json_file(path: Path, label: str, errors: list[str]) -> dict[str, Any] | None:
    if not path.is_file():
        errors.append(f"{label}: missing file {path.as_posix()}")
        return None
    raw = path.read_text(encoding=_ENCODING)
    errors.extend(_check_text_hygiene(raw, label))
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        errors.append(f"{label}: invalid JSON ({exc})")
        return None
    if not isinstance(data, dict):
        errors.append(f"{label}: JSON root must be an object")
        return None
    return data


def _is_str_dict(val: Any) -> bool:
    return isinstance(val, dict) and all(isinstance(k, str) and isinstance(v, str) for k, v in val.items())


def validate_agent_plugin_manifest(doc: dict[str, Any]) -> list[str]:
    """Validate a plugin.json dict against pinned agent-plugins.org 1.0.0 plugin.schema.json."""
    if not isinstance(doc, dict):
        return ["plugin.json: root must be a JSON object"]
    schema = _load_schema("plugin.schema.json")
    props = schema["properties"]
    errors: list[str] = []

    for req in schema.get("required", []):
        if req not in doc:
            errors.append(f"plugin.json: missing required property '{req}'")
    if schema.get("additionalProperties") is False:
        for key in doc:
            if key not in props:
                errors.append(f"plugin.json: unknown property '{key}' (additionalProperties is false)")

    expected_schema = props["$schema"]["const"]
    if "$schema" in doc and doc["$schema"] != expected_schema:
        errors.append(f"plugin.json: $schema must equal '{expected_schema}'")

    name = doc.get("name")
    if "name" in doc:
        name_spec = props["name"]
        if not isinstance(name, str):
            errors.append("plugin.json: 'name' must be a string")
        else:
            if len(name) < name_spec["minLength"] or len(name) > name_spec["maxLength"]:
                errors.append("plugin.json: 'name' length must be between 1 and 64")
            if "\n" in name or "\r" in name or not re.fullmatch(name_spec["pattern"], name):
                errors.append("plugin.json: 'name' violates schema pattern")

    for str_field in ("version", "description", "homepage", "repository", "license"):
        if str_field in doc and not isinstance(doc[str_field], str):
            errors.append(f"plugin.json: '{str_field}' must be a string")

    if "author" in doc:
        author = doc["author"]
        author_spec = props["author"]
        if not isinstance(author, dict):
            errors.append("plugin.json: 'author' must be an object")
        else:
            for akey, aval in author.items():
                if akey not in author_spec["properties"]:
                    errors.append(f"plugin.json: unknown author property '{akey}'")
                elif not isinstance(aval, str):
                    errors.append(f"plugin.json: author.{akey} must be a string")

    if "keywords" in doc:
        kw = doc["keywords"]
        if not isinstance(kw, list) or not all(isinstance(item, str) for item in kw):
            errors.append("plugin.json: 'keywords' must be an array of strings")

    if "extensions" in doc:
        ext = doc["extensions"]
        if not isinstance(ext, dict):
            errors.append("plugin.json: 'extensions' must be an object")
        else:
            for ns, payload in ext.items():
                if not isinstance(ns, str) or "\n" in ns or "\r" in ns or not _REVERSE_DOMAIN_RE.fullmatch(ns):
                    errors.append(f"plugin.json: extension key '{ns}' must be a reverse-domain namespace")
                if not isinstance(payload, dict):
                    errors.append(f"plugin.json: extensions['{ns}'] must be an object")
    return errors


def _validate_stdio_server(srv_name: str, cfg: dict[str, Any], spec: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    props = spec["properties"]
    for req in spec.get("required", []):
        if req not in cfg:
            errors.append(f"mcpServers.{srv_name}: missing required property '{req}'")
    if spec.get("additionalProperties") is False:
        for key in cfg:
            if key not in props:
                errors.append(f"mcpServers.{srv_name}: unknown stdio property '{key}'")
    if cfg.get("type") != props["type"]["const"]:
        errors.append(f"mcpServers.{srv_name}: type must be 'stdio'")
    cmd = cfg.get("command")
    if "command" in cfg and (not isinstance(cmd, str) or len(cmd) < props["command"]["minLength"]):
        errors.append(f"mcpServers.{srv_name}: 'command' must be a non-empty string")
    if "args" in cfg:
        args = cfg["args"]
        if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
            errors.append(f"mcpServers.{srv_name}: 'args' must be an array of strings")
    if "env" in cfg:
        env = cfg["env"]
        forbidden = set(props["env"]["propertyNames"]["not"]["enum"])
        if not _is_str_dict(env):
            errors.append(f"mcpServers.{srv_name}: 'env' must map strings to strings")
        else:
            for ek in env:
                if ek in forbidden:
                    errors.append(f"mcpServers.{srv_name}: env forbids reserved key '{ek}'")
    if "cwd" in cfg:
        cwd = cfg["cwd"]
        cwd_pat = props["cwd"]["pattern"]
        if not isinstance(cwd, str) or "\n" in cwd or "\r" in cwd or not re.match(cwd_pat, cwd):
            errors.append(f"mcpServers.{srv_name}: 'cwd' violates containment pattern")
        elif ".." in cwd.replace("\\", "/").split("/"):
            errors.append(f"mcpServers.{srv_name}: 'cwd' must not contain '..' traversal")
    return errors


def _validate_url_server(srv_name: str, cfg: dict[str, Any], spec: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    props = spec["properties"]
    expected_type = props["type"]["const"]
    for req in spec.get("required", []):
        if req not in cfg:
            errors.append(f"mcpServers.{srv_name}: missing required property '{req}'")
    if spec.get("additionalProperties") is False:
        for key in cfg:
            if key not in props:
                errors.append(f"mcpServers.{srv_name}: unknown {expected_type} property '{key}'")
    if cfg.get("type") != expected_type:
        errors.append(f"mcpServers.{srv_name}: type must be '{expected_type}'")
    url = cfg.get("url")
    if "url" in cfg and (not isinstance(url, str) or len(url) < props["url"]["minLength"]):
        errors.append(f"mcpServers.{srv_name}: 'url' must be a non-empty string")
    if "headers" in cfg and not _is_str_dict(cfg["headers"]):
        errors.append(f"mcpServers.{srv_name}: 'headers' must map strings to strings")
    return errors


def validate_agent_mcp_config(doc: dict[str, Any]) -> list[str]:
    """Validate an mcp.json dict against pinned agent-plugins.org 1.0.0 mcp.schema.json."""
    if not isinstance(doc, dict):
        return ["mcp.json: root must be a JSON object"]
    schema = _load_schema("mcp.schema.json")
    props = schema["properties"]
    defs = schema["$defs"]
    errors: list[str] = []

    for req in schema.get("required", []):
        if req not in doc:
            errors.append(f"mcp.json: missing required property '{req}'")
    if schema.get("additionalProperties") is False:
        for key in doc:
            if key not in props:
                errors.append(f"mcp.json: unknown property '{key}' (additionalProperties is false)")

    expected_schema = props["$schema"]["const"]
    if "$schema" in doc and doc["$schema"] != expected_schema:
        errors.append(f"mcp.json: $schema must equal '{expected_schema}'")

    servers = doc.get("mcpServers")
    if "mcpServers" in doc:
        if not isinstance(servers, dict):
            errors.append("mcp.json: 'mcpServers' must be an object")
        else:
            for srv_name, srv_cfg in servers.items():
                if not isinstance(srv_name, str) or not srv_name:
                    errors.append("mcp.json: server key must be a non-empty string")
                    continue
                if not isinstance(srv_cfg, dict):
                    errors.append(f"mcpServers.{srv_name}: must be an object")
                    continue
                variants = [
                    ("stdio", _validate_stdio_server(srv_name, srv_cfg, defs["stdioServer"])),
                    ("streamable-http", _validate_url_server(srv_name, srv_cfg, defs["streamableHttpServer"])),
                    ("sse", _validate_url_server(srv_name, srv_cfg, defs["sseServer"])),
                ]
                passing = [v for v in variants if not v[1]]
                if len(passing) != 1:
                    srv_type = srv_cfg.get("type")
                    matched_errs = [errs for kind, errs in variants if kind == srv_type]
                    if matched_errs and matched_errs[0]:
                        errors.extend(matched_errs[0])
                    else:
                        errors.append(f"mcpServers.{srv_name}: must match exactly one of stdio, streamable-http, sse")
    return errors


def validate_plugin_bundle(bundle_dir: Path) -> list[str]:
    """Validate an agent-plugins.org 1.0.0 bundle directory (plugin.json, mcp.json, skills, hygiene)."""
    if not bundle_dir.is_dir():
        return [f"bundle missing directory: {bundle_dir.as_posix()}"]
    errors: list[str] = []
    plugin_doc = _read_json_file(bundle_dir / "plugin.json", f"{bundle_dir.name}/plugin.json", errors)
    if plugin_doc is not None:
        errors.extend(validate_agent_plugin_manifest(plugin_doc))

    mcp_path = bundle_dir / "mcp.json"
    if mcp_path.is_file():
        mcp_doc = _read_json_file(mcp_path, f"{bundle_dir.name}/mcp.json", errors)
        if mcp_doc is not None:
            errors.extend(validate_agent_mcp_config(mcp_doc))

    skills_dir = bundle_dir / "skills"
    if skills_dir.is_dir():
        for child in sorted(skills_dir.iterdir()):
            if child.is_dir() and not (child / "SKILL.md").is_file():
                errors.append(f"{bundle_dir.name}/skills/{child.name}: missing SKILL.md")

    for ext in ("*.json", "*.md", "*.js", "*.mjs", "*.yaml", "*.yml"):
        for fpath in sorted(bundle_dir.rglob(ext)):
            rel = fpath.relative_to(bundle_dir).as_posix()
            errors.extend(_check_text_hygiene(fpath.read_text(encoding=_ENCODING), f"{bundle_dir.name}/{rel}"))
    return errors


def _resolve_contained_path(base_dir: Path, rel: Any, repo_root: Path) -> Path | None:
    if not isinstance(rel, str) or not rel.strip() or "\n" in rel or "\r" in rel:
        return None
    if Path(rel).is_absolute():
        return None
    target = (base_dir / rel).resolve()
    if not target.is_relative_to(repo_root):
        return None
    return target


def _validate_rel_targets(doc: dict[str, Any], base_dir: Path, repo_root: Path, label: str, errors: list[str]) -> None:
    for field in ("mcpServers", "skills"):
        val = doc.get(field)
        items = val if isinstance(val, list) else ([val] if isinstance(val, str) else [])
        for rel in items:
            target = _resolve_contained_path(base_dir, rel, repo_root)
            if target is None or not target.exists():
                errors.append(f"{label}: '{field}' path invalid or missing within repo: {rel}")


def validate_all_repo_plugins(repo_root: Path) -> dict[str, Any]:
    """Validate all shipped plugin bundles and platform adapters across the repository."""
    root = repo_root.resolve()
    errors: list[str] = []
    checked: list[str] = []

    def _record(rel: str) -> Path:
        checked.append(rel)
        return root / rel

    # 1. Agent Plugins 1.0.0 bundles under plugins/ (excluding plugins/adapters)
    plugins_root = root / "plugins"
    if not plugins_root.is_dir():
        errors.append("plugins/: directory missing")
    else:
        for child in sorted(plugins_root.iterdir()):
            if child.is_dir() and child.name != "adapters" and (child / "plugin.json").is_file():
                rel = f"plugins/{child.name}"
                checked.append(rel)
                errors.extend(validate_plugin_bundle(child))

    # 2. Claude Code & T3 Code manifests
    claude_plugin = _read_json_file(_record(".claude-plugin/plugin.json"), ".claude-plugin/plugin.json", errors)
    if claude_plugin is not None:
        for key in ("name", "version", "description", "license"):
            if not isinstance(claude_plugin.get(key), str) or not claude_plugin.get(key):
                errors.append(f".claude-plugin/plugin.json: '{key}' must be a non-empty string")
        _validate_rel_targets(claude_plugin, root, root, ".claude-plugin/plugin.json", errors)

    mkt = _read_json_file(_record(".claude-plugin/marketplace.json"), ".claude-plugin/marketplace.json", errors)
    if mkt is not None:
        if not isinstance(mkt.get("name"), str) or not isinstance(mkt.get("owner"), dict):
            errors.append(".claude-plugin/marketplace.json: requires 'name' and 'owner' object")
        plist = mkt.get("plugins")
        if not isinstance(plist, list) or not plist:
            errors.append(".claude-plugin/marketplace.json: 'plugins' must be a non-empty array")
        else:
            for item in plist:
                src = item.get("source") if isinstance(item, dict) else None
                src_path = _resolve_contained_path(root, src, root)
                if src_path is None or not src_path.is_dir():
                    errors.append(f".claude-plugin/marketplace.json: invalid plugin source '{src}'")

    root_mcp = _read_json_file(_record(".mcp.json"), ".mcp.json", errors)
    if root_mcp is not None:
        srvs = root_mcp.get("mcpServers")
        if not isinstance(srvs, dict) or not srvs:
            errors.append(".mcp.json: 'mcpServers' must be a non-empty object")

    # 3. Gemini CLI extension & MCP Registry server.json
    gem = _read_json_file(_record("gemini-extension.json"), "gemini-extension.json", errors)
    if gem is not None:
        for key in ("name", "version", "description"):
            if not isinstance(gem.get(key), str) or not gem.get(key):
                errors.append(f"gemini-extension.json: '{key}' must be a non-empty string")
        if not isinstance(gem.get("mcpServers"), dict) or not gem["mcpServers"]:
            errors.append("gemini-extension.json: 'mcpServers' must be a non-empty object")
        ctx_file = gem.get("contextFileName")
        if "contextFileName" in gem:
            ctx_path = _resolve_contained_path(root, ctx_file, root)
            if ctx_path is None or not ctx_path.is_file():
                errors.append(f"gemini-extension.json: contextFileName invalid or missing: {ctx_file}")

    srv_json = _read_json_file(_record("server.json"), "server.json", errors)
    if srv_json is not None:
        if "2025-12-11/server.schema.json" not in str(srv_json.get("$schema", "")):
            errors.append("server.json: $schema must reference 2025-12-11/server.schema.json")
        if not isinstance(srv_json.get("name"), str) or "/" not in srv_json["name"]:
            errors.append("server.json: 'name' must use namespace/name format")
        if not srv_json.get("packages") and not srv_json.get("remotes"):
            errors.append("server.json: must define 'packages' or 'remotes'")

    # 4. Dynamic platform adapter validation under plugins/adapters/*
    adapters_dir = plugins_root / "adapters"
    if adapters_dir.is_dir():
        for adapter_dir in sorted(d for d in adapters_dir.iterdir() if d.is_dir()):
            aname = adapter_dir.name
            for sub_name in (".cursor-plugin", ".codex-plugin"):
                manifest = adapter_dir / sub_name / "plugin.json"
                if manifest.is_file():
                    rel = f"plugins/adapters/{aname}/{sub_name}/plugin.json"
                    doc = _read_json_file(_record(rel), rel, errors)
                    if doc is not None:
                        if not isinstance(doc.get("name"), str) or not doc.get("name"):
                            errors.append(f"{rel}: 'name' must be a non-empty string")
                        _validate_rel_targets(doc, adapter_dir, root, rel, errors)

            cfg_yaml = adapter_dir / "config.snippet.yaml"
            if cfg_yaml.is_file():
                rel = f"plugins/adapters/{aname}/config.snippet.yaml"
                checked.append(rel)
                hy_txt = cfg_yaml.read_text(encoding=_ENCODING)
                errors.extend(_check_text_hygiene(hy_txt, rel))
                if "search_backend: exa" not in hy_txt or "EXA_BASE_URL" not in hy_txt:
                    errors.append(f"{rel}: missing Exa backend settings")

            desk_js = adapter_dir / "desktop-plugin" / "plugin.js"
            if desk_js.is_file():
                rel = f"plugins/adapters/{aname}/desktop-plugin/plugin.js"
                checked.append(rel)
                hjs_txt = desk_js.read_text(encoding=_ENCODING)
                errors.extend(_check_text_hygiene(hjs_txt, rel))
                if "/plugin-sdk" not in hjs_txt or "register(" not in hjs_txt:
                    errors.append(f"{rel}: missing plugin-sdk register()")

            pkg_path = adapter_dir / "package.json"
            if pkg_path.is_file():
                rel = f"plugins/adapters/{aname}/package.json"
                pkg_doc = _read_json_file(_record(rel), rel, errors)
                if pkg_doc is not None and isinstance(pkg_doc.get("pi"), dict):
                    pi_cfg = pkg_doc["pi"]
                    for field in ("extensions", "skills"):
                        arr = pi_cfg.get(field)
                        if not isinstance(arr, list) or not arr:
                            errors.append(f"{rel}: pi.{field} must be a non-empty array")
                        else:
                            for tgt in arr:
                                resolved = _resolve_contained_path(adapter_dir, tgt, root)
                                if resolved is None or not resolved.exists():
                                    errors.append(f"{rel}: invalid or missing pi.{field} target '{tgt}'")

            idx_mjs = adapter_dir / "index.mjs"
            if idx_mjs.is_file():
                rel = f"plugins/adapters/{aname}/index.mjs"
                checked.append(rel)
                errors.extend(_check_text_hygiene(idx_mjs.read_text(encoding=_ENCODING), rel))

    return {"ok": not errors, "errors": errors, "checked": checked}
