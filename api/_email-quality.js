// What an email address tells us before anyone replies to it.
//
// One home for two checks that more than one door needs (Article 1):
//   - isDisposableEmail: a throwaway inbox. Moved here from api/_waitlist-core.js
//     (which re-exports it, so the waitlist doors keep their import) because the
//     intake risk score (api/_intake-risk.js) needs the same list. Two copies of
//     the list would drift the first time one is extended.
//   - hasMxRecord: whether the domain accepts mail at all. A DNS lookup with a
//     short timeout. It fails OPEN: a timeout or a resolver error answers
//     "unknown" (null), never "no", so a slow resolver never marks a real
//     customer.

import { resolveMx as dnsResolveMx } from 'node:dns/promises';

// ── Disposable / spam email domain blocklist ──────────────────────────────────
// Lower-cased once here: an address's domain is compared lower-case, so a
// mixed-case entry ('throwAwayMail.com') could never match.
export const BLOCKED_DOMAINS = new Set([
  'mailinator.com','guerrillamail.com','guerrillamail.net','guerrillamail.org',
  'guerrillamail.biz','guerrillamail.de','guerrillamail.info','sharklasers.com',
  'guerrillamailblock.com','grr.la','guerrillamail.de','spam4.me','trashmail.at',
  'trashmail.com','trashmail.io','trashmail.me','trashmail.net','trashmail.org',
  'trashmail.xyz','yopmail.com','yopmail.fr','yopmail.net','cool.fr.nf',
  'jetable.fr.nf','nospam.ze.tc','nomail.xl.cx','mega.zik.dj','speed.1s.fr',
  'courriel.fr.nf','moncourrier.fr.nf','monemail.fr.nf','monmail.fr.nf',
  'tempmail.com','tempmail.net','tempmail.org','tempr.email','temp-mail.org',
  'temp-mail.com','throwam.com','throwam.net','mailnull.com','mailnull.net',
  'spamgourmet.com','spamgourmet.net','spamgourmet.org','spamgourmet.me',
  'dispostable.com','dispostable.net','mailnesia.com','mailnull.com',
  'maildrop.cc','mailsac.com','spaml.com','spaml.de','spamto.de',
  'fakeinbox.com','mailboxy.fun','burnermail.io','throwAwayMail.com',
  'cock.li','airmail.cc','420blaze.it','nwldx.com','ytnef.com',
  'getairmail.com','filzmail.com','throwam.com','incognitomail.com',
  'incognitomail.net','eonjump.com','mailforspam.com','crazymailing.com',
  'binkmail.com','bobmail.info','dayrep.com','einrot.com','fleckens.hu',
  'hochsitze.com','hulapla.de','kingsq.ga','lacedmail.com','lazyinbox.us',
  'letthemeatspam.com','lookugly.com','rppkn.com','sogetthis.com',
  'stuffitnow.com','sweetxxx.de','thisisnotmyrealemail.com','thinktank.us',
  'willhackforfood.biz','teleworm.us','dingbone.com','fudgedrinking.com',
  'onewaymail.com','dontreg.com','dontsendmespam.de','drdrb.com',
  'dump-email.info','email60.com','emailna.com','emailproxsy.com',
  'explodemail.com','fast-email.com','fivemail.de','gowikibooks.com',
  'gowikicampus.com','gowikicars.com','gowikifilms.com','gowikigames.com',
  'gowikimusic.com','gowikinetwork.com','gowikitravel.com','gowikitv.com',
  'hasanmail.ml','hissfame.com','hz.ml','ieatspam.eu','ieatspam.info',
  'inboxalias.com','jnxjn.com','klzlk.com','kyois.com','llogin.com',
  'mail4trash.com','mailbidon.com','mailimate.com','mailmetrash.com',
  'mailmoat.com','mailnew.com','mailscrap.com','mailsiphon.com','notmailinator.com',
  'no-spam.ws','nospam.ze.tc',
].map(domain => domain.toLowerCase()));

/** The domain of an address, lower-case, or '' when there is none. */
export function emailDomainOf(email) {
  const parts = String(email || '').trim().toLowerCase().split('@');
  return parts.length === 2 && parts[0] && parts[1] ? parts[1] : '';
}

export function isDisposableEmail(email) {
  const domain = String(email || '').split('@')[1]?.trim().toLowerCase() || '';
  if (!domain) return false;
  if (BLOCKED_DOMAINS.has(domain)) return true;
  // Catch patterns like "xxxxx@mailinator.net", "xxxxx@yopmail.net" subdomains
  return [...BLOCKED_DOMAINS].some(d => domain.endsWith('.' + d));
}

// ── Does the domain accept mail? ─────────────────────────────────────────────

/** How long the intake waits for DNS before it gives up and skips the check. */
export const MX_LOOKUP_TIMEOUT_MS = 1500;

// Answers that mean the domain has no mail server. Anything else (a timeout,
// SERVFAIL, a refused query, no network) means we could not tell.
const NO_MAIL_CODES = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN']);
const MX_CACHE_MS = 60 * 60 * 1000;
const mxCache = new Map();

/** Test hook: forget cached answers. */
export function _resetMxCacheForTests() {
  mxCache.clear();
}

/**
 * true: the domain lists a mail server. false: DNS says it has none.
 * null: unknown (no domain, a timeout, or a resolver error): never treated as "no".
 */
export async function hasMxRecord(emailOrDomain, { timeoutMs = MX_LOOKUP_TIMEOUT_MS, resolveMx = dnsResolveMx, now = Date.now } = {}) {
  const raw = String(emailOrDomain || '').trim().toLowerCase();
  const domain = raw.includes('@') ? emailDomainOf(raw) : raw;
  if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return null;
  const cached = mxCache.get(domain);
  if (cached && now() - cached.at < MX_CACHE_MS) return cached.value;

  let timer = null;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), Math.max(1, Number(timeoutMs) || MX_LOOKUP_TIMEOUT_MS)); });
  let value = null;
  try {
    const answer = await Promise.race([resolveMx(domain), timeout]);
    if (answer === 'timeout') value = null;
    // A "null MX" (RFC 7505: exchange "." or empty) says the domain takes no mail.
    else value = Array.isArray(answer) && answer.some(record => Boolean(record?.exchange) && record.exchange !== '.');
  } catch (error) {
    value = NO_MAIL_CODES.has(String(error?.code || '')) ? false : null;
  } finally {
    if (timer) clearTimeout(timer);
  }
  // Only a definite answer is remembered; an unknown is asked again next time.
  if (value !== null) mxCache.set(domain, { value, at: now() });
  return value;
}
