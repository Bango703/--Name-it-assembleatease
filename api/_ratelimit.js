import { createHmac } from 'crypto';
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';

/**
 * Every request limit on the platform, and the one way a refusal is answered.
 *
 * Owner, 2026-12-20: one booking mistake in the app, then "Too many requests.
 * Please wait a moment." and the next booking would not go through for minutes.
 * Closing the card screen twice had used up a card-setup limit of 2 per 10
 * minutes; the limit was counted before anything was checked, shared by every
 * customer behind one Wi-Fi, and answered with a wait it never stated.
 *
 * The rules this file holds:
 *   - A limit is sized for abuse (card testing, code guessing, spam), never for
 *     an ordinary customer: a wrong card, a closed card screen, an edited order,
 *     a double tap, a slow network retry, two people in one household and
 *     everyone behind one carrier address all book without meeting one.
 *   - A customer path counts an attempt only after it passes our own checks,
 *     keys on the person or the booking where it can (email, ref, account)
 *     rather than on the address alone, and gives the token back when the
 *     request turns out to be a retry of something already done.
 *   - A refusal says the real wait from the limiter's own reset (sendRateLimited):
 *     in minutes up to an hour, in hours past it. It never says "Too many requests".
 *   - The owner can see a refusal happened: one privacy-safe operational event
 *     per person per window (route, limit, hashed key; never an IP, email or
 *     phone), and a booking attempt with contact details becomes a lead.
 *   - A limiter that cannot be reached (an error or a timeout) lets the
 *     customer through and is recorded for the owner. The card-testing limits
 *     fall back to a limit held by the function itself, so a limiter outage is
 *     never an open door for card testing. Only the owner sign-in limit fails
 *     closed.
 *
 * Owner and Easer routes may use the same helpers.
 */

const redisUrl = String(process.env.UPSTASH_REDIS_REST_URL || '').trim();
const redisToken = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const hasRedisConfig = !!(redisUrl && redisToken);

const redis = hasRedisConfig ? new Redis({ url: redisUrl, token: redisToken }) : null;

/**
 * name: { count, seconds, keyedBy, counted, failClosed?, fallback? }
 * keyedBy and counted are documentation the tests and the knowledge index
 * read; they say what one bucket protects and when a token is spent.
 * fallback: 'memory' keeps the limit inside the function when Redis cannot be
 * reached; failClosed refuses instead.
 */
