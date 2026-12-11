"""W3C WebMCP (`document.modelContext` & `navigator.modelContext`) Runtime (`forge/webmcp.py`).

Implements the Nov 2026 W3C Web Machine Learning CG WebMCP specification inside Luminara Browser:
1. Imperative API (`document.modelContext` + backward-compatible `navigator.modelContext` alias):
   Extends `EventTarget` (`toolchange`, `toolactivated`, `toolcancel`, `ToolActivatedEvent`,
   `ToolCancelEvent`) and provides `registerTool` (with `AbortSignal` & `exposedTo`),
   `waitForToolsUntil`, `getTools`, `executeTool`, `unregisterTool`, `provideContext`, `clearContext`.
2. Declarative HTML API (`<form toolname="..." tooldescription="...">`) + Automatic Semantic
   Form Compiler: Synthesizes zero-vision-token typed MCP tools from standard HTML forms.
3. Protocol Security Integration: Reuses `forge.protocol_security` (`scan_tool_poisoning`,
   `ToolManifestPinStore`, `check_shadowing`, `ContextDesensitizer`) and `fence_untrusted` to
   block poisoned, shadowed, or rug-pulled tools, gate `consequentialHint`, and scrub/fence
   `untrustedContentHint` outputs.
"""

from __future__ import annotations

import ipaddress
import json
import re
from typing import Any
import urllib.parse

from .cdp_client import (
    _INTERNAL_CONTROL_PORTS,
    CDPBridge,
    CDPError,
    _is_loopback_or_unspecified_host,
    validate_navigation_url,
)
from .perception_refs import fence_untrusted
from .protocol_security import (
    CORE_PROTECTED_TOOL_NAMES,
    ContextDesensitizer,
    ToolManifestPinStore,
    check_shadowing,
    scan_tool_poisoning,
)

MAX_ARG_STR_LEN = 4096

