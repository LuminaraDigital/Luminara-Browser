export type SharedRow = { title: string; source: string; text?: string };
export type ShareInput = { kind: "research" | "mail"; items: SharedRow[]; allowDraft: boolean };
export type AgentSession = { id: string; url: string; token: string; expires: number };
export type ShareStatus = { reads: number; proposal?: string };

export function sanitizeGrant(input: ShareInput): ShareInput {
  const { items, kind } = input;
  if (!["mail", "research"].includes(kind) || !Array.isArray(items) || !items.length || items.length > 20)
    throw Error("Invalid selection");
  const field = (s: string, n: number) => {
    if (typeof s !== "string" || s.length > n) throw Error("Invalid shared field");
    return s;
  };
  return {
    kind,
    allowDraft: kind === "mail" && input.allowDraft === true && items.length === 1,
    items: items.map((item) => ({
      title: field(item.title, 1000),
      source: field(item.source, 512),
      text: item.text === undefined ? undefined : field(item.text, kind === "mail" ? 8000 : 1400),
    })),
  };
}
