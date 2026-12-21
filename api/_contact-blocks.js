// The owner's block list for senders (owner, 2026-12-17: "i need to block this
// email from sending any case or recieving any information").
//
// This module is the ONLY owner of the rule "is this address blocked". Every
// reader asks checkContactBlock (or matchContactBlock on a list it loaded once):
//
//   inbound  api/contact.js, api/business-inquiry.js, api/market-demand.js,
//            api/waitlist.js, api/booking/quote-lead.js, api/ai/support.js,
//            api/cron/partner-inbox.js
//   outbound api/_email.js sendEmail (every Resend email), the partner
//            outreach SMTP sender (api/cron/partner-outreach.js), and the
//            broadcast audience (api/owner/broadcast.js)
//
// The booking and payment flow is deliberately NOT gated: a blocked person who
// books still gets a booking; only the emails to them stop (through sendEmail).
//
// Table: contact_blocks (migration 140). A block is an exact address or a
// domain. A domain block also covers its subdomains. The owner's own address
// and the assembleatease.com domain can never be blocked.
//
// FAILS OPEN. A missing table, a refused read or a timeout means "not blocked":
// a broken block list must never stop real customers from reaching us.
//
// No side effects on import: several tests import this module through
// api/_email.js.
import { recordOperationalEvents } from './_observability.js';

export const CONTACT_BLOCKS_TABLE = 'contact_blocks';
export const CONTACT_BLOCK_EVENT = 'contact_block_hit';
export const CONTACT_BLOCK_KINDS = Object.freeze(['email', 'domain']);
export const OWN_DOMAIN = 'assembleatease.com';
export const CONTACT_BLOCK_CACHE_MS = 60_000;
const LOAD_TIMEOUT_MS = 3_000;
const MAX_BLOCKS = 5_000;

// Shared mailbox providers. Blocking one of these as a DOMAIN would block
// every customer who uses it, so only single addresses there can be blocked.
// Internet providers (att.net, sbcglobal.net, comcast.net ...) and the
// country editions of the big providers are shared mailboxes too: a domain
// block there would silently stop booking emails to every customer on them.
export const PUBLIC_EMAIL_PROVIDERS = Object.freeze([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'outlook.com', 'hotmail.com',
  'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me',
  'protonmail.com', 'gmx.com', 'mail.com', 'zoho.com', 'yandex.com',
  // US internet providers
  'att.net', 'sbcglobal.net', 'bellsouth.net', 'pacbell.net', 'swbell.net', 'ameritech.net',
  'flash.net', 'prodigy.net', 'worldnet.att.net', 'comcast.net', 'xfinity.com', 'verizon.net',
  'cox.net', 'charter.net', 'spectrum.net', 'twc.com', 'rr.com', 'roadrunner.com',
  'earthlink.net', 'frontier.com', 'frontiernet.net', 'centurylink.net', 'q.com',
  'windstream.net', 'optonline.net', 'suddenlink.net', 'mediacombb.net', 'juno.com',
  'netzero.net', 'netzero.com', 'peoplepc.com', 'aim.com', 'rocketmail.com', 'hughes.net',
  'grandecom.net', 'consolidated.net', 'embarqmail.com', 'cableone.net',
  // Other shared providers and country editions
  'yahoo.co.uk', 'yahoo.ca', 'yahoo.com.mx', 'yahoo.fr', 'yahoo.de', 'yahoo.in',
  'yahoo.com.au', 'hotmail.co.uk', 'hotmail.ca', 'hotmail.fr', 'hotmail.es', 'hotmail.de',
  'hotmail.it', 'live.ca', 'live.co.uk', 'live.com.mx', 'outlook.es', 'outlook.fr',
  'outlook.de', 'outlook.co.uk', 'gmx.net', 'gmx.de', 'web.de', 'mail.ru', 'yandex.ru',
  'qq.com', '163.com', '126.com', 'naver.com', 'tutanota.com', 'tuta.io', 'pm.me',
  'fastmail.com', 'hey.com', 'duck.com', 'mailinator.com', 'zohomail.com',
]);
const PUBLIC_PROVIDER_SET = new Set(PUBLIC_EMAIL_PROVIDERS);

