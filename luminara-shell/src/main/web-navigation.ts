export function isAllowedWebNavigation(url: string, allowDataHtml: boolean): boolean {
  if (url === "about:blank") return true;
  if (allowDataHtml && url.startsWith("data:text/html")) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}
