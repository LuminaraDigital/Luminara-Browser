import {
  isSafeImageData,
  type ReaProviderEnvKey
} from "./rea-catalog";
export * from "./rea-catalog";
export * from "./rea-parsers";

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
  annotations?: string[];
  alternatives?: string[];
}

export interface ReaToolDef {
  name: string;
  title?: string;
  description?: string;
  family?: string;
  inputSchema: ReaJsonSchema;
  annotations?: ReaToolAnnotation;
}

export interface ReaProviderCandidate {
  id: string;
  selected: boolean;
  status: string;
  code?: string;
  version?: string;
  reason?: string;
  remediation?: string;
  targetSupport?: string;
}

export interface ReaProviderBinding {
  providerId: string;
  version?: string;
  selectionSource?: string;
}

export interface ReaPromptArg {
  name: string;
  description?: string;
  required: boolean;
}

export interface ReaPromptDef {
  name: string;
  title?: string;
  description?: string;
  arguments: ReaPromptArg[];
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

export interface ReaRunDelivery {
  kind: string;
  evidenceId?: string;
  budgetBytes?: number;
  completeBytes?: number;
  estimatedTokens?: number;
  retained?: string;
  next?: { operation: string; arguments: Record<string, unknown> };
}

export interface ReaRunSummary {
  evidenceId?: string;
  parentEvidenceId?: string;
  operation?: string;
  headline?: string;
  limitationCount: number;
  unknownCount: number;
  delivery?: ReaRunDelivery;
  nextOffset?: number;
  resourceUri?: string;
}

export interface ReaRunContent {
  type: "text" | "image" | "resource_link" | "other";
  text?: string;
  mimeType?: string;
  data?: string;
  uri?: string;
  name?: string;
  title?: string;
  size?: number;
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
  progressMessage?: string;
  progressCount?: number;
  untrusted: boolean;
  redacted?: boolean;
  redactionCount?: number;
  summary?: ReaRunSummary;
  content: ReaRunContent[];
  argsPreview: string;
}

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
  action: "call" | "attach" | "detach" | "export" | "import" | "install" | "uninstall" | "resource";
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
  protocolVersion?: string | null;
  catalogDigest?: string | null;
  nodeVersion: string | null;
  nodeSource: "system" | "electron-bundled" | "none";
  nodeSupported: boolean;
  sqliteSupported: boolean;
  nodeError?: string;
  toolCount: number;
  catalogCached: boolean;
  supportsPrompts: boolean;
  supportsResources: boolean;
  effectsComplete: boolean;
  activeBinaryOpen: boolean;
  activeBinaryName?: string;
  binding?: ReaProviderBinding | null;
  providers: ReaProviderCandidate[];
  error?: string;
  installHint: string;
}

export interface ReaStateSnapshot {
  spaceId: string;
  server: ReaServerStatus;
  config: ReaPolicyConfig;
  grant: ReaTabGrant | null;
  tools: ReaToolDef[];
  prompts: ReaPromptDef[];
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
  text?: string;
  truncated?: boolean;
  redactionCount?: number;
  description?: string;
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
  importBundle: (spaceId: string) => Promise<ReaActionResult>;
  exportScriptsFromRun: (spaceId: string, runId: string) => Promise<ReaActionResult>;
  readResource: (spaceId: string, uri: string) => Promise<ReaActionResult>;
  getPrompt: (spaceId: string, name: string, args: Record<string, string>) => Promise<ReaActionResult>;
  refreshProviders: (spaceId: string) => Promise<ReaStateSnapshot>;
  compareRuns: (spaceId: string, beforeRunId: string, afterRunId: string) => Promise<ReaRunRecord>;
}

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

export function toolRequiresApproval(
  tool: ReaToolDef,
  availability?: ReaToolAvailability,
  availabilityLoaded = false,
  effectsComplete = true
): { required: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (tool.annotations?.destructiveHint === true || availability?.annotations?.includes("destructive")) {
    reasons.push("destructive");
  }
  for (const eff of availability?.effects ?? []) {
    if (DANGEROUS_REA_EFFECTS.has(eff) && !reasons.includes(eff)) reasons.push(eff);
  }
  // REA sets readOnlyHint=false on evidence-producing tools due to mutatesSession.
  // Once complete binary_session effects load, gate on dangerous effects; fail closed when
  // metadata is absent or omitted (e.g. REA 7.x binary_session summary omits groups.effects).
  const isDeclaredReadOnly = tool.annotations?.readOnlyHint === true || availability?.annotations?.includes("read_only");
  if (reasons.length === 0 && !isDeclaredReadOnly) {
    if (!availability) {
      reasons.push(availabilityLoaded ? "unknown-effects" : "unverified-effects");
    } else if (!effectsComplete) {
      reasons.push("omitted-effects");
    }
  }
  return { required: reasons.length > 0, reasons };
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
          .map((c) => {
            if (c.type === "resource_link" && typeof c.uri === "string") {
              return {
                type: "resource_link" as const,
                uri: c.uri.slice(0, 512),
                name: typeof c.name === "string" ? c.name.slice(0, 120) : undefined,
                title: typeof c.title === "string" ? c.title.slice(0, 200) : undefined,
                mimeType: typeof c.mimeType === "string" ? c.mimeType : undefined,
                size: typeof c.size === "number" && Number.isFinite(c.size) ? c.size : undefined
              };
            }
            return {
              type: c.type === "text" || c.type === "image" ? c.type : "other",
              text: typeof c.text === "string" ? c.text.slice(0, 64_000) : undefined,
              mimeType: typeof c.mimeType === "string" ? c.mimeType : undefined,
              data: typeof c.data === "string" && isSafeImageData(String(c.mimeType ?? ""), c.data) ? c.data : undefined,
              truncated: c.truncated === true
            };
          })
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
        unknownCount: typeof s.unknownCount === "number" && Number.isFinite(s.unknownCount) ? s.unknownCount : 0,
        nextOffset: typeof s.nextOffset === "number" && Number.isFinite(s.nextOffset) ? s.nextOffset : undefined,
        resourceUri: typeof s.resourceUri === "string" ? s.resourceUri.slice(0, 512) : undefined
      };
    }
    out.push({
      id: r.id, spaceId: expectedSpaceId, toolName: r.toolName,
      tabTitle: typeof r.tabTitle === "string" ? r.tabTitle : undefined,
      status, startedAt: r.startedAt,
      finishedAt: typeof r.finishedAt === "number" ? r.finishedAt : undefined,
      durationMs: typeof r.durationMs === "number" ? r.durationMs : undefined,
      isError: r.isError === true,
      errorMessage: typeof r.errorMessage === "string" ? r.errorMessage : undefined,
      untrusted: true,
      redacted: typeof r.redacted === "boolean" ? r.redacted : undefined,
      redactionCount: typeof r.redactionCount === "number" ? r.redactionCount : undefined,
      summary, content,
      argsPreview: typeof r.argsPreview === "string" ? r.argsPreview.slice(0, 4000) : "{}"
    });
  }
  return out;
}
