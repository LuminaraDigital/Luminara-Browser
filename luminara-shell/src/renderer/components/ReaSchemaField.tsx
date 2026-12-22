import React from "react";
import { getSchemaLiteral, isPathField, resolveSchemaRef, type ReaJsonSchema, type ReaPickMode } from "../../shared/rea";

export function unwrapNullableSchema(schema: ReaJsonSchema, root: ReaJsonSchema): ReaJsonSchema {
  const resolved = resolveSchemaRef(schema, root);
  const branches = resolved.anyOf ?? resolved.oneOf;
  if (branches && branches.length === 2) {
    const items = branches.map((b) => resolveSchemaRef(b, root));
    const nonNull = items.filter((b) => b.type !== "null");
    if (nonNull.length === 1) {
      const { anyOf: _a, oneOf: _o, ...meta } = resolved;
      return { ...nonNull[0], ...meta };
    }
  }
  return resolved;
}

export function primarySchemaType(schema: ReaJsonSchema): string {
  if (Array.isArray(schema.type)) return schema.type.find((t) => t !== "null") ?? "string";
  return schema.type ?? (schema.properties ? "object" : schema.items ? "array" : "string");
}

function getUnionInfo(
  schema: ReaJsonSchema,
  root: ReaJsonSchema
): { key: "kind" | "mode" | "action" | "operation" | "type"; variants: Array<{ value: string; schema: ReaJsonSchema }> } | null {
  const raw = schema.oneOf ?? schema.anyOf;
  if (!raw || raw.length === 0) return null;
  for (const key of ["kind", "mode", "action", "operation", "type"] as const) {
    const out: Array<{ value: string; schema: ReaJsonSchema }> = [];
    for (const branch of raw) {
      const resolved = resolveSchemaRef(branch, root);
      const disc = resolved.properties?.[key];
      if (disc) {
        const discSchema = resolveSchemaRef(disc, root);
        const lit = getSchemaLiteral(discSchema);
        if (typeof lit === "string") {
          out.push({ value: lit, schema: resolved });
        }
      }
    }
    if (out.length >= 2) return { key, variants: out };
  }
  return null;
}

interface ReaSchemaFieldProps {
  name: string;
  toolName: string;
  schema: ReaJsonSchema;
  rootSchema: ReaJsonSchema;
  required: boolean;
  value: unknown;
  error?: string;
  depth?: number;
  pathPrefix?: string;
  onChange: (next: unknown) => void;
  onValidate: () => void;
  onPickPath: (mode: ReaPickMode, title?: string) => Promise<string | null>;
}