export const RATE_LIMITS = Object.freeze({
  // Public forms and reads that have no better key than the address.
  default: { count: 10, seconds: 60, keyedBy: 'ip', counted: 'every request' },
  chat: { count: 12, seconds: 60, keyedBy: 'ip', counted: 'every request' },
  // Easer and owner routes that still share the original write limit.
  booking: { count: 5, seconds: 60, keyedBy: 'ip', counted: 'every request (Easer and owner routes only)' },
  // Reading a booking, its messages and photos, saved cards. The tracking page
  // and the apps refresh these while open, often from one household connection.
  booking_read: { count: 60, seconds: 60, keyedBy: 'ip or account', counted: 'every request' },
  // POST /api/booking. A ceiling on one address, counted on every attempt.
  booking_attempt: { count: 60, seconds: 600, keyedBy: 'ip', counted: 'every attempt (abuse ceiling)' },
  // A booking that passed every check and is about to be created. Refunded
  // when the request lands on a booking that already exists (a retry).
  booking_create: { count: 10, seconds: 600, keyedBy: 'ip + email', counted: 'after validation, refunded on a retry' },
  // Confirming a booking after the card step. Idempotent, so keyed by booking.
  booking_confirm: { count: 20, seconds: 600, keyedBy: 'booking id', counted: 'every request' },
  // Cancel, reschedule, decline a time, message, photo, call, pay a link.
  booking_change: { count: 20, seconds: 600, keyedBy: 'ip + booking', counted: 'every request' },
  // Adding or removing a saved card, deleting the account.
  account_write: { count: 20, seconds: 600, keyedBy: 'account', counted: 'every request' },
  // The price box before booking.
  price_preview: { count: 60, seconds: 60, keyedBy: 'ip', counted: 'every request' },
  // A promo or gift card code in the price box. Counted once per code per
  // address per window, and given back when the code matched (checkCodeGuess):
  // the box refreshing with the same code costs nothing.
  code_guess: { count: 20, seconds: 600, keyedBy: 'ip', counted: 'a new code from this address that did not match' },
  // Card setup (Stripe SetupIntents). Stripe's card-testing guidance: limit
  // new customers per address and cards per account, not just calls. A setup
  // the caller already holds is handed back free (api/_card-setup.js); the
  // shipped app, which does not send it back, gets a new one inside these.
  card_setup_lookup: { count: 30, seconds: 600, keyedBy: 'ip', counted: 'every request that passes validation (abuse ceiling)', fallback: 'memory' },
  card_setup_create: { count: 20, seconds: 3600, keyedBy: 'ip', counted: 'only when a new card setup is created', fallback: 'memory' },
  card_setup_customer: { count: 10, seconds: 3600, keyedBy: 'Stripe customer', counted: 'only when a new card setup is created', fallback: 'memory' },
  // A burst limit, so one shared connection (an office, a campus, a carrier
  // address) is never shut out for the day, under a daily ceiling.
  card_setup_new_customer: { count: 10, seconds: 3600, keyedBy: 'ip', counted: 'only when a new Stripe customer is created', fallback: 'memory' },
  card_setup_new_customer_day: { count: 40, seconds: 86400, keyedBy: 'ip', counted: 'only when a new Stripe customer is created', fallback: 'memory' },
  // Email codes and links (app sign-in, booking lookup, AssembleCash, track link).
  code_send: { count: 5, seconds: 900, keyedBy: 'ip + email', counted: 'every send' },
  // Past this, nothing more is emailed while the inbox already holds a code
  // that still works; with no such code one is sent. Nobody can lock a
  // stranger out of sign-in, and "sent" is only said when a code is there.
  code_send_email: { count: 10, seconds: 3600, keyedBy: 'email', counted: 'every send (past it, quiet only while a live code exists)' },
  code_send_ip: { count: 20, seconds: 3600, keyedBy: 'ip', counted: 'every send' },
  // Per person and address only. Each code takes 5 tries before it locks
  // (ASSEMBLECASH.CODE_MAX_ATTEMPTS), so there is no per-inbox ceiling a
  // stranger could spend for its owner.
  code_verify: { count: 10, seconds: 600, keyedBy: 'ip + email', counted: 'every code entered' },
  // Custom quotes go without a card (owner, 2026-10-21): saved leads, and
  // sent quotes counted only once they passed every check.
  quote_lead: { count: 10, seconds: 600, keyedBy: 'ip', counted: 'every request' },
  quote_request: { count: 5, seconds: 3600, keyedBy: 'ip + email', counted: 'after validation' },
  quote_request_ip: { count: 10, seconds: 3600, keyedBy: 'ip', counted: 'after validation' },
  quote_request_ip_day: { count: 30, seconds: 86400, keyedBy: 'ip', counted: 'after validation' },
  // The AI assistant connector (api/mcp.js). Claude and ChatGPT call from their
  // own servers, so many customers share one address.
  mcp: { count: 120, seconds: 60, keyedBy: 'ip', counted: 'every request' },
  // Easer application: counted only for attempts that pass validation
  // (api/assembler/apply.js).
  apply: { count: 5, seconds: 600, keyedBy: 'ip', counted: 'after validation' },
  owner_auth: { count: 5, seconds: 900, keyedBy: 'ip', counted: 'every attempt', failClosed: true },
  // Gift card checkout and balance checks (api/gift-cards/*).
  gift_card: { count: 10, seconds: 600, keyedBy: 'ip', counted: 'every request' },
  // "Email me a new link" on the ID page (api/assembler/verification-link.js).
  // The page answers the same whether or not the email has an application, so
  // the per-email limit only stops sending (the inbox already holds a link
  // sent inside the hour); the address limit is the refusal people see.
  identity_link_ip: { count: 10, seconds: 3600, keyedBy: 'ip', counted: 'every request' },
  identity_link_email: { count: 3, seconds: 3600, keyedBy: 'email', counted: 'every request (past it, nothing more is sent)' },
  // An Easer's location on the way to a job. A start mints a new trip token;
  // a point is one position from a phone that posts at most once every 30
  // seconds.
  en_route_start: { count: 30, seconds: 600, keyedBy: 'account', counted: 'every start or resume' },
  en_route_location: { count: 12, seconds: 60, keyedBy: 'booking (the share)', counted: 'every point (a phone sends at most one every 30 s)' },
  // Before a trip token is looked up, so guessing tokens costs no reads.
  en_route_token: { count: 60, seconds: 60, keyedBy: 'ip', counted: 'every request with a trip token' },
});