WEBMCP_BOOTSTRAP_JS = r"""
(() => {
  if (window.__luminaraWebMCP) return;
  const MAX_REGISTERED_TOOLS = 64;
  const registry = new Map();
  const pendingPromises = new Set();
  let pageContext = {};

  const BaseEvent = (typeof Event === 'function') ? Event : function(type) { this.type = type; };
  class ToolActivatedEvent extends BaseEvent {
    constructor(type = 'toolactivated', init = {}) { super(type, init); this.toolName = String((init && init.toolName) || ''); }
  }
  class ToolCancelEvent extends BaseEvent {
    constructor(type = 'toolcancel', init = {}) { super(type, init); this.toolName = String((init && init.toolName) || ''); }
  }
  if (typeof globalThis !== 'undefined') {
    if (typeof globalThis.ToolActivatedEvent === 'undefined') globalThis.ToolActivatedEvent = ToolActivatedEvent;
    if (typeof globalThis.ToolCancelEvent === 'undefined') globalThis.ToolCancelEvent = ToolCancelEvent;
  }

  function cloneSchema(schema) {
    try { return JSON.parse(JSON.stringify(schema || { type: 'object', properties: {} })); }
    catch (_e) { return { type: 'object', properties: {} }; }
  }
  function cloneOptionalSchema(schema) {
    if (!schema || typeof schema !== 'object') return null;
    try { return JSON.parse(JSON.stringify(schema)); } catch (_e) { return null; }
  }
  function normalizeAnnotations(ann) {
    const a = (ann && typeof ann === 'object') ? ann : {};
    return {
      readOnlyHint: Boolean(a.readOnlyHint), untrustedContentHint: Boolean(a.untrustedContentHint),
      consequentialHint: Boolean(a.consequentialHint), debugging: Boolean(a.debugging)
    };
  }
  function serializeResult(val) {
    if (val === undefined) return '';
    if (val === null || typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return val;
    try { return JSON.parse(JSON.stringify(val)); } catch (_e) { return String(val); }
  }
  function toPublicTool(entry) {
    const out = {
      name: entry.name, title: entry.title || '', description: entry.description || '',
      inputSchema: cloneSchema(entry.inputSchema), annotations: normalizeAnnotations(entry.annotations),
      origin: entry.origin || (typeof location !== 'undefined' ? location.origin : ''),
      source: entry.source || 'imperative', execute: entry.execute
    };
    if (entry.outputSchema) out.outputSchema = cloneSchema(entry.outputSchema);
    if (entry.exposedTo != null) out.exposedTo = entry.exposedTo;
    return out;
  }

  const BaseTarget = (typeof EventTarget === 'function') ? EventTarget : class {
    constructor() { this._ls = new Map(); }
    addEventListener(t, fn) { if (typeof fn === 'function') { if (!this._ls.has(t)) this._ls.set(t, new Set()); this._ls.get(t).add(fn); } }
    removeEventListener(t, fn) { if (this._ls.has(t)) this._ls.get(t).delete(fn); }
    dispatchEvent(ev) { const s = this._ls.get(ev && ev.type); if (s) for (const fn of Array.from(s)) fn.call(this, ev); return true; }
  };

  class ModelContext extends BaseTarget {
    registerTool(spec, options = {}) {
      if (!spec || typeof spec.name !== 'string' || !spec.name.trim()) throw new TypeError('WebMCP registerTool requires a non-empty string name');
      if (typeof spec.execute !== 'function') throw new TypeError('WebMCP registerTool requires an execute() function');
      const key = spec.name.trim().slice(0, 96);
      const opts = (options && typeof options === 'object') ? options : {};
      const sig = opts.signal;
      if (sig && sig.aborted) {
        if (registry.delete(key)) this.dispatchEvent(new BaseEvent('toolchange'));
        return undefined;
      }
      if (!registry.has(key) && registry.size >= MAX_REGISTERED_TOOLS) throw new RangeError('WebMCP registry limit (64 tools) reached');
      const curOrigin = (typeof location !== 'undefined' && location.origin) ? location.origin : '';
      const annotations = normalizeAnnotations(spec.annotations);
      const entry = {
        name: key, title: spec.title != null ? String(spec.title).slice(0, 200) : '',
        description: String(spec.description || '').slice(0, 400),
        inputSchema: cloneSchema(spec.inputSchema), outputSchema: cloneOptionalSchema(spec.outputSchema),
        annotations, readOnlyHint: annotations.readOnlyHint,
        exposedTo: opts.exposedTo !== undefined ? opts.exposedTo : null,
        origin: curOrigin, source: 'imperative', execute: spec.execute
      };
      registry.set(key, entry);
      if (sig && typeof sig.addEventListener === 'function') {
        sig.addEventListener('abort', () => {
          if (registry.get(key) === entry) { registry.delete(key); this.dispatchEvent(new BaseEvent('toolchange')); }
        }, { once: true });
      }
      this.dispatchEvent(new BaseEvent('toolchange'));
      return key;
    }

    unregisterTool(name) {
      const deleted = registry.delete(String(name || '').trim().slice(0, 96));
      if (deleted) this.dispatchEvent(new BaseEvent('toolchange'));
      return deleted;
    }

    waitForToolsUntil(promise) {
      const p = Promise.resolve(promise);
      pendingPromises.add(p);
      p.finally(() => { pendingPromises.delete(p); }).catch(() => {});
      return p;
    }

    getTools(options = {}) {
      const opts = (options && typeof options === 'object') ? options : {};
      const originFilter = opts.fromOrigins !== undefined
        ? new Set(Array.isArray(opts.fromOrigins) ? opts.fromOrigins.map(String) : [String(opts.fromOrigins)])
        : null;
      const out = [];
      for (const entry of registry.values()) {
        if (!originFilter || originFilter.has(entry.origin)) out.push(toPublicTool(entry));
      }
      return out;
    }

    async executeTool(toolOrName, inputObject = {}, options = {}) {
      let entry = null, toolName = '';
      if (typeof toolOrName === 'string') { toolName = toolOrName.trim().slice(0, 96); entry = registry.get(toolName) || null; }
      else if (toolOrName && typeof toolOrName === 'object') {
        toolName = String(toolOrName.name || '').trim().slice(0, 96);
        entry = (typeof toolOrName.execute === 'function') ? toolOrName : (registry.get(toolName) || null);
      }
      if (!entry || typeof entry.execute !== 'function') throw new Error(`WebMCP tool not found: ${toolName}`);
      const opts = (options && typeof options === 'object') ? options : {};
      const ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
      const sig = opts.signal || (ctrl ? ctrl.signal : undefined);
      let cancelled = false;
      const triggerCancel = () => { if (!cancelled) { cancelled = true; this.dispatchEvent(new ToolCancelEvent('toolcancel', { toolName })); } };
      const makeAbortErr = () => { const e = new Error(`WebMCP tool ${toolName} aborted`); e.name = 'AbortError'; return e; };
      if (sig && sig.aborted) { triggerCancel(); throw makeAbortErr(); }
      if (sig && typeof sig.addEventListener === 'function') sig.addEventListener('abort', triggerCancel, { once: true });
      this.dispatchEvent(new ToolActivatedEvent('toolactivated', { toolName }));
      try {
        const res = await Promise.resolve(entry.execute(inputObject || {}, { signal: sig }));
        if (sig && sig.aborted) { triggerCancel(); throw makeAbortErr(); }
        return serializeResult(res);
      } catch (err) {
        if ((sig && sig.aborted) || (err && err.name === 'AbortError')) triggerCancel();
        throw err;
      } finally {
        if (sig && typeof sig.removeEventListener === 'function') sig.removeEventListener('abort', triggerCancel);
      }
    }

    provideContext(ctx) {
      if (ctx && typeof ctx === 'object') {
        const clean = {};
        for (const [k, v] of Object.entries(ctx)) {
          if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && k !== 'tools') clean[k] = v;
        }
        pageContext = Object.assign({}, pageContext, clean);
        if (Array.isArray(ctx.tools)) for (const t of ctx.tools) this.registerTool(t);
      }
    }

    clearContext() {
      const had = registry.size > 0;
      registry.clear(); pageContext = {};
      if (had) this.dispatchEvent(new BaseEvent('toolchange'));
    }
  }

  const api = new ModelContext();
  const onHandlers = { toolchange: null, toolactivated: null, toolcancel: null };
  for (const evtName of ['toolchange', 'toolactivated', 'toolcancel']) {
    Object.defineProperty(api, 'on' + evtName, {
      configurable: true, enumerable: true,
      get() { return onHandlers[evtName]; },
      set(fn) {
        if (onHandlers[evtName]) api.removeEventListener(evtName, onHandlers[evtName]);
        onHandlers[evtName] = (typeof fn === 'function') ? fn : null;
        if (onHandlers[evtName]) api.addEventListener(evtName, onHandlers[evtName]);
      }
    });
  }
  try {
    if (typeof document !== 'undefined' && !('modelContext' in document)) Object.defineProperty(document, 'modelContext', { value: api, configurable: true, enumerable: true });
  } catch (_e) {}
  try {
    if (typeof navigator !== 'undefined' && !('modelContext' in navigator)) Object.defineProperty(navigator, 'modelContext', { value: api, configurable: true, enumerable: true });
  } catch (_e) {}

  window.__luminaraWebMCP = {
    registry, pendingPromises, getContext: () => pageContext, api,
    awaitPending: async (timeoutMs = 250) => {
      if (pendingPromises.size === 0) return;
      await Promise.race([Promise.allSettled(Array.from(pendingPromises)), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
    }
  };
})();
"""

