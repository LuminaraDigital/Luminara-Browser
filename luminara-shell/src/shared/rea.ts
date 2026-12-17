export interface ReaToolAnnotation {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  title?: string;
}

export interface ReaJsonSchema {
  $ref?: string;
  $defs?: Record<string, ReaJsonSchema>;
  definitions?: Record<string, ReaJsonSchema>;
  type?: string | string[];
  description?: string;
  title?: string;
  enum?: unknown[];
  const?: unknown;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  properties?: Record<string, ReaJsonSchema>;
  required?: string[];
  items?: ReaJsonSchema;
  anyOf?: ReaJsonSchema[];
  oneOf?: ReaJsonSchema[];
  additionalProperties?: boolean | ReaJsonSchema;
}

export interface ReaToolAvailability {
  available: boolean;
  reason?: string;
  remediation?: string;
  effects?: string[];
  surface?: string;
}

export interface ReaToolDef {
  name: string;
  title?: string;
  description?: string;
  inputSchema: ReaJsonSchema;
  annotations?: ReaToolAnnotation;
}

export interface ReaTabGrant {
  tabId: string;
  spaceId: string;
  targetId: string;
  title: string;
  url: string;
  origin: string;
  allowProbes: boolean;
  startedAt: number;
  expiresAt: number;
}

export interface ReaRunSummary {
  evidenceId?: string;
  parentEvidenceId?: string;
  operation?: string;
  headline?: string;
  limitationCount: number;
  unknownCount: number;
}

export interface ReaRunContent {
  type: "text" | "image" | "other";
  text?: string;
  mimeType?: string;
  data?: string;
  truncated?: boolean;
}

export type ReaRunStatus = "running" | "ok" | "error" | "cancelled" | "denied";

export interface ReaRunRecord {
  id: string;
  spaceId: string;
  toolName: string;
  tabTitle?: string;
  status: ReaRunStatus;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  isError?: boolean;
  errorMessage?: string;
  untrusted: boolean;
  redacted?: boolean;
  redactionCount?: number;
  summary?: ReaRunSummary;
  content: ReaRunContent[];
  argsPreview: string;
}

export const REA_PROVIDER_ENV_KEYS = [
  "REA_GHIDRA_DIR", "REA_WABT_BIN_DIRECTORY", "REA_TSHARK_COMMAND", "REA_SIGROK_COMMAND",
  "REA_JADX_COMMAND", "REA_IDA_MCP_URL", "REA_HOPPER_COMMAND", "REA_BINWALK_COMMAND",
  "REA_UNBLOB_COMMAND", "REA_ADB_COMMAND", "REA_CUTTER_COMMAND", "REA_FRIDA_PYTHON", "REA_PWNTOOLS_PYTHON"
] as const;

export type ReaProviderEnvKey = (typeof REA_PROVIDER_ENV_KEYS)[number];

export interface ReaPolicyConfig {
  entryPath: string;
  providerEnv: Partial<Record<ReaProviderEnvKey, string>>;
  ephemeral: boolean;
  retentionDays: 0 | 7 | 30;
  redactOutputs: boolean;
  noticeAcceptedAt: number | null;
}

export interface ReaAuditEntry {
  id: string;
  timestamp: number;
  spaceId: string;
  action: "call" | "attach" | "detach" | "export" | "install" | "uninstall";
  toolName?: string;
  target?: string;
  probesEnabled?: boolean;
  approval?: "not-required" | "approved" | "denied";
  status: string;
  durationMs?: number;
  redactionCount?: number;
}

export type ReaBinarySource = "override" | "override-missing" | "env" | "bundled" | "managed" | "global-npm" | "path" | "npx-cache" | "none";

export interface ReaServerStatus {
  installed: boolean;
  connected: boolean;
  connecting: boolean;
  installing: boolean;
  spaceId: string | null;
  entryPath: string | null;
  source: ReaBinarySource;
  overridePath: string;
  overrideSha256?: string | null;
  version: string | null;
  serverName: string | null;
  nodeVersion: string | null;
  nodeSource: "system" | "electron-bundled" | "none";
  nodeSupported: boolean;
  sqliteSupported: boolean;
  nodeError?: string;
  toolCount: number;
  catalogCached: boolean;
  activeBinaryOpen: boolean;
  activeBinaryName?: string;
  error?: string;
  installHint: string;
}

export interface ReaStateSnapshot {
  spaceId: string;
  server: ReaServerStatus;
  config: ReaPolicyConfig;
  grant: ReaTabGrant | null;
  tools: ReaToolDef[];
  availability: Record<string, ReaToolAvailability>;
  availabilityLoaded: boolean;
  runs: ReaRunRecord[];
  auditCount: number;
}

export interface ReaCallOptions {
  bindAttachedTab?: boolean;
  timeoutMs?: number;
  redact?: boolean;
}

