// Spam signals for custom quotes, which no longer require a card (owner,
// 2026-10-21). One rule for the lead capture and the quote submission.
// Each check only fires on positive evidence; a missing signal never blocks a
// real customer.
//
// Owner, 2026-12-20: one pasted product link (https://www.ikea.com/...) used
// to count twice (once for "https://", once for "www.") and two links marked a
// real customer as spam, with "Wait a moment and send it again", which could
// never work. Links are now counted once each, and only a pile of them is
// refused, with words that say what to change.

export const MIN_HUMAN_FILL_MS = 8000;
export const MAX_QUOTE_LINKS = 4;
// Shared with the intake risk score (api/_intake-risk.js): one definition of a
// link, and one way to count them.
export const LINK_RE = /https?:\/\/|www\.|\[url|<a\s/i;
const ONE_LINK_RE = /(?:https?:\/\/|www\.)[^\s<>"']+|\[url[^\]]*\]|<a\s[^>]*>/gi;

/** Distinct links: one URL is one link however it is written or repeated. */
export function countLinks(text) {
  const links = (String(text || '').match(ONE_LINK_RE) || [])
    .map(link => link.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[.,;:!?)\]]+$/, ''));
  return new Set(links).size;
}

/** Why a quote looks like spam: 'decoy', 'too_fast', 'name_link', 'links', or null. */
export function quoteSpamReason({ company, formStartedAt, details, name, now = Date.now() } = {}) {
  // A hidden decoy field only bots fill in.
  if (String(company || '').trim()) return 'decoy';
  // Nobody picks a service, enters an address and contact details this fast.
  const started = Number(formStartedAt);
  if (Number.isFinite(started) && started > 0 && now - started < MIN_HUMAN_FILL_MS) return 'too_fast';
  if (LINK_RE.test(String(name || ''))) return 'name_link';
  // Product links are normal in a custom quote; a pile of them is not.
  if (countLinks(details) > MAX_QUOTE_LINKS) return 'links';
  return null;
}

export function isLikelySpamQuote(input = {}) {
  return quoteSpamReason(input) !== null;
}