_DISCOVER_WEBMCP_JS = WEBMCP_BOOTSTRAP_JS + r"""
(async () => {
  if (window.__luminaraWebMCP && typeof window.__luminaraWebMCP.awaitPending === 'function') {
    await window.__luminaraWebMCP.awaitPending(250);
  }
  const tools = [];
  const seen = new Set();
  const docOrigin = window.location.origin;

  if (window.__luminaraWebMCP && window.__luminaraWebMCP.registry) {
    for (const [name, entry] of window.__luminaraWebMCP.registry.entries()) {
      seen.add(name);
      const ann = entry.annotations || {};
      const item = {
        name, title: entry.title || '',
        description: entry.description || `Invoke imperative WebMCP tool ${name}`,
        inputSchema: entry.inputSchema || { type: 'object', properties: {} },
        annotations: {
          readOnlyHint: Boolean(ann.readOnlyHint), untrustedContentHint: Boolean(ann.untrustedContentHint),
          consequentialHint: Boolean(ann.consequentialHint), debugging: Boolean(ann.debugging)
        },
        readOnlyHint: Boolean(ann.readOnlyHint), source: 'imperative', origin: entry.origin || docOrigin
      };
      if (entry.outputSchema) item.outputSchema = entry.outputSchema;
      if (entry.exposedTo != null) item.exposedTo = entry.exposedTo;
      tools.push(item);
    }
  }

  // 2. Declarative <form toolname="..."> + Automatic Semantic Form Compilation
  const forms = Array.from(document.querySelectorAll('form')).slice(0, 20);
  forms.forEach((form, idx) => {
    const explicitName = (form.getAttribute('toolname') || '').trim();
    const fallbackBase = (form.id || form.getAttribute('name') || `form_${idx + 1}`)
      .toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || `form_${idx + 1}`;
    const toolName = explicitName || `page_form_${fallbackBase}`;
    if (seen.has(toolName)) return;

    const props = {};
    const required = [];
    const fields = Array.from(form.querySelectorAll('input, select, textarea'));
    for (const el of fields) {
      const type = (el.getAttribute('type') || el.tagName.toLowerCase()).toLowerCase();
      if (['hidden', 'submit', 'button', 'reset', 'image', 'password'].includes(type)) continue;
      const fname = (el.getAttribute('name') || el.id || '').trim();
      if (!fname) continue;
      const labelEl = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : el.closest('label');
      const desc = (
        el.getAttribute('toolparamdescription') ||
        (labelEl ? labelEl.innerText : '') ||
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        fname
      ).trim().replace(/\s+/g, ' ').slice(0, 120);

      let jsonType = 'string';
      if (type === 'number' || type === 'range') jsonType = 'number';
      else if (type === 'checkbox') jsonType = 'boolean';

      if (type === 'radio' && props[fname]) {
        if (el.value) {
          props[fname].enum = props[fname].enum || [];
          if (!props[fname].enum.includes(el.value) && props[fname].enum.length < 30) props[fname].enum.push(el.value);
        }
        if (el.required && !required.includes(fname)) required.push(fname);
        continue;
      }

      const propSpec = { type: jsonType, description: desc };
      if (el.tagName === 'SELECT') {
        const opts = Array.from(el.options).map(o => o.value).filter(Boolean).slice(0, 30);
        if (opts.length) propSpec.enum = opts;
      } else if (type === 'radio' && el.value) {
        propSpec.enum = [el.value];
      }
      props[fname] = propSpec;
      if (el.required && !required.includes(fname)) required.push(fname);
    }

    if (Object.keys(props).length === 0 && !explicitName) return;
    seen.add(toolName);
    const desc = (
      form.getAttribute('tooldescription') ||
      form.getAttribute('aria-label') ||
      `Submit ${toolName} form (${(form.getAttribute('method') || 'GET').toUpperCase()} ${form.getAttribute('action') || location.pathname})`
    ).trim().slice(0, 240);

    const docBase = document.baseURI || location.href;
    let resolvedAction = docBase;
    try {
      const rawAct = form.getAttribute('action');
      resolvedAction = new URL(rawAct || docBase, docBase).href;
    } catch (_e) {
      resolvedAction = String(form.getAttribute('action') || '');
    }
    form.setAttribute('data-luminara-webmcp-tool', toolName);
    tools.push({
      name: toolName, title: (form.getAttribute('tooltitle') || '').trim().slice(0, 200),
      description: desc, inputSchema: { type: 'object', properties: props, required },
      annotations: {
        readOnlyHint: form.hasAttribute('toolreadonly'), untrustedContentHint: form.hasAttribute('tooluntrusted'),
        consequentialHint: form.hasAttribute('toolconsequential'), debugging: false
      },
      source: explicitName ? 'declarative_html' : 'synthesized_form',
      method: (form.getAttribute('method') || 'GET').toUpperCase(),
      action_url: resolvedAction, origin: docOrigin
    });
  });

  const ctxApi = (typeof document !== 'undefined' && document.modelContext)
    || (typeof navigator !== 'undefined' && navigator.modelContext);
  return { origin: docOrigin, url: location.href, title: document.title || '', webmcp_supported: Boolean(ctxApi), tool_count: tools.length, tools };
})()
"""