function buildLimiter(name, spec) {
  if (!redis) return null;
  return new Ratelimit({
    redis,
    limiter: Ratelimit.slidingWindow(spec.count, `${spec.seconds} s`),
    prefix: `rl:${name}`,
    // The in-memory cache keeps a refused key refused inside a warm function
    // until the window ends, even after a refund. Redis is the only record.
    ephemeralCache: false,
    // A slow limiter must not hold a booking for five seconds; it fails open.
    timeout: spec.failClosed ? 5000 : 1500,
  });
}

let limiters = Object.fromEntries(Object.entries(RATE_LIMITS).map(([name, spec]) => [name, buildLimiter(name, spec)]));
let markerStore = null; // memory backend for tests; Redis otherwise
let clock = () => Date.now();
// The limits a function keeps for itself while Redis is unreachable (fallback: 'memory').
let fallbackLimiters = new Map();
function fallbackLimiter(type, spec) {
  if (!fallbackLimiters.has(type)) fallbackLimiters.set(type, memoryLimiter(spec, new Map()));
  return fallbackLimiters.get(type);
}

export function hasDurableRateLimit() {
  return hasRedisConfig;
}

/** The caller's address. Vercel overwrites x-forwarded-for, so it cannot be spoofed there. */
export function clientIp(req) {
  const headers = req?.headers || {};
  const raw = headers['x-vercel-forwarded-for'] || headers['x-forwarded-for'] || headers['x-real-ip'] || req?.socket?.remoteAddress || '';
  return String(Array.isArray(raw) ? raw[0] : raw).split(',')[0].trim() || 'unknown';
}

function specFor(type) {
  const spec = RATE_LIMITS[type];
  if (!spec) throw new Error(`Unknown rate limit "${type}". Add it to RATE_LIMITS in api/_ratelimit.js.`);
  return spec;
}

// Once a minute per limit: a console line and an operational event the owner
// can see (Article 14). A timeout counts: @upstash/ratelimit answers a slow
// Redis with success and reason 'timeout', which used to pass in silence.
const unavailableLogged = new Map();
function logUnavailable(type, error, outcome) {
  const now = clock();
  if ((unavailableLogged.get(type) || 0) > now - 60000) return;
  unavailableLogged.set(type, now);
  const detail = String(error?.message || error || 'unavailable').slice(0, 160);
  console.error(`[ratelimit] ${type} unavailable (${outcome}):`, detail);
  Promise.resolve(recordEvent({
    event_type: 'rate_limiter_failure',
    route: 'api/_ratelimit.js',
    method: 'INTERNAL',
    actor_role: 'system',
    stage: String(type),
    reason_code: 'runtime_exception',
    reason_detail: `${type} limiter unavailable (${detail}); ${outcome}`,
    mutation_result: outcome,
    payload: { bucket: type, outcome },
  })).catch(() => {});
}

function limitResult(spec, result, type, id) {
  if (result.success) return { ok: true, retryAfterSeconds: 0, type, key: id };
  const reset = Number(result.reset) || clock() + spec.seconds * 1000;
  return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((reset - clock()) / 1000)), type, key: id };
}

/**
 * Spend one token. { ok, retryAfterSeconds, type, key }. retryAfterSeconds is
 * the time to the limiter's reset: refused calls are not counted, so the next
 * call after it passes.
 */
export async function checkLimit(type, key) {
  const spec = specFor(type);
  const limiter = limiters[type];
  const id = String(key || 'unknown');
  if (!limiter) return { ok: true, retryAfterSeconds: 0, type, key: id };
  let failure = null;
  try {
    const result = await limiter.limit(id);
    if (result?.reason !== 'timeout') return limitResult(spec, result, type, id);
    failure = new Error(`timed out after ${spec.failClosed ? 5000 : 1500} ms`);
  } catch (error) {
    failure = error;
  }
  if (spec.failClosed) {
    logUnavailable(type, failure, 'refused');
    throw failure;
  }
  if (spec.fallback === 'memory') {
    logUnavailable(type, failure, 'held in the function');
    return { ...limitResult(spec, await fallbackLimiter(type, spec).limit(id), type, id), unavailable: true };
  }
  logUnavailable(type, failure, 'let through');
  return { ok: true, retryAfterSeconds: 0, type, key: id, unavailable: true };
}

