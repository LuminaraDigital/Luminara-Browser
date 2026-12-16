import type { RecordedStep } from "../shared/types";

export const PAGE_EXTRACT_SCRIPT = `(() => {
  const title = document.title || '';
  const rawText = (document.body ? document.body.innerText : '').slice(0, 60000);
  const bodyText = rawText.replace(/\\s+/g, ' ').trim();
  const words = bodyText ? bodyText.split(' ').length : 0;
  const priceMatches = bodyText.match(/(?:\\$|€|£|¥)\\s?\\d[\\d,]*(?:\\.\\d{1,2})?(?:\\s?\\/\\s?(?:mo|month|yr|year|seat))?/gi) || [];
  const ratingMatches = bodyText.match(/\\b[1-5](?:\\.\\d)?\\s?(?:\\/\\s?5|out of 5|stars|★)/gi) || [];
  // Use explicitly marked product data only when visible currency patterns are absent.
  if (!priceMatches.length) {
    const value = el => (el?.getAttribute('content') || el?.textContent || '').trim();
    const currency = value(document.querySelector('[itemprop="priceCurrency"],meta[property="product:price:currency"]'));
    const offers = document.querySelectorAll('[itemprop="price"],meta[property="product:price:amount"]');
    for (const offer of Array.from(offers).slice(0, 12)) {
      const amount = value(offer);
      const local = value(offer.closest('[itemscope]')?.querySelector('[itemprop="priceCurrency"]'));
      const code = local || currency;
      if (/^[A-Z]{3}$/.test(code) && /^[0-9]{1,12}(?:[.][0-9]{1,4})?$/.test(amount)) {
        priceMatches.push(code + ' ' + amount + ' (metadata)');
      }
    }
  }
  const headings = Array.from(document.querySelectorAll('h1,h2'))
    .map((el) => (el.textContent || '').replace(/\\s+/g, ' ').trim())
    .filter((t) => t.length > 2 && t.length < 120)
    .slice(0, 6);
  let tools = [];
  try {
    if (navigator.modelContext && typeof navigator.modelContext.listTools === 'function') {
      tools = navigator.modelContext.listTools().map((t) => String(t.name || '')).filter(Boolean);
    }
  } catch {}
  return {
    url: location.href,
    title,
    textExcerpt: bodyText.slice(0, 1400),
    wordCount: words,
    prices: Array.from(new Set(priceMatches)).slice(0, 6),
    ratings: Array.from(new Set(ratingMatches)).slice(0, 4),
    headings,
    webMcpTools: Array.from(new Set(tools)).slice(0, 12)
  };
})()`;

export function buildReplayStep(step: RecordedStep, expectedUrl: string, followingSubmit?: string): string {
  return `(() => {
    if (location.href !== ${JSON.stringify(expectedUrl)}) return false;
    const step = ${JSON.stringify(step)};
    const matches = document.querySelectorAll(step.selector);
    if (matches.length !== 1) return false;
    const el = matches[0];
    if (el.matches(':disabled') || el.closest('[inert]')) return false;
    if (step.action === 'click' && el instanceof HTMLElement) {
      if (el instanceof HTMLAnchorElement && el.target && el.target !== '_self') return false;
      const submitSelector = ${JSON.stringify(followingSubmit ?? "")};
      const form = 'form' in el && el.form;
      const submitTarget = submitSelector ? document.querySelectorAll(submitSelector) : [];
      let submitted = false;
      const observe = () => { submitted = true; };
      if (form && submitTarget.length === 1 && submitTarget[0] === form) form.addEventListener('submit', observe, true);
      try {
        el.click();
        return submitted ? 'submitted' : true;
      } finally {
        if (form) form.removeEventListener('submit', observe, true);
      }
    }
    if (step.action === 'input' && (el instanceof HTMLInputElement ||
      el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement)) {
      if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.readOnly) return false;
      if (el instanceof HTMLInputElement && ['password', 'hidden', 'file'].includes(el.type)) return false;
      if (step.valuePreview === '[redacted]') return false;
      if (el instanceof HTMLSelectElement && !Array.from(el.options).some(option => option.value === step.valuePreview && !option.disabled && !option.closest('optgroup:disabled'))) return false;
      el.value = step.valuePreview;
      if (el.value !== step.valuePreview) return false;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    if (step.action === 'submit') {
      const form = el?.closest('form');
      if (form && form.reportValidity()) {
        HTMLFormElement.prototype.requestSubmit.call(form);
        return true;
      }
    }
    return false;
  })()`;
}
