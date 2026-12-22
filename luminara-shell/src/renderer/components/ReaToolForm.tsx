import React, { useEffect, useMemo, useState } from "react";
import {
  resolveSchemaRef,
  toolRequiresApproval,
  type ReaPickMode,
  type ReaTabGrant,
  type ReaToolAvailability,
  type ReaToolDef
} from "../../shared/rea";
import { primarySchemaType, ReaSchemaField, unwrapNullableSchema } from "./ReaSchemaField";

interface ReaToolFormProps {
  tool: ReaToolDef;
  availability?: ReaToolAvailability;
  availabilityLoaded?: boolean;
  effectsComplete?: boolean;
  grant: ReaTabGrant | null;
  initialArgs?: Record<string, unknown>;
  initialArgsKey?: number;
  running: boolean;
  onRun: (args: Record<string, unknown>, bindAttachedTab: boolean) => void;
  onCancel: () => void;
  onSelectTool?: (name: string) => void;
  onPickPath: (mode: ReaPickMode, title?: string, defaultName?: string) => Promise<string | null>;
}

const TARGET_BOUND_FIELDS = new Set(["cdp_endpoint", "target_id"]);
const SKIP_AUTO_BIND_TOOLS = new Set(["capture_browser_scenario", "list_electron_targets", "inspect_electron_page"]);

function buildInitial(tool: ReaToolDef, preset?: Record<string, unknown>): Record<string, unknown> {
  const props = tool.inputSchema.properties ?? {};
  const out: Record<string, unknown> = {};
  for (const [key, rawSchema] of Object.entries(props)) {
    const schema = resolveSchemaRef(rawSchema, tool.inputSchema);
    const val = preset?.[key] !== undefined ? preset[key] : schema.default;
    if (val !== undefined) out[key] = val;
  }
  return out;
}

