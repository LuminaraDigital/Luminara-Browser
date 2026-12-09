import type { MemoryEntry } from "../shared/types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasFields(value: unknown, strings: string[], numbers: string[] = []): value is Record<string, unknown> {
  return isRecord(value) && strings.every(key => typeof value[key] === "string")
    && numbers.every(key => Number.isFinite(value[key]));
}

export function isMemoryList(value: unknown): value is MemoryEntry[] {
  return Array.isArray(value) && value.every(entry =>
    hasFields(entry, ["id", "spaceId", "url", "domain", "title", "snippet"], ["savedAt"])
    && /^https?:\/\//i.test(entry.url as string));
}

export function isProfileState(value: Record<string, unknown>): boolean {
  return Array.isArray(value.spaces) && value.spaces.every(space =>
    hasFields(space, ["id", "name", "accent", "partition", "description"]))
    && Array.isArray(value.skills) && value.skills.every(skill =>
      hasFields(skill, ["id", "name", "domain", "description"], ["createdAt", "runCount"])
      && Array.isArray(skill.steps) && skill.steps.every(step =>
        hasFields(step, ["id", "action", "label", "selector", "valuePreview", "url"], ["timestamp"])
        && ["click", "input", "submit", "navigate"].includes(step.action as string)))
    && Array.isArray(value.routines) && value.routines.every(routine =>
      hasFields(routine, ["id", "name", "spaceId", "botId", "url", "instruction", "lastSummary"], ["hourOfDay", "minuteOfHour"])
      && typeof routine.enabled === "boolean" && (routine.lastRunAt === null || Number.isFinite(routine.lastRunAt)))
    && isMemoryList(value.memories)
    && (value.sealedMemories === undefined || typeof value.sealedMemories === "string");
}