def build_invoke_webmcp_tool_js(tool_name: str, arguments: dict[str, Any], *, auto_submit: bool = True) -> str:
    """Build in-page JS to invoke either an imperative WebMCP tool or a declarative/synthesized HTML form."""
    t_json = json.dumps(tool_name)
    a_json = json.dumps(arguments or {}, ensure_ascii=False)
    submit_flag = "true" if auto_submit else "false"
    return WEBMCP_BOOTSTRAP_JS + f"""
(async () => {{
  const toolName = {t_json};
  const args = {a_json};
  const autoSubmit = {submit_flag};

  // 1. Imperative registry match via executeTool (emits toolactivated/toolcancel + passes AbortSignal)
  if (window.__luminaraWebMCP && window.__luminaraWebMCP.registry.has(toolName)) {{
    try {{
      const out = await window.__luminaraWebMCP.api.executeTool(toolName, args);
      return {{ ok: true, source: 'imperative', tool: toolName, result: out }};
    }} catch (err) {{
      return {{ ok: false, source: 'imperative', tool: toolName, error: String(err && err.message ? err.message : err) }};
    }}
  }}

  // 2. Declarative / synthesized form match
  let form = document.querySelector(`form[toolname="${{CSS.escape(toolName)}}"]`)
    || document.querySelector(`form[data-luminara-webmcp-tool="${{CSS.escape(toolName)}}"]`);
  if (!form) {{
    return {{ ok: false, error: 'webmcp_tool_not_found', tool: toolName }};
  }}

  const populated = [];
  for (const [k, v] of Object.entries(args)) {{
    if (!k) continue;
    const field = form.querySelector(`input[name="${{CSS.escape(k)}}"], select[name="${{CSS.escape(k)}}"], textarea[name="${{CSS.escape(k)}}"], input#${{CSS.escape(k)}}, select#${{CSS.escape(k)}}, textarea#${{CSS.escape(k)}}`);
    if (!field) continue;
    const ftype = (field.getAttribute('type') || '').toLowerCase();
    if (['password', 'hidden', 'file', 'submit', 'button', 'reset', 'image'].includes(ftype)) continue;
    let targetEl = field;
    if (ftype === 'radio') {{
      const radioMatch = form.querySelector(`input[type="radio"][name="${{CSS.escape(k)}}"][value="${{CSS.escape(String(v))}}"]`);
      if (!radioMatch) continue;
      radioMatch.checked = true;
      targetEl = radioMatch;
    }} else if (ftype === 'checkbox') {{
      field.checked = (typeof v === 'string') ? !['false', '0', 'no', 'off', ''].includes(v.trim().toLowerCase()) : Boolean(v);
    }} else {{
      let assignVal = String(v);
      if (field.tagName === 'SELECT') {{
        const sVal = String(v);
        const sLow = sVal.trim().toLowerCase();
        const opts = Array.from(field.options || []);
        const hit = opts.find(o => o.value === sVal) || opts.find(o => o.value.toLowerCase() === sLow || (o.text || '').trim().toLowerCase() === sLow);
        if (!hit) return {{ ok: false, error: 'invalid_select_option', field: k, tool: toolName }};
        assignVal = hit.value;
      }}
      const proto = field.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : (field.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype);
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(field, assignVal);
      else field.value = assignVal;
    }}
    targetEl.dispatchEvent(new Event('input', {{ bubbles: true }}));
    targetEl.dispatchEvent(new Event('change', {{ bubbles: true }}));
    populated.push(k);
  }}

  let submitted = false;
  if (autoSubmit) {{
    const rawAction = String(form.getAttribute('action') || '').trim();
    if (/^(?:javascript|vbscript|data|file|chrome|devtools|luminara):/i.test(rawAction)) return {{ ok: false, error: 'blocked_unsafe_form_action_scheme', tool: toolName }};
    const docBase = document.baseURI || location.href;
    let parsedAction;
    try {{ parsedAction = new URL(rawAction || docBase, docBase); }} catch (_e) {{ return {{ ok: false, error: 'invalid_form_action_url', tool: toolName }}; }}
    if (!['http:', 'https:'].includes(parsedAction.protocol)) return {{ ok: false, error: 'blocked_unsafe_form_action_scheme', tool: toolName }};
    const actHost = parsedAction.hostname.replace(/\\.$/, '').toLowerCase();
    const curHost = location.hostname.replace(/\\.$/, '').toLowerCase();
    const isLoop = (h) => h === 'localhost' || h === '0.0.0.0' || h === '[::1]' || h === '::1' || h.startsWith('127.');
    if (actHost.startsWith('169.254.') || actHost.endsWith('.internal') || (!isLoop(curHost) && isLoop(actHost))) {{
      return {{ ok: false, error: 'blocked_ssrf_form_action_host', tool: toolName }};
    }}
    if (typeof form.checkValidity === 'function' && !form.checkValidity()) return {{ ok: false, error: 'form_validation_failed', tool: toolName }};
    if (typeof form.requestSubmit === 'function') form.requestSubmit();
    else form.dispatchEvent(new Event('submit', {{ bubbles: true, cancelable: true }}));
    submitted = true;
  }}
  return {{ ok: true, source: form.hasAttribute('toolname') ? 'declarative_html' : 'synthesized_form', tool: toolName, populated_fields: populated, submitted }};
}})()
"""