/** Give back a token spent by checkLimit (the request was a retry, or refused later). */
export async function refundLimit(type, key) {
  const spec = specFor(type);
  const limiter = limiters[type];
  if (!limiter) return;
  const id = String(key || 'unknown');
  if (spec.fallback === 'memory' && fallbackLimiters.has(type)) {
    await fallbackLimiters.get(type).limit(id, { rate: -1 });
  }
  try { await limiter.limit(id, { rate: -1 }); }
  catch (error) { logUnavailable(type, error, 'refund skipped'); }
}

/**
 * Check several limits in order and stop at the first refusal. Tokens already
 * spent on this request are given back when a later limit refuses, so one
 * refusal never shortens another limit's allowance.
 */
export async function checkLimits(checks) {
  const passed = [];
  for (const { type, key } of checks.filter(Boolean)) {
    const result = await checkLimit(type, key);
    if (!result.ok) {
      await refundLimits(passed);
      return result;
    }
    passed.push({ type, key: result.key });
  }
  return { ok: true, retryAfterSeconds: 0, passed };
}

export async function refundLimits(list) {
  await Promise.all((list || []).filter(Boolean).map(p => refundLimit(p.type, p.key)));
}

/** Boolean form, for owner, Easer and AI routes and for handlers that inject a limiter in tests. */
export async function rateLimitKey(key, type = 'default') {
  return (await checkLimit(type, key)).ok;
}

export async function rateLimit(ip, type = 'default') {
  return rateLimitKey(ip, type);
}

// ── The refusal ─────────────────────────────────────────────────────────────

export function waitMinutes(seconds) {
  return Math.max(1, Math.ceil((Number(seconds) || 60) / 60));
}

/**
 * The wait in words: "2 minutes" up to an hour, then whole hours rounded up
 * ("3 hours"), so nobody is told "1440 minutes". Never shorter than the real
 * wait, so trying again then works.
 */
