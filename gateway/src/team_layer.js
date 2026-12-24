// Staging-only team layer. Production stays on the existing gateway path.

const HIGH_IMPACT = new Set(["send", "delete", "publish", "spend", "handoff"]);
const SAFE_READ = "other";

export function teamLayerEnabled(env) {
  if (!env || env.LUMINARA_TEAM_LAYER_V1 !== "1") return false;
  return env.ENVIRONMENT === "staging" || env.ENVIRONMENT === "test";
}

export function defaultAskRequired(tool) {
  if (!tool || typeof tool !== "object") return true;
  const kind = typeof tool.action_kind === "string" ? tool.action_kind : "";
  if (!kind) return true;
  if (HIGH_IMPACT.has(kind)) return true;
  if (tool.cost_class !== "free") return true;
  return kind !== SAFE_READ;
}

export function actionKindForTool(tool) {
  if (tool && typeof tool.action_kind === "string" && tool.action_kind) return tool.action_kind;
  if (tool && tool.cost_class !== "free") return "spend";
  return "other";
}

export function isHighImpactKind(kind) {
  return HIGH_IMPACT.has(kind);
}