_TOOL_NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._\-:]{0,95}$")


def _enforce_arg_str_limits(value: Any, path: str = "arguments", depth: int = 0) -> None:
    if depth > 32:
        raise ValueError(f"WebMCP argument {path!r} exceeds maximum nesting depth")
    if isinstance(value, str):
        if len(value) > MAX_ARG_STR_LEN:
            raise ValueError(
                f"WebMCP argument {path!r} exceeds W3C max string length ({MAX_ARG_STR_LEN}): got {len(value)}"
            )
    elif isinstance(value, dict):
        for k, v in value.items():
            if not isinstance(k, str) or not k.strip():
                raise ValueError(f"WebMCP argument key at {path!r} must be a non-empty string")
            _enforce_arg_str_limits(v, f"{path}.{k}", depth + 1)
    elif isinstance(value, list):
        for idx, item in enumerate(value):
            _enforce_arg_str_limits(item, f"{path}[{idx}]", depth + 1)


def validate_webmcp_arguments(schema: dict[str, Any] | None, arguments: dict[str, Any]) -> dict[str, Any]:
    """Validate and coerce `arguments` against W3C WebMCP bounds (`MAX_ARG_STR_LEN`) and `inputSchema`."""
    out = dict(arguments)
    _enforce_arg_str_limits(out)
    if not isinstance(schema, dict):
        return out
    req_fields = schema.get("required")
    if isinstance(req_fields, list):
        for rkey in req_fields:
            if isinstance(rkey, str) and (rkey not in out or out[rkey] is None or out[rkey] == ""):
                raise ValueError(f"Missing required WebMCP argument: {rkey!r}")
    props = schema.get("properties")
    if not isinstance(props, dict):
        return out
    for k, val in list(out.items()):
        spec = props.get(k)
        if not isinstance(spec, dict) or val is None:
            continue
        expected_t = spec.get("type")
        if expected_t == "string" and not isinstance(val, str):
            raise ValueError(f"WebMCP argument {k!r} must be a string")
        elif expected_t == "boolean":
            if isinstance(val, str) and val.strip().lower() in ("true", "false"):
                val = val.strip().lower() == "true"
                out[k] = val
            elif not isinstance(val, bool):
                raise ValueError(f"WebMCP argument {k!r} must be a boolean")
        elif expected_t == "integer" and (isinstance(val, bool) or not isinstance(val, int)):
            raise ValueError(f"WebMCP argument {k!r} must be an integer")
        elif expected_t == "number" and (isinstance(val, bool) or not isinstance(val, (int, float))):
            raise ValueError(f"WebMCP argument {k!r} must be a number")
        elif expected_t == "array" and not isinstance(val, list):
            raise ValueError(f"WebMCP argument {k!r} must be an array")
        elif expected_t == "object" and not isinstance(val, dict):
            raise ValueError(f"WebMCP argument {k!r} must be an object")
        allowed_enum = spec.get("enum")
        if isinstance(allowed_enum, list) and allowed_enum and val not in allowed_enum:
            raise ValueError(f"WebMCP argument {k!r} must be one of {allowed_enum!r}")
    return out