export function waitPhrase(seconds) {
  const minutes = waitMinutes(seconds);
  if (minutes <= 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.ceil(minutes / 60);
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}

/** "Please try again in 2 minutes." plus an optional fact ("Nothing was charged."). */
export function rateLimitMessage(seconds, { note = '' } = {}) {
  return [`Please try again in ${waitPhrase(seconds)}.`, note].filter(Boolean).join(' ');
}

function hashSecret() {
  return process.env.OBS_HASH_SECRET
    || process.env.LEGAL_CONSENT_HASH_SECRET
    || process.env.GUEST_ACCESS_TOKEN_SECRET
    || process.env.OWNER_SESSION_SECRET
    || process.env.STRIPE_WEBHOOK_SECRET
    || 'aae-rate-limit';
}

/** A keyed hash, so an IPv4 address cannot be recovered by trying every one. */
export function rateLimitKeyHash(type, key) {
  return createHmac('sha256', String(hashSecret())).update(`${type}:${key}`).digest('hex').slice(0, 16);
}

async function firstInWindow(marker, seconds) {
  if (markerStore) {
    const now = clock();
    if ((markerStore.get(marker) || 0) > now) return false;
    markerStore.set(marker, now + seconds * 1000);
    return true;
  }
  if (!redis) return true;
  try {
    const set = await redis.set(marker, '1', { nx: true, ex: Math.max(1, Math.ceil(seconds)) });
    return set === 'OK' || set === true;
  } catch {
    return false;
  }
}

async function seenInWindow(marker) {
  if (markerStore) return (markerStore.get(marker) || 0) > clock();
  if (!redis) return false;
  try { return !!(await redis.get(marker)); } catch { return false; }
}

async function markSeen(marker, seconds) {
  if (markerStore) { markerStore.set(marker, clock() + seconds * 1000); return; }
  if (!redis) return;
  try { await redis.set(marker, '1', { ex: Math.max(1, Math.ceil(seconds)) }); } catch { /* the next refresh counts it again */ }
}

let recordEvent = async (row) => {
  try {
    const [{ getSupabase }, { insertOperationalEventFailOpen }] = await Promise.all([
      import('./_supabase.js'),
      import('./_observability.js'),
    ]);
    await insertOperationalEventFailOpen(getSupabase(), row);
  } catch (error) {
    console.warn('[ratelimit] refusal not recorded:', error?.message || error);
  }
};

/**
 * Answer a refused request: Retry-After, the wait in words, and the record.
 * `message(wait, type)` replaces the standard sentence where a route has a
 * truer one (an email code already sent); `wait` is waitPhrase ("2 minutes",
 * "3 hours"); returning null keeps the standard one. `onRefused` runs once per
 * person per window, after the event is recorded (a blocked booking becomes a
 * lead). The body keeps the { error } shape every client already shows as written.
 */
export async function sendRateLimited(req, res, {
  retryAfterSeconds, type, key = '', route = '', note = '', message = null, onRefused = null, ref = null,
} = {}) {
  const seconds = Math.max(1, Math.ceil(Number(retryAfterSeconds) || 60));
  const wait = waitPhrase(seconds);
  const custom = typeof message === 'function' ? message(wait, type) : null;
  const text = custom || rateLimitMessage(seconds, { note });
  try {
    const keyHash = rateLimitKeyHash(type, key);
    if (await firstInWindow(`rlog:${type}:${keyHash}`, seconds)) {
      await recordEvent({
        event_type: 'customer_rate_limited',
        route: String(route || req?.url || 'unknown').split('?')[0].slice(0, 120),
        method: String(req?.method || 'POST'),
        actor_role: 'customer',
        stage: String(type || ''),
        status_code: 429,
        reason_code: 'rate_limited',
        reason_detail: `${type} limit reached; asked to wait ${wait}`,
        mutation_result: 'refused',
        payload: { bucket: type, retryAfterSeconds: seconds, keyHash, ref: ref ? String(ref).slice(0, 40) : null },
      });
      if (typeof onRefused === 'function') {
        try { await onRefused(); } catch (error) { console.warn('[ratelimit] lead not saved:', error?.message || error); }
      }
    }
  } catch (error) {
    console.warn('[ratelimit] refusal bookkeeping failed:', error?.message || error);
  }
  if (typeof res.setHeader === 'function') res.setHeader('Retry-After', String(seconds));
  return res.status(429).json({ error: text, code: 'RATE_LIMITED', retryAfterSeconds: seconds });
}

/**
 * Check, and answer the refusal when there is one. Returns true when the
 * request may go on. checks: [{ type, key }], checked in order.
 */
export async function limitOrRespond(req, res, checks, options = {}) {
  const result = await checkLimits(Array.isArray(checks) ? checks : [checks]);
  if (result.ok) return true;
  await sendRateLimited(req, res, { ...options, retryAfterSeconds: result.retryAfterSeconds, type: result.type, key: result.key });
  return false;
}

// ── Codes typed into the price box (promo, gift card) ─────────────────────────

/**
 * Before looking up a code the customer typed. A code this address already
 * tried inside the window passes free, so the price box refreshing with the
 * same code (every edit, screen and retry) never counts; a new code spends one
 * token of code_guess. Returns { ok, retryAfterSeconds, type, key, counted, marker }.
 * When it refuses, the code is not looked up at all, so a refusal never tells
 * a guesser whether the code was right. Call settleCodeGuess after the lookup.
 */
export async function checkCodeGuess(ip, code, { kind = 'promo' } = {}) {
  const spec = specFor('code_guess');
  const normalized = String(code || '').trim().toUpperCase();
  const marker = `rlseen:code_guess:${rateLimitKeyHash(`code_guess:${kind}`, `${ip}:${normalized}`)}`;
  if (await seenInWindow(marker)) return { ok: true, retryAfterSeconds: 0, type: 'code_guess', key: String(ip), counted: false, marker, seconds: spec.seconds };
  const result = await checkLimit('code_guess', ip);
  return { ...result, counted: result.ok, marker, seconds: spec.seconds };
}

/** After the lookup: a code that matched gives its token back; either way it is free on the next refresh. */
export async function settleCodeGuess(guess, { matched }) {
  if (!guess?.ok) return;
  if (guess.counted && matched) await refundLimit('code_guess', guess.key);
  if (guess.marker) await markSeen(guess.marker, guess.seconds || specFor('code_guess').seconds);
}

// ── Email codes (app sign-in, booking lookup, AssembleCash) ─────────────────

/**
 * Before emailing a code. Returns 'send', 'quiet', or null when the refusal
 * was already answered.
 *
 * 'quiet' means: answer "sent" and email nothing. It is only returned when the
 * inbox is past its hourly allowance AND `hasOpenCode()` says a code that still
 * works is already there, so the person holding the inbox can always sign in
 * and "sent" is never said with no code to enter (Article 16). With no live
 * code the send goes ahead, bounded by the per-address limits above, so a
 * stranger who knows the address cannot lock its owner out.
 * `hasOpenCode` defaults to "no", which always sends.
 */
export async function limitCodeSend(req, res, { scope, email, route, hasOpenCode = null }) {
  const ip = clientIp(req);
  const e = String(email || '').trim().toLowerCase();
  const allowed = await limitOrRespond(req, res, [
    { type: 'code_send', key: `${scope}:${ip}:${e}` },
    { type: 'code_send_ip', key: `${scope}:${ip}` },
  ], {
    route,
    // Only the per-inbox limit proves a code went to this address.
    message: (wait, type) => (type === 'code_send'
      ? `We already sent a code to ${e}. Check your inbox and spam folder, or request a new one in ${wait}.`
      : null),
  });
  if (!allowed) return null;
  const perEmail = await checkLimit('code_send_email', `${scope}:${e}`);
  if (perEmail.ok) return 'send';
  let open = false;
  try { open = typeof hasOpenCode === 'function' ? !!(await hasOpenCode()) : false; }
  catch (error) { console.warn('[ratelimit] open-code check failed; sending:', error?.message || error); open = false; }
  return open ? 'quiet' : 'send';
}

/** Before checking a typed code. True when the request may go on. */
export async function limitCodeVerify(req, res, { scope, email, route }) {
  const ip = clientIp(req);
  const e = String(email || '').trim().toLowerCase();
  return limitOrRespond(req, res, [
    { type: 'code_verify', key: `${scope}:${ip}:${e}` },
  ], { route });
}

// ── Tests ───────────────────────────────────────────────────────────────────

function memoryLimiter(spec, store) {
  // The same arithmetic as @upstash/ratelimit's sliding window: fixed windows,
  // the previous one weighted by how much of it still overlaps, refusals not
  // counted, reset at the end of the current window.
  return {
    async limit(key, opts = {}) {
      const rate = opts.rate ?? 1;
      const now = clock();
      const windowMs = spec.seconds * 1000;
      const current = Math.floor(now / windowMs);
      const currentKey = `${key}:${current}`;
      const previousUsed = store.get(`${key}:${current - 1}`) || 0;
      const used = store.get(currentKey) || 0;
      const weighted = Math.floor((1 - (now % windowMs) / windowMs) * previousUsed);
      const reset = (current + 1) * windowMs;
      if (rate > 0 && weighted + used >= spec.count) return { success: false, reset, limit: spec.count, remaining: 0 };
      store.set(currentKey, used + rate);
      return { success: true, reset, limit: spec.count, remaining: spec.count - (weighted + used + rate) };
    },
  };
}

/** Swap Redis for an in-memory limiter with the same rules and a test clock. */
export function _useMemoryRateLimitsForTests({ now = () => Date.now(), record = null } = {}) {
  clock = now;
  markerStore = new Map();
  limiters = Object.fromEntries(Object.entries(RATE_LIMITS).map(([name, spec]) => [name, memoryLimiter(spec, new Map())]));
  fallbackLimiters = new Map();
  unavailableLogged.clear();
  if (record) recordEvent = record;
}

/** Redis down: every limit throws, or (`{ timeout: true }`) answers like a timed-out @upstash/ratelimit. */
export function _useFailingRateLimitsForTests(error = new Error('limiter down'), { timeout = false } = {}) {
  fallbackLimiters = new Map();
  unavailableLogged.clear();
  limiters = Object.fromEntries(Object.keys(RATE_LIMITS).map(name => [name, {
    limit: timeout
      ? async () => ({ success: true, limit: 0, remaining: 0, reset: 0, pending: Promise.resolve(), reason: 'timeout' })
      : async () => { throw error; },
  }]));
}