export function ReaSchemaField(props: ReaSchemaFieldProps): React.JSX.Element {
  const depth = props.depth ?? 0;
  const schema = unwrapNullableSchema(props.schema, props.rootSchema);
  const type = primarySchemaType(schema);
  const fieldPath = props.pathPrefix ? `${props.pathPrefix}.${props.name}` : props.name;
  const id = `rea-f-${fieldPath}`;

  const literalVal = getSchemaLiteral(schema);
  if (literalVal !== undefined) {
    return (
      <div className="rea-field">
        <span className="rea-field-label mono">{props.name}</span>
        <span className="pill mono">{String(literalVal)}</span>
      </div>
    );
  }

  if (type === "boolean") {
    return (
      <label className="rea-check-field">
        <input
          type="checkbox"
          checked={props.value === true}
          onChange={(e) => props.onChange(e.target.checked)}
        />
        <span>
          <span className="rea-field-label mono">{props.name}</span>
          {schema.description && <span className="rea-field-help">{schema.description}</span>}
        </span>
      </label>
    );
  }

  // Discriminated union on kind or mode (e.g. inspect_analysis_view.source, capture_browser_scenario.browser)
  const union = depth < 2 ? getUnionInfo(schema, props.rootSchema) : null;
  if (union) {
    const { key: discKey, variants } = union;
    const obj = props.value && typeof props.value === "object" && !Array.isArray(props.value)
      ? (props.value as Record<string, unknown>)
      : {};
    const rawDisc = obj[discKey];
    const selectedDisc = typeof rawDisc === "string" && variants.some((v) => v.value === rawDisc) ? rawDisc : "";
    const active = variants.find((v) => v.value === selectedDisc) ?? null;
    const subProps = active?.schema.properties ?? {};
    const subReq = new Set(active?.schema.required ?? []);
    return (
      <fieldset className="rea-fieldset">
        <legend className="rea-field-label mono">
          {props.name}
          {props.required && <span className="rea-req">*</span>}
        </legend>
        <select
          className="field-input"
          aria-label={`${props.name} ${discKey}`}
          value={selectedDisc}
          onBlur={props.onValidate}
          onChange={(e) => {
            if (!e.target.value) props.onChange(undefined);
            else props.onChange({ [discKey]: e.target.value });
          }}
        >
          <option value="">{props.required ? `(select ${discKey})` : "(none)"}</option>
          {variants.map((v) => (
            <option key={v.value} value={v.value}>{v.value}</option>
          ))}
        </select>
        {active && (
          <div className="rea-fields-grid" style={{ marginTop: 8 }}>
            {Object.entries(subProps)
              .filter(([k]) => k !== discKey)
              .map(([k, s]) => (
                <ReaSchemaField
                  key={k}
                  name={k}
                  toolName={props.toolName}
                  schema={s}
                  rootSchema={props.rootSchema}
                  required={subReq.has(k)}
                  value={obj[k]}
                  depth={depth + 1}
                  pathPrefix={fieldPath}
                  onChange={(next) => props.onChange({ ...obj, [discKey]: selectedDisc, [k]: next })}
                  onValidate={props.onValidate}
                  onPickPath={props.onPickPath}
                />
              ))}
          </div>
        )}
        {props.error && <span className="rea-field-error">{props.error}</span>}
      </fieldset>
    );
  }

  // Nested object with explicit properties (up to depth 2)
  if (type === "object" && schema.properties && Object.keys(schema.properties).length > 0 && Object.keys(schema.properties).length <= 8 && depth < 2) {
    const obj = props.value && typeof props.value === "object" && !Array.isArray(props.value)
      ? (props.value as Record<string, unknown>)
      : {};
    const subReq = new Set(schema.required ?? []);
    return (
      <fieldset className="rea-fieldset">
        <legend className="rea-field-label mono">
          {props.name}
          {props.required && <span className="rea-req">*</span>}
        </legend>
        <div className="rea-fields-grid">
          {Object.entries(schema.properties).map(([k, s]) => (
            <ReaSchemaField
              key={k}
              name={k}
              toolName={props.toolName}
              schema={s}
              rootSchema={props.rootSchema}
              required={subReq.has(k)}
              value={obj[k]}
              depth={depth + 1}
              pathPrefix={fieldPath}
              onChange={(next) => props.onChange({ ...obj, [k]: next })}
              onValidate={props.onValidate}
              onPickPath={props.onPickPath}
            />
          ))}
        </div>
        {props.error && <span className="rea-field-error">{props.error}</span>}
      </fieldset>
    );
  }

  // Primitive array (string / number / integer)
  const itemSchema = schema.items ? resolveSchemaRef(schema.items, props.rootSchema) : null;
  const itemType = itemSchema ? primarySchemaType(itemSchema) : null;
  if (type === "array" && itemSchema && (itemType === "string" || itemType === "number" || itemType === "integer") && !itemSchema.oneOf && !itemSchema.anyOf && depth < 2) {
    const arr = Array.isArray(props.value) ? props.value : [];
    return (
      <div className="rea-field">
        <span className="rea-field-label">
          <span className="mono">{props.name}</span>
          {props.required && <span className="rea-req">*</span>}
          <span className="rea-type-tag">{itemType}[]</span>
        </span>
        {arr.map((entry, idx) => (
          <div key={idx} className="rea-input-row">
            <input
              type={itemType === "string" ? "text" : "number"}
              step={itemType === "integer" ? 1 : "any"}
              aria-label={`${props.name} item ${idx + 1}`}
              className="field-input mono"
              value={entry === undefined || entry === null ? "" : String(entry)}
              onChange={(e) => {
                const copy = [...arr];
                copy[idx] = itemType === "string" ? e.target.value : e.target.value === "" ? "" : Number(e.target.value);
                props.onChange(copy);
              }}
            />
            <button
              type="button"
              className="btn-ghost"
              aria-label={`Remove ${props.name} item ${idx + 1}`}
              onClick={() => props.onChange(arr.filter((_, i) => i !== idx))}
            >
              Remove
            </button>
          </div>
        ))}
        <button
          type="button"
          className="btn-ghost rea-preset-btn"
          style={{ alignSelf: "flex-start" }}
          onClick={() => props.onChange([...arr, itemType === "string" ? "" : 0])}
        >
          + Add item
        </button>
        {schema.description && <span className="rea-field-help">{schema.description}</span>}
        {props.error && <span className="rea-field-error">{props.error}</span>}
      </div>
    );
  }

  const pickMode: ReaPickMode | null =
    type === "string" && !schema.enum
      ? props.toolName === "export_evidence_bundle" && props.name === "path"
        ? "save"
        : isPathField(props.name)
      : null;

  const isComplex = type === "object" || type === "array" || Boolean(schema.oneOf) || Boolean(schema.anyOf);
  const strVal =
    props.value === undefined || props.value === null
      ? ""
      : typeof props.value === "string"
        ? props.value
        : typeof props.value === "number" || typeof props.value === "boolean"
          ? String(props.value)
          : (() => { try { return JSON.stringify(props.value, null, 2); } catch { return ""; } })();

  return (
    <div className="rea-field">
      <label className="rea-field-label" htmlFor={id}>
        <span className="mono">{props.name}</span>
        {props.required && <span className="rea-req" aria-label="required">*</span>}
        <span className="rea-type-tag">{type}</span>
      </label>
      {Array.isArray(schema.enum) && schema.enum.length > 0 ? (
        <select
          id={id}
          className="field-input"
          value={strVal}
          onBlur={props.onValidate}
          onChange={(e) => {
            if (e.target.value === "") { props.onChange(undefined); return; }
            const matched = schema.enum!.find((opt) => String(opt) === e.target.value);
            props.onChange(matched !== undefined ? matched : e.target.value);
          }}
        >
          <option value="">{props.required ? "(select required)" : "(default)"}</option>
          {schema.enum.map((opt) => (
            <option key={String(opt)} value={String(opt)}>{String(opt)}</option>
          ))}
        </select>
      ) : isComplex ? (
        <textarea
          id={id}
          className="field-input mono rea-textarea"
          rows={3}
          placeholder={type === "array" ? "[]" : "{}"}
          value={strVal}
          onChange={(e) => props.onChange(e.target.value)}
          onBlur={props.onValidate}
        />
      ) : (
        <div className="rea-input-row">
          <input
            id={id}
            type={type === "integer" || type === "number" ? "number" : "text"}
            step={type === "integer" ? 1 : "any"}
            className={`field-input ${pickMode || props.name.includes("url") || props.name.includes("endpoint") ? "mono" : ""}`}
            value={strVal}
            placeholder={schema.default !== undefined ? String(schema.default) : ""}
            onChange={(e) => {
              if (type === "integer" || type === "number") {
                props.onChange(e.target.value === "" ? "" : Number(e.target.value));
              } else {
                props.onChange(e.target.value);
              }
            }}
            onBlur={props.onValidate}
          />
          {pickMode && (
            <button
              type="button"
              className="btn-ghost"
              onClick={async () => {
                try {
                  const chosen = await props.onPickPath(pickMode, `Select ${props.name}`);
                  if (chosen) props.onChange(chosen);
                } catch { /* picker cancelled or unavailable */ }
              }}
            >
              Browse
            </button>
          )}
        </div>
      )}
      {schema.description && <span className="rea-field-help">{schema.description}</span>}
      {props.error && <span className="rea-field-error">{props.error}</span>}
    </div>
  );
}