export type ReaPickMode = "file" | "directory" | "save";

export interface ReaActionResult {
  ok: boolean;
  path?: string;
  cancelled?: boolean;
  message?: string;
  error?: string;
}

export interface ReaApi {
  state: (spaceId: string) => Promise<ReaStateSnapshot>;
  connect: (spaceId: string, overridePath?: string) => Promise<ReaStateSnapshot>;
  disconnect: (spaceId: string) => Promise<ReaStateSnapshot>;
  updateConfig: (spaceId: string, patch: Partial<ReaPolicyConfig>) => Promise<ReaStateSnapshot>;
  installRuntime: (spaceId: string) => Promise<ReaActionResult>;
  uninstallRuntime: (spaceId: string) => Promise<ReaActionResult>;
  attach: (spaceId: string, tabId: string, allowProbes?: boolean) => Promise<ReaStateSnapshot>;
  detach: (spaceId: string) => Promise<ReaStateSnapshot>;
  call: (spaceId: string, toolName: string, args: Record<string, unknown>, opts?: ReaCallOptions) => Promise<ReaRunRecord>;
  cancel: (runId: string) => Promise<void>;
  clearHistory: (spaceId: string) => Promise<ReaStateSnapshot>;
  deleteRun: (spaceId: string, runId: string) => Promise<ReaStateSnapshot>;
  listAudit: (spaceId: string) => Promise<ReaAuditEntry[]>;
  clearAudit: (spaceId: string) => Promise<void>;
  pickPath: (mode: ReaPickMode, title?: string, defaultName?: string) => Promise<string | null>;
  exportBundle: (spaceId: string) => Promise<ReaActionResult>;
  exportScriptsFromRun: (spaceId: string, runId: string) => Promise<ReaActionResult>;
}

export const REA_CATEGORIES = [
  "All", "Web & Browser", "JS & Electron", "Network & Captures", "Native & Binary",
  "Android & Mobile", "Formats & Bytecode", "Runtime & Debug", "Evidence & Compare", "Other"
] as const;

export type ReaCategory = (typeof REA_CATEGORIES)[number];
export const REA_HISTORY_SCHEMA = "luminara.rea-history/v1";
export const REA_AUDIT_SCHEMA = "luminara.rea-audit/v1";
export const MAX_REA_RUNS = 40;
export const MAX_REA_AUDIT = 200;

export const DANGEROUS_REA_EFFECTS = new Set([
  "executesForeignCode", "mutatesTarget", "mutatesDevice", "writesFilesystem", "launchesProcess", "mayDiscardData"
]);

export const DEFAULT_REA_CONFIG: ReaPolicyConfig = {
  entryPath: "",
  providerEnv: {},
  ephemeral: false,
  retentionDays: 7,
  redactOutputs: true,
  noticeAcceptedAt: null
};

export interface ReaPresetContract {
  id: string;
  label: string;
  tool: string;
  sampleArgs: Record<string, unknown>;
}

export const REA_PRESET_CONTRACTS: ReaPresetContract[] = [
  { id: "inspect", label: "Inspect page", tool: "inspect_web_page", sampleArgs: { include_script_sources: true, observation_ms: 1500 } },
  { id: "observe", label: "Observe 8s", tool: "observe_web_session", sampleArgs: { observation_ms: 8000 } },
  { id: "shot", label: "Screenshot", tool: "capture_web_screenshot", sampleArgs: {} },
  { id: "webmcp", label: "WebMCP tools", tool: "discover_webmcp_tools", sampleArgs: {} },
  { id: "cov", label: "Coverage 5s", tool: "observe_web_execution", sampleArgs: { observation_ms: 5000 } },
  { id: "listeners", label: "Event listeners", tool: "inspect_web_event_listeners", sampleArgs: { selector: "button" } },
  { id: "js", label: "Analyze JS folder", tool: "analyze_javascript_application", sampleArgs: { input_path: "/tmp/app", detail: "summary" } },
  { id: "capture", label: "Network capture", tool: "inspect_web_network_capture", sampleArgs: { capture_path: "/tmp/trace.har", format: "har", detail: "summary" } },
  { id: "binary", label: "Open binary", tool: "open_binary", sampleArgs: { path: "/tmp/app.bin" } },
  { id: "apk", label: "Inspect APK", tool: "inspect_android_package", sampleArgs: { path: "/tmp/app.apk", detail: "summary" } },
  { id: "view", label: "Inspect analysis view", tool: "inspect_analysis_view", sampleArgs: { source: { kind: "retained-evidence", evidence_id: "ev_" + "a".repeat(64) }, view: { kind: "summary" } } },
  { id: "export-scripts", label: "Export scripts", tool: "export_web_scripts", sampleArgs: { capture_path: "/tmp/capture.json", output_directory: "/tmp/out" } }
];