export function ReaToolForm(props: ReaToolFormProps): React.JSX.Element {
  const { tool, grant, availability } = props;
  const root = tool.inputSchema;
  const schemaProps = root.properties ?? {};
  const requiredSet = useMemo(() => new Set(root.required ?? []), [root.required]);
  const [mode, setMode] = useState<"form" | "json">("form");
  const [overrideTarget, setOverrideTarget] = useState(false);
  const [values, setValues] = useState<Record<string, unknown>>(() => buildInitial(tool, props.initialArgs));
  const [rawJson, setRawJson] = useState(() => JSON.stringify(props.initialArgs ?? {}, null, 2));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [jsonError, setJsonError] = useState("");

  useEffect(() => {
    setValues(buildInitial(tool, props.initialArgs));
    setRawJson(JSON.stringify(props.initialArgs ?? {}, null, 2));
    setErrors({});
    setJsonError("");
    setOverrideTarget(false);
  }, [tool.name, props.initialArgsKey]);

  const supportsTargetBinding = "cdp_endpoint" in schemaProps && !SKIP_AUTO_BIND_TOOLS.has(tool.name);
  const bindAttached = Boolean(grant && supportsTargetBinding && !overrideTarget);

  const orderedFields = useMemo(() => {
    return Object.entries(schemaProps).sort(([a], [b]) => {
      const ra = requiredSet.has(a) ? 0 : 1;
      const rb = requiredSet.has(b) ? 0 : 1;
      return ra !== rb ? ra - rb : a.localeCompare(b);
    });
  }, [schemaProps, requiredSet]);

  const parseFieldValue = (
    key: string,
    val: unknown
  ): { ok: true; include: boolean; value?: unknown } | { ok: false; error: string } => {
    const rawSchema = schemaProps[key];
    if (!rawSchema) return { ok: true, include: false };
    const schema = unwrapNullableSchema(rawSchema, root);
    const type = primarySchemaType(schema);
    const isReq = requiredSet.has(key);
    if (type === "boolean") {
      return val === true || val === false || isReq ? { ok: true, include: true, value: val === true } : { ok: true, include: false };
    }
    if (val === undefined || val === null || val === "") {
      return isReq ? { ok: false, error: "Required field." } : { ok: true, include: false };
    }
    if (type === "integer" || type === "number") {
      const num = typeof val === "number" ? val : Number(val);
      if (!Number.isFinite(num)) return { ok: false, error: "Enter a valid number." };
      if (type === "integer" && !Number.isInteger(num)) return { ok: false, error: "Enter a whole number." };
      if (schema.minimum !== undefined && num < schema.minimum) return { ok: false, error: `Minimum value is ${schema.minimum}.` };
      if (schema.exclusiveMinimum !== undefined && num <= schema.exclusiveMinimum) return { ok: false, error: `Must be greater than ${schema.exclusiveMinimum}.` };
      if (schema.maximum !== undefined && num > schema.maximum) return { ok: false, error: `Maximum value is ${schema.maximum}.` };
      return { ok: true, include: true, value: num };
    }
    if (typeof val === "string" && (type === "object" || type === "array" || schema.oneOf || schema.anyOf)) {
      try {
        const parsed: unknown = JSON.parse(val);
        if (type === "array" && !Array.isArray(parsed)) return { ok: false, error: "Enter a JSON array." };
        if (type === "object" && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) return { ok: false, error: "Enter a JSON object." };
        return { ok: true, include: true, value: parsed };
      } catch {
        return { ok: false, error: "Enter valid JSON." };
      }
    }
    if (typeof val === "string" && type === "string") {
      if (schema.minLength !== undefined && val.length < schema.minLength) return { ok: false, error: `Minimum length is ${schema.minLength}.` };
      if (schema.maxLength !== undefined && val.length > schema.maxLength) return { ok: false, error: `Maximum length is ${schema.maxLength}.` };
      if (schema.pattern) {
        try { if (!new RegExp(schema.pattern).test(val)) return { ok: false, error: "Value does not match required format." }; } catch { /* ignore invalid schema regex */ }
      }
    }
    return { ok: true, include: true, value: val };
  };

  const validateSingleField = (key: string) => {
    if (bindAttached && TARGET_BOUND_FIELDS.has(key)) return;
    const res = parseFieldValue(key, values[key]);
    setErrors((prev) => {
      const next = { ...prev };
      if (res.ok) delete next[key];
      else next[key] = res.error;
      return next;
    });
  };

  const validateAndBuild = (): Record<string, unknown> | null => {
    const out: Record<string, unknown> = {};
    const nextErrors: Record<string, string> = {};
    for (const [key] of orderedFields) {
      if (bindAttached && TARGET_BOUND_FIELDS.has(key)) continue;
      const res = parseFieldValue(key, values[key]);
      if (!res.ok) nextErrors[key] = res.error;
      else if (res.include) out[key] = res.value;
    }
    setErrors(nextErrors);
    return Object.keys(nextErrors).length === 0 ? out : null;
  };

  const switchMode = (next: "form" | "json") => {
    if (next === mode) return;
    if (next === "json") {
      const draft: Record<string, unknown> = {};
      for (const [key] of orderedFields) {
        if (bindAttached && TARGET_BOUND_FIELDS.has(key)) continue;
        const val = values[key];
        if (val === undefined || val === "") continue;
        const res = parseFieldValue(key, val);
        draft[key] = res.ok && res.include ? res.value : val;
      }
      setRawJson(JSON.stringify(draft, null, 2));
      setJsonError("");
    } else {
      try {
        const parsed: unknown = JSON.parse(rawJson.trim() || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          setValues(parsed as Record<string, unknown>);
        }
      } catch { /* keep form state */ }
    }
    setMode(next);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (props.running) return;
    if (mode === "json") {
      try {
        const parsed: unknown = JSON.parse(rawJson.trim() || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          setJsonError("Arguments must be a JSON object.");
          return;
        }
        setJsonError("");
        props.onRun(parsed as Record<string, unknown>, bindAttached);
      } catch {
        setJsonError("Fix JSON syntax before running.");
      }
      return;
    }
    const built = validateAndBuild();
    if (built) props.onRun(built, bindAttached);
  };

  const gate = toolRequiresApproval(tool, availability, Boolean(props.availabilityLoaded), props.effectsComplete ?? true);

  return (
    <form className="studio-card rea-form" onSubmit={handleSubmit} noValidate>
      <div className="rea-form-head">
        <div className="rea-form-title-wrap">
          <div className="rea-form-title-row">
            <h3 className="rea-tool-name mono">{tool.name}</h3>
            {tool.annotations?.destructiveHint === true ? (
              <span className="pill rea-pill-danger">Destructive</span>
            ) : gate.required ? (
              <span className="pill rea-pill-warn" title={`Requires approval: ${gate.reasons.join(", ")}`}>
                Approval required
              </span>
            ) : (
              <span className="pill">Read-only</span>
            )}
            {availability && !availability.available && (
              <span className="pill rea-pill-warn">{availability.reason ?? "unavailable"}</span>
            )}
          </div>
          {tool.description && <p className="rea-tool-desc">{tool.description}</p>}
        </div>
        <div className="rea-mode-switch" role="group" aria-label="Argument editor mode">
          <button type="button" className={`btn-ghost rea-seg ${mode === "form" ? "active" : ""}`} onClick={() => switchMode("form")}>
            Form
          </button>
          <button type="button" className={`btn-ghost rea-seg ${mode === "json" ? "active" : ""}`} onClick={() => switchMode("json")}>
            JSON
          </button>
        </div>
      </div>

      {availability && !availability.available && availability.remediation && (
        <div className="rea-running-note">
          <strong>Not ready ({availability.reason}):</strong> {availability.remediation}
          {availability.alternatives && availability.alternatives.length > 0 && props.onSelectTool && (
            <div className="rea-header-actions" style={{ marginTop: 6 }}>
              <span className="rea-muted-inline">Alternatives:</span>
              {availability.alternatives.map((alt) => (
                <button key={alt} type="button" className="rea-cat-pill mono" onClick={() => props.onSelectTool!(alt)}>
                  {alt}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {tool.name === "capture_browser_scenario" && (
        <div className="rea-running-note">
          Playwright <code>connect</code> mode is intentionally not auto-bound to your authenticated tab proxy. Use <code>launch</code> mode (isolated temporary profile) or supply an external loopback endpoint.
        </div>
      )}

      {supportsTargetBinding && (
        <div className="rea-bind-banner">
          {bindAttached && grant ? (
            <span>Bound to attached tab <strong>{grant.title}</strong> ({grant.origin}).</span>
          ) : (
            <span>{grant ? "Using manual external endpoint." : "Attach a loaded tab above or enter a loopback CDP endpoint."}</span>
          )}
          {grant && (
            <label className="rea-inline-check">
              <input type="checkbox" checked={overrideTarget} onChange={(e) => setOverrideTarget(e.target.checked)} />
              <span>Override target</span>
            </label>
          )}
        </div>
      )}

      {mode === "json" ? (
        <label className="rea-field">
          <span className="rea-field-label">Tool arguments (JSON object)</span>
          <textarea className="field-input mono rea-textarea" rows={8} value={rawJson} onChange={(e) => setRawJson(e.target.value)} />
          {jsonError && <span className="rea-field-error">{jsonError}</span>}
        </label>
      ) : orderedFields.length === 0 ? (
        <p className="rea-muted-note">No parameters required for this tool.</p>
      ) : (
        <div className="rea-fields-grid">
          {orderedFields.map(([key, schema]) => {
            if (bindAttached && TARGET_BOUND_FIELDS.has(key)) return null;
            return (
              <ReaSchemaField
                key={key}
                name={key}
                toolName={tool.name}
                schema={schema}
                rootSchema={root}
                required={requiredSet.has(key)}
                value={values[key]}
                error={errors[key]}
                onChange={(next) => setValues((prev) => ({ ...prev, [key]: next }))}
                onValidate={() => validateSingleField(key)}
                onPickPath={(m, t) => props.onPickPath(m, t)}
              />
            );
          })}
        </div>
      )}

      <div className="rea-form-actions">
        <button type="submit" className="btn-primary" disabled={props.running}>
          {props.running ? "Running..." : gate.required ? `Request & run ${tool.name}` : `Run ${tool.name}`}
        </button>
        {props.running && (
          <button type="button" className="btn-danger" onClick={props.onCancel}>Cancel</button>
        )}
      </div>
    </form>
  );
}