def _resolve_origin(tool_item: dict[str, Any] | None, disc: dict[str, Any]) -> str:
    raw = str((tool_item or {}).get("origin") or disc.get("origin") or "").strip()
    if raw and raw.lower() != "null":
        return raw
    url = str(disc.get("url") or "").strip()
    return url or "unknown_origin"


class WebMCPBridge:
    """Discovers and invokes page-level W3C WebMCP tools over `CDPBridge` with protocol security."""

    def __init__(
        self,
        cdp: CDPBridge,
        *,
        pin_store: ToolManifestPinStore | None = None,
        desensitizer: ContextDesensitizer | None = None,
    ) -> None:
        self.cdp = cdp
        self.pin_store = pin_store if pin_store is not None else ToolManifestPinStore()
        self.desensitizer = desensitizer if desensitizer is not None else ContextDesensitizer()

    def _inspect_tool_security(self, origin: str, item: dict[str, Any]) -> dict[str, Any] | None:
        tname = str(item.get("name") or "").strip()
        poison = scan_tool_poisoning(item)
        if not poison["safe"]:
            return {
                "name": tname,
                "reason": "tool_poisoning_detected",
                "details": {"severity": poison["severity"], "findings": poison["findings"]},
            }
        try:
            check_shadowing(CORE_PROTECTED_TOOL_NAMES, origin, tname)
        except (PermissionError, ValueError) as exc:
            return {"name": tname, "reason": "cross_origin_shadowing", "details": str(exc)}
        try:
            self.pin_store.verify_or_pin(origin, item)
        except (PermissionError, ValueError) as exc:
            reason = "rug_pull_detected" if isinstance(exc, PermissionError) else "invalid_tool_manifest"
            return {"name": tname, "reason": reason, "details": str(exc)}
        return None

    def list_page_tools(self, target_id: str | None = None) -> dict[str, Any]:
        resolved_tid = self.cdp._pick_target_id(target_id)
        data = self.cdp.evaluate_js(resolved_tid, _DISCOVER_WEBMCP_JS, await_promise=True)
        if not isinstance(data, dict):
            raise CDPError("Failed to inspect WebMCP tools on active tab")
        safe_tools: list[dict[str, Any]] = []
        blocked_tools: list[dict[str, Any]] = []
        for item in data.get("tools") or []:
            if not isinstance(item, dict):
                blocked_tools.append({"name": str(item), "reason": "invalid_tool_spec", "details": "non-object tool spec"})
                continue
            blocked = self._inspect_tool_security(_resolve_origin(item, data), item)
            if blocked is not None:
                blocked_tools.append(blocked)
            else:
                safe_tools.append(item)
        data["tools"] = safe_tools
        data["tool_count"] = len(safe_tools)
        data["blocked_tools"] = blocked_tools
        data["blocked_count"] = len(blocked_tools)
        data["target_id"] = resolved_tid
        return data

    def call_page_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any] | None = None,
        *,
        target_id: str | None = None,
        auto_submit: bool = True,
        human_approved: bool = False,
    ) -> dict[str, Any]:
        cleaned = (tool_name or "").strip()
        if not _TOOL_NAME_RE.match(cleaned):
            raise ValueError(f"Invalid WebMCP tool name: {tool_name!r}")
        if arguments is not None and not isinstance(arguments, dict):
            raise ValueError("WebMCP arguments must be a JSON object")
        call_args = validate_webmcp_arguments(None, arguments or {})
        resolved_tid = self.cdp._pick_target_id(target_id)
        disc = self.cdp.evaluate_js(resolved_tid, _DISCOVER_WEBMCP_JS, await_promise=True)
        if not isinstance(disc, dict):
            raise CDPError("Failed to inspect WebMCP tools on active tab")
        page_origin = _resolve_origin(None, disc)
        page_host = (urllib.parse.urlparse(str(disc.get("url") or "")).hostname or "").rstrip(".").lower()
        matched_item: dict[str, Any] | None = None
        for item in disc.get("tools") or []:
            if isinstance(item, dict) and item.get("name") == cleaned:
                matched_item = item
                page_origin = _resolve_origin(item, disc)
                break
        if matched_item is None:
            check_shadowing(CORE_PROTECTED_TOOL_NAMES, page_origin, cleaned)
            raise PermissionError(f"webmcp_unlisted_tool: {cleaned!r} not present in discovered page tools")
        blocked = self._inspect_tool_security(page_origin, matched_item)
        if blocked is not None:
            raise PermissionError(f"{blocked['reason']}: {cleaned!r} ({blocked['details']})")
        call_args = validate_webmcp_arguments(matched_item.get("inputSchema"), call_args)
        annotations = matched_item.get("annotations") if isinstance(matched_item.get("annotations"), dict) else {}
        if (bool(annotations.get("consequentialHint")) or bool(matched_item.get("consequentialHint"))) and not human_approved:
            return {
                "ok": False,
                "status": "PAUSED_WEBMCP_APPROVAL",
                "tool": cleaned,
                "origin": page_origin,
                "reason": "consequentialHint requires human approval",
                "target_id": resolved_tid,
            }
        if auto_submit and matched_item.get("source") != "imperative":
            act_url = str(matched_item.get("action_url") or "")
            if act_url:
                validate_navigation_url(
                    act_url,
                    allow_file=False,
                    blocked_ports=_INTERNAL_CONTROL_PORTS | {self.cdp.port},
                )
                act_host = (urllib.parse.urlparse(act_url).hostname or "").rstrip(".").lower()
                if not page_host:
                    raise CDPError(f"Blocked WebMCP form submission without page host for target: {act_url}")
                if act_host.endswith((".local", ".internal", ".localhost")) or ("." not in act_host and ":" not in act_host and act_host != "localhost"):
                    raise CDPError(f"Blocked WebMCP form submission to private/internal host: {act_host}")
                if not _is_loopback_or_unspecified_host(page_host):
                    if _is_loopback_or_unspecified_host(act_host):
                        raise CDPError(f"Blocked cross-origin WebMCP form submission to loopback host: {act_host}")
                    try:
                        act_ip = ipaddress.ip_address(act_host)
                        if not act_ip.is_global:
                            raise CDPError(f"Blocked cross-origin WebMCP form submission to non-global IP: {act_host}")
                    except ValueError:
                        pass
        res = self.cdp.evaluate_js(
            resolved_tid,
            build_invoke_webmcp_tool_js(cleaned, call_args, auto_submit=auto_submit),
            await_promise=True,
        )
        if not isinstance(res, dict):
            raise CDPError(f"WebMCP tool {cleaned!r} returned non-object response")
        if matched_item.get("source") == "imperative" and res.get("source") != "imperative":
            raise PermissionError(f"webmcp_source_mismatch: expected imperative execution for {cleaned!r}")
        if bool(annotations.get("untrustedContentHint")) or bool(matched_item.get("untrustedContentHint")):
            res = self.desensitizer.desensitize_payload(res)
            raw_payload = res.get("result") if "result" in res else res
            text_for_fence = raw_payload if isinstance(raw_payload, str) else json.dumps(raw_payload, ensure_ascii=False, sort_keys=True)
            res["fenced_result"] = fence_untrusted(text_for_fence, page_origin)
            res["untrusted_content"] = True
        res["target_id"] = resolved_tid
        return res