export function inferCaptureFormat(filePath: string): "har" | "saz" | "mitmproxy" | "qlog" {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".saz")) return "saz";
  if (lower.endsWith(".qlog") || lower.endsWith(".sqlog")) return "qlog";
  if (lower.endsWith(".mitm") || lower.endsWith(".flow")) return "mitmproxy";
  return "har";
}

export function buildInspectViewArgs(evidenceId: string): Record<string, unknown> {
  return {
    source: { kind: "retained-evidence", evidence_id: evidenceId },
    view: { kind: "summary" }
  };
}

export function toolRequiresApproval(
  tool: ReaToolDef,
  availability?: ReaToolAvailability,
  availabilityLoaded = false
): { required: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (tool.annotations?.destructiveHint === true) reasons.push("destructive");
  for (const eff of availability?.effects ?? []) {
    if (DANGEROUS_REA_EFFECTS.has(eff) && !reasons.includes(eff)) reasons.push(eff);
  }
  // In rea-agents@6.5.0, 201/207 tools set readOnlyHint=false due to mutatesSession (evidence ledger).
  // Once binary_session availability loads, gate on dangerous effects; fail closed when metadata is absent.
  if (reasons.length === 0 && !availability && (!availabilityLoaded || tool.annotations?.readOnlyHint !== true)) {
    reasons.push(availabilityLoaded ? "unknown-effects" : "unverified-effects");
  }
  return { required: reasons.length > 0, reasons };
}

export function resolveSchemaRef(schema: ReaJsonSchema, root: ReaJsonSchema, depth = 0): ReaJsonSchema {
  if (!schema.$ref || depth > 8) return schema;
  const match = /^#\/(\$defs|definitions)\/(.+)$/.exec(schema.$ref);
  if (!match) return schema;
  const bucket = match[1] === "$defs" ? root.$defs : root.definitions;
  const key = match[2].replace(/~1/g, "/").replace(/~0/g, "~");
  const target = bucket && Object.prototype.hasOwnProperty.call(bucket, key) ? bucket[key] : undefined;
  if (!target) return schema;
  const { $ref: _drop, ...rest } = schema;
  return resolveSchemaRef({ ...target, ...rest }, root, depth + 1);
}

const SAFE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

export function isSafeImageData(mimeType: string | undefined, data: string | undefined): boolean {
  if (!mimeType || !data || !SAFE_IMAGE_MIMES.has(mimeType.toLowerCase())) return false;
  return data.length <= 16_000_000 && /^[A-Za-z0-9+/=\r\n]+$/.test(data);
}

export function classifyReaTool(name: string): Exclude<ReaCategory, "All"> {
  if (/(^|_)(web|browser|webmcp)(_|$)/.test(name) && !name.includes("network_capture")) return "Web & Browser";
  if (/(javascript|electron|source_to_bundle|application_feature|export_shapes)/.test(name)) return "JS & Electron";
  if (/(network_capture|packet|pcap|signal)/.test(name)) return "Network & Captures";
  if (/(android|adb|jeb|apktool|flutter|dart|harmony)/.test(name)) return "Android & Mobile";
  if (/(wasm|evm|go_binary|rust_binary|sqlite|pe_resources|firmware|managed|macho|plist|keyed_archive|asset_catalog|interface_builder|signature)/.test(name)) return "Formats & Bytecode";
  if (/(frida|gdb|rizin_debug|cutter|process_scenario|process_captures|native_ui|native_calls|recorded_crash)/.test(name)) return "Runtime & Debug";
  if (/(evidence|unknown|compare_|reconstruct|obligation|coverage|verify_|inspect_analysis_view|correlate_|find_changed)/.test(name)) return "Evidence & Compare";
  if (/(binary|procedure|address|bookmark|comment|xref|decompile|objc|swift|segment|string|native|function|call_graph|call_path|objdump|rizin|dylib|artifact|document|feature|navigation|architectures|names|bytes)/.test(name)) return "Native & Binary";
  return "Other";
}

export function formatReaDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "-";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function extractReaSummary(rawText: string): ReaRunSummary | undefined {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("{")) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const rec = parsed as Record<string, unknown>;
  const asRec = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
  const result = asRec(rec.result) ?? rec;
  const evidence = asRec(rec.evidence);
  const norm = asRec(evidence?.normalized_result) ?? asRec(rec.normalized_result) ?? asRec(result.normalized_result);
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const evidenceId = str(rec.evidence_id) ?? str(result.evidence_id) ?? str(evidence?.evidence_id) ?? str(evidence?.id);
  const parentEvidenceId = str(norm?.parent_evidence_id) ?? str(rec.parent_evidence_id) ?? str(result.parent_evidence_id);
  const operation = str(rec.operation) ?? str(evidence?.operation);
  const headline = str(result.summary) ?? str(rec.summary) ?? str(result.message) ?? str(rec.message);
  const countArr = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  const limitationCount = countArr(rec.limitations) || countArr(result.limitations) || countArr(evidence?.limitations);
  const unknownCount = countArr(rec.unknowns) || countArr(result.unknowns);
  if (!evidenceId && !parentEvidenceId && !operation && !headline && !limitationCount && !unknownCount) return undefined;
  return { evidenceId, parentEvidenceId, operation, headline: headline?.slice(0, 220), limitationCount, unknownCount };
}