// The two names of Gmail. Gmail delivers both, with or without dots or a +tag
// in the local part, to one mailbox; the Leads board's exact-identity key
// (exactEmailKey in api/_lead-queue.js) folds them with this list.
export const GMAIL_DOMAINS = Object.freeze(['gmail.com', 'googlemail.com']);

// Second-level labels that registries sell under a country code (co.uk,
// com.au, gob.mx). A target that is only one of these is a public suffix,
// not anybody's domain.
const PUBLIC_SECOND_LEVELS = new Set([
  'co', 'com', 'net', 'org', 'gov', 'gob', 'edu', 'ac', 'ltd', 'plc', 'or', 'ne', 'go',
  'mil', 'nic', 'sch', 'nom', 'info', 'biz',
]);

function isPublicSuffix(domain) {
  const parts = String(domain || '').split('.');
  return parts.length === 2 && parts[1].length === 2 && PUBLIC_SECOND_LEVELS.has(parts[0]);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DOMAIN_RE = /^(?=.{3,254}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

// Zero-width and other invisible format characters (U+200B, U+FEFF, soft
// hyphen ...). They pass a plain email regex, so they are removed before any
// match: 'joseph@example.com\u200b' is joseph@example.com.
const INVISIBLE_RE = /[\p{Cf}\p{Cc}]/gu;

/** NFKC-folded, invisible characters removed, trimmed, lowercased. */
function foldText(value) {
  let text = String(value ?? '');
  try { text = text.normalize('NFKC'); } catch { /* keep the raw text */ }
  return text.replace(INVISIBLE_RE, '').trim().toLowerCase();
}

/**
 * Lowercase, trimmed, folded, with any +tag removed from the local part. ''
 * when there is no local part or no domain. An address with nothing before
 * its + ('+x@example.com') keeps its whole local part, so it still has a
 * domain to match.
 */
export function normalizeContactEmail(value) {
  const raw = foldText(value).replace(/^mailto:/, '');
  const at = raw.lastIndexOf('@');
  if (at <= 0 || at === raw.length - 1) return '';
  const rawLocal = raw.slice(0, at);
  const local = rawLocal.split('+')[0] || rawLocal;
  const domain = raw.slice(at + 1).replace(/\.+$/, '');
  if (!local || !domain) return '';
  return `${local}@${domain}`;
}

/** The domain of an address, lowercased. '' when there is none. */
export function emailDomain(value) {
  const email = normalizeContactEmail(value);
  return email ? email.slice(email.lastIndexOf('@') + 1) : '';
}

/** The domain and every parent with at least one dot: a.b.c.com -> [a.b.c.com, b.c.com, c.com]. */
function domainChain(domain) {
  const parts = String(domain || '').split('.').filter(Boolean);
  const chain = [];
  for (let i = 0; i < parts.length - 1; i += 1) chain.push(parts.slice(i).join('.'));
  return chain;
}

function isUnder(domain, parent) {
  return domain === parent || domain.endsWith(`.${parent}`);
}

/**
 * A shared mailbox provider, or a subdomain of one (austin.rr.com is rr.com).
 * THE rule for "is this domain somebody's own business": the block list, the
 * intake check's "same sender" (api/_intake-risk.js) and the Leads board's
 * household match (api/_lead-queue.js) all ask this one function.
 */
export function isPublicEmailProvider(domain) {
  return domainChain(String(domain || '').trim().toLowerCase()).some(d => PUBLIC_PROVIDER_SET.has(d));
}
const isPublicProvider = isPublicEmailProvider;

/** True for the owner's address (any case, any +tag) and anything at our own domain. */
export function isProtectedAddress(email, { ownerAddress } = {}) {
  const normalized = normalizeContactEmail(email);
  if (!normalized) return false;
  if (isUnder(emailDomain(normalized), OWN_DOMAIN)) return true;
  const owner = normalizeContactEmail(ownerAddress);
  return Boolean(owner) && normalized === owner;
}

function cleanTarget(input) {
  let value = foldText(input);
  value = value.replace(/^mailto:/, '').replace(/^[a-z]+:\/\//, '');
  if (!value.includes('@')) value = value.split(/[/?#]/)[0].replace(/:\d+$/, '');
  return value.replace(/^@/, '').replace(/^www\./, '').replace(/\.+$/, '');
}

/**
 * The owner's typed target as a block: { kind: 'email'|'domain', value } or
 * { error } in plain words. Accepts a full address or a bare domain.
 */
export function parseBlockTarget(input, { ownerAddress } = {}) {
  const value = cleanTarget(input);
  if (!value) return { error: 'Enter an email address or a domain.' };
  const owner = normalizeContactEmail(ownerAddress);
  const ownerDomain = owner ? emailDomain(owner) : '';

  if (value.includes('@')) {
    if (!EMAIL_RE.test(value)) return { error: 'That is not a valid email address.' };
    const email = normalizeContactEmail(value);
    if (!email || email.length < 3 || email.length > 254) return { error: 'That is not a valid email address.' };
    if (isUnder(emailDomain(email), OWN_DOMAIN)) return { error: `Addresses at ${OWN_DOMAIN} cannot be blocked.` };
    if (owner && email === owner) return { error: 'The owner address cannot be blocked.' };
    return { kind: 'email', value: email };
  }

  if (!DOMAIN_RE.test(value)) return { error: 'That is not a valid email address or domain.' };
  if (isUnder(value, OWN_DOMAIN) || isUnder(OWN_DOMAIN, value)) return { error: `The ${OWN_DOMAIN} domain cannot be blocked.` };
  if (ownerDomain && isUnder(ownerDomain, value)) return { error: 'This domain holds the owner address, so it cannot be blocked.' };
  if (isPublicSuffix(value)) return { error: `${value} is a public suffix shared by many organizations. Block the domain or address under it.` };
  if (isPublicProvider(value)) return { error: `${value} is a shared email provider. Block the single address instead.` };
  return { kind: 'domain', value };
}

/** The ways an address can be blocked, decided here so the dashboard never keeps its own list. */
export function blockOptionsFor(email, { ownerAddress } = {}) {
  const exact = parseBlockTarget(email, { ownerAddress });
  if (exact.error) return { email: null, domain: null, refusal: exact.error, domainRefusal: exact.error };
  const domain = parseBlockTarget(emailDomain(exact.value), { ownerAddress });
  return {
    email: exact,
    domain: domain.error ? null : domain,
    refusal: null,
    domainRefusal: domain.error || null,
  };
}

/** The domain after the last @ of a string that is not a whole address. '' when none. */
function fallbackDomain(value) {
  const raw = foldText(value).replace(/^mailto:/, '');
  const at = raw.lastIndexOf('@');
  if (at < 0) return '';
  const domain = raw.slice(at + 1).replace(/\.+$/, '');
  return domain.includes('.') ? domain : '';
}

function validRow(row) {
  if (!row || typeof row !== 'object' || row.id == null) return false;
  if (!CONTACT_BLOCK_KINDS.includes(row.kind)) return false;
  const value = String(row.value || '');
  if (value.length < 3 || value.length > 254 || value !== value.toLowerCase()) return false;
  return row.kind === 'email' ? value.includes('@') : (!value.includes('@') && value.includes('.'));
}

/** The block covering this address in an already-loaded list, or null. Pure. */
export function matchContactBlock(blocks, email, { ownerAddress } = {}) {
  const normalized = normalizeContactEmail(email);
  // An input without a usable local part still has a domain a domain block covers.
  const domain = normalized ? emailDomain(normalized) : fallbackDomain(email);
  if (!domain) return null;
  if (isUnder(domain, OWN_DOMAIN)) return null;
  if (normalized && isProtectedAddress(normalized, { ownerAddress })) return null;
  const chain = domainChain(domain);
  for (const row of blocks || []) {
    if (!validRow(row) || !normalized) continue;
    if (row.kind === 'email' && row.value === normalized) return { id: row.id, kind: row.kind, value: row.value };
  }
  for (const row of blocks || []) {
    if (!validRow(row)) continue;
    if (row.kind === 'domain' && chain.includes(row.value)) return { id: row.id, kind: row.kind, value: row.value };
  }
  return null;
}

/** True when sendEmail refused because the recipient is on the block list. */
export function isBlockedSendResult(result) {
  return result?.suppressed === true && result?.reason === 'blocked';
}

export function isContactBlocksTableMissing(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || error || '');
  return code === 'PGRST205' || code === '42P01' || code === 'PGRST204'
    || (/contact_blocks/i.test(message) && /could not find|does not exist|schema cache/i.test(message));
}

// One cached list per Supabase client, so tests (and fake clients) never see
// each other's rows. Replaced wholesale by invalidateContactBlocks().
let cache = new WeakMap();
let warned = false;

function warnOnce(message, error) {
  if (warned) return;
  warned = true;
  console.warn(`[contact-blocks] ${message}; nobody is treated as blocked:`, error?.message || error);
}

/** Drop every cached list. Called after a block is added or removed. */
export function invalidateContactBlocks() {
  cache = new WeakMap();
}

export function _resetContactBlocksForTests() {
  cache = new WeakMap();
  warned = false;
}

async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Block list read timed out.')), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * { blocks, checked, tableMissing }. Never throws. `checked` is false when the
 * list could not be read; `blocks` is then empty (fail open).
 */
export async function loadContactBlocks(sb, { now = Date.now, timeoutMs = LOAD_TIMEOUT_MS } = {}) {
  const key = sb && (typeof sb === 'object' || typeof sb === 'function') ? sb : null;
  const cached = key ? cache.get(key) : null;
  if (cached && now() - cached.at < CONTACT_BLOCK_CACHE_MS) return cached.state;
  let state;
  try {
    const { data, error } = await withTimeout(
      Promise.resolve(sb.from(CONTACT_BLOCKS_TABLE).select('id, kind, value').limit(MAX_BLOCKS)),
      timeoutMs,
    );
    if (error) throw error;
    state = { blocks: (Array.isArray(data) ? data : []).filter(validRow), checked: true, tableMissing: false };
  } catch (error) {
    const missing = isContactBlocksTableMissing(error);
    warnOnce(missing ? 'the contact_blocks table is missing (migration 140)' : 'the block list could not be read', error);
    state = { blocks: [], checked: false, tableMissing: missing };
    // A missing table stays missing for a while; a refused read is retried next call.
    if (!missing) return state;
  }
  if (key) cache.set(key, { at: now(), state });
  return state;
}

/**
 * { blocked, match: {id, kind, value}|null, checked }. Never throws, never
 * blocks the owner address or anything at assembleatease.com.
 */
export async function checkContactBlock(sb, email, { ownerAddress, now, timeoutMs } = {}) {
  try {
    if ((!normalizeContactEmail(email) && !fallbackDomain(email)) || isProtectedAddress(email, { ownerAddress })) {
      return { blocked: false, match: null, checked: true };
    }
    // `sb` may be a getter (getSupabase): a client that cannot be built fails open too.
    const client = typeof sb === 'function' ? sb() : sb;
    const state = await loadContactBlocks(client, { now, timeoutMs });
    const match = matchContactBlock(state.blocks, email, { ownerAddress });
    return { blocked: Boolean(match), match, checked: state.checked };
  } catch (error) {
    warnOnce('the block check failed', error);
    return { blocked: false, match: null, checked: false };
  }
}

/**
 * One operational_events row per blocked attempt: the block id, its kind, the
 * channel and the path. Never the address and never the message. Never throws.
 */
export async function recordBlockedAttempt(sb, { match, channel, path } = {}) {
  try {
    if (!match?.id) return { ok: false, error: 'no block' };
    const client = typeof sb === 'function' ? sb() : sb;
    const direction = channel === 'outbound' ? 'outbound' : 'inbound';
    const route = String(path || (direction === 'outbound' ? 'email' : 'unknown')).slice(0, 200);
    return await recordOperationalEvents(client, {
      event_type: CONTACT_BLOCK_EVENT,
      route,
      method: direction === 'outbound' ? 'SEND' : 'POST',
      actor_role: 'system',
      stage: direction,
      status_code: 200,
      reason_code: 'contact_blocked',
      reason_detail: String(match.id),
      mutation_result: 'suppressed',
      payload: { block_id: String(match.id), kind: match.kind || null, channel: direction, path: route },
    }, { logger: { error: (...args) => console.warn(...args) } });
  } catch (error) {
    console.warn('[contact-blocks] blocked attempt not recorded:', error?.message || error);
    return { ok: false, error: error?.message || String(error) };
  }
}

// ── Owner API helpers ────────────────────────────────────────────────────────

/** Every block, newest first. Throws the database error (the owner API words it). */
export async function listContactBlocks(sb) {
  const { data, error } = await sb.from(CONTACT_BLOCKS_TABLE)
    .select('id, kind, value, reason, source_case_id, created_by, created_at')
    .order('created_at', { ascending: false })
    .limit(MAX_BLOCKS);
  if (error) throw error;
  return (data || []).filter(validRow);
}

/**
 * Parse and insert. { ok:true, block } or { ok:false, status, error }.
 * Invalidates the cache on success.
 */
export async function addContactBlock(sb, { target, reason, sourceCaseId, createdBy = 'owner', ownerAddress } = {}) {
  const parsed = parseBlockTarget(target, { ownerAddress });
  if (parsed.error) return { ok: false, status: 400, error: parsed.error };
  const cleanReason = String(reason ?? '').trim().slice(0, 500) || null;
  const caseId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(sourceCaseId || ''))
    ? String(sourceCaseId) : null;
  const { data, error } = await sb.from(CONTACT_BLOCKS_TABLE)
    .insert({ kind: parsed.kind, value: parsed.value, reason: cleanReason, source_case_id: caseId, created_by: String(createdBy || 'owner').slice(0, 80) })
    .select('id, kind, value, reason, source_case_id, created_by, created_at')
    .maybeSingle();
  if (error) {
    if (String(error.code) === '23505') return { ok: false, status: 409, error: 'Already blocked.' };
    if (isContactBlocksTableMissing(error)) return { ok: false, status: 503, error: 'Run migration 140 in Supabase first.', setupNeeded: true };
    throw error;
  }
  if (!data?.id) throw new Error('The block was not returned after saving.');
  invalidateContactBlocks();
  return { ok: true, block: data };
}

/** Delete by id. { ok:true, removed } or { ok:false, status, error }. Invalidates the cache. */
export async function removeContactBlock(sb, id) {
  const blockId = String(id || '').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(blockId)) {
    return { ok: false, status: 400, error: 'A block id is required.' };
  }
  const { data, error } = await sb.from(CONTACT_BLOCKS_TABLE).delete().eq('id', blockId).select('id, kind, value');
  if (error) {
    if (isContactBlocksTableMissing(error)) return { ok: false, status: 503, error: 'Run migration 140 in Supabase first.', setupNeeded: true };
    throw error;
  }
  invalidateContactBlocks();
  if (!data?.length) return { ok: false, status: 404, error: 'That block no longer exists. Refresh the list.' };
  return { ok: true, removed: data[0] };
}