export function isPathField(fieldName: string): ReaPickMode | null {
  const lower = fieldName.toLowerCase();
  if (lower.includes("directory") || lower.endsWith("_dir") || lower === "dir" || lower === "cwd") return "directory";
  if (lower === "output_path" || lower === "destination" || lower === "save_path") return "save";
  if (lower === "path" || lower.endsWith("_path") || lower.endsWith("path") || lower === "file" || lower === "binary" || lower === "executable") return "file";
  return null;
}

export function serializeReaHistory(spaceId: string, runs: ReaRunRecord[]): string {
  const persisted = runs.slice(0, MAX_REA_RUNS).map((run) => ({
    ...run,
    status: run.status === "running" ? "cancelled" : run.status,
    content: run.content.map((item) => {
      if (item.type === "text" && item.text && item.text.length > 64_000) {
        return { ...item, text: item.text.slice(0, 64_000), truncated: true };
      }
      if (item.type === "image") {
        return { type: "other" as const, text: `[Image omitted from saved history: ${item.mimeType ?? "image"}]` };
      }
      return item;
    })
  }));
  return JSON.stringify({ schema: REA_HISTORY_SCHEMA, spaceId, runs: persisted });
}

export function parseReaHistory(raw: string, expectedSpaceId: string): ReaRunRecord[] {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const doc = parsed as Record<string, unknown>;
  if (doc.schema !== REA_HISTORY_SCHEMA || doc.spaceId !== expectedSpaceId || !Array.isArray(doc.runs)) return [];
  const out: ReaRunRecord[] = [];
  for (const entry of doc.runs.slice(0, MAX_REA_RUNS)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const r = entry as Record<string, unknown>;
    if (typeof r.id !== "string" || typeof r.toolName !== "string" || typeof r.startedAt !== "number") continue;
    const status: ReaRunStatus = r.status === "ok" || r.status === "error" || r.status === "cancelled" || r.status === "denied" ? r.status : "cancelled";
    const content: ReaRunContent[] = Array.isArray(r.content)
      ? r.content
          .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === "object" && !Array.isArray(c))
          .slice(0, 16)
          .map((c) => ({
            type: c.type === "text" || c.type === "image" ? c.type : "other",
            text: typeof c.text === "string" ? c.text.slice(0, 64_000) : undefined,
            mimeType: typeof c.mimeType === "string" ? c.mimeType : undefined,
            data: typeof c.data === "string" && isSafeImageData(String(c.mimeType ?? ""), c.data) ? c.data : undefined,
            truncated: c.truncated === true
          }))
      : [];
    let summary: ReaRunSummary | undefined;
    if (r.summary && typeof r.summary === "object" && !Array.isArray(r.summary)) {
      const s = r.summary as Record<string, unknown>;
      summary = {
        evidenceId: typeof s.evidenceId === "string" ? s.evidenceId : undefined,
        parentEvidenceId: typeof s.parentEvidenceId === "string" ? s.parentEvidenceId : undefined,
        operation: typeof s.operation === "string" ? s.operation : undefined,
        headline: typeof s.headline === "string" ? s.headline.slice(0, 220) : undefined,
        limitationCount: typeof s.limitationCount === "number" && Number.isFinite(s.limitationCount) ? s.limitationCount : 0,
        unknownCount: typeof s.unknownCount === "number" && Number.isFinite(s.unknownCount) ? s.unknownCount : 0
      };
    }
    out.push({
      id: r.id,
      spaceId: expectedSpaceId,
      toolName: r.toolName,
      tabTitle: typeof r.tabTitle === "string" ? r.tabTitle : undefined,
      status,
      startedAt: r.startedAt,
      finishedAt: typeof r.finishedAt === "number" ? r.finishedAt : undefined,
      durationMs: typeof r.durationMs === "number" ? r.durationMs : undefined,
      isError: r.isError === true,
      errorMessage: typeof r.errorMessage === "string" ? r.errorMessage : undefined,
      untrusted: true,
      redacted: typeof r.redacted === "boolean" ? r.redacted : undefined,
      redactionCount: typeof r.redactionCount === "number" ? r.redactionCount : undefined,
      summary,
      content,
      argsPreview: typeof r.argsPreview === "string" ? r.argsPreview.slice(0, 4000) : "{}"
    });
  }
  return out;
}
