import { appointmentTimestampMs, chicagoTodayIso, localCalendarDate, parseIsoCalendarDate } from './booking/_appt-date.js';
import { maskCustomerNameForEaser } from './booking/_customer-contact-release.js';
import { normalizePersonName } from './_person-name.js';
import { sendEmail, ownerEmail, esc } from './_email.js';
import { writeFinancialAudit } from './_financial-audit.js';

/**
 * Instant payout: every rule in one place (Article 1).
 *
 * What an Easer is offered, what they are told when Stripe refuses, when the
 * offer is withdrawn after a refusal and when it comes back, and what the owner
 * is told. api/assembler/instant-payout.js (the Easer's endpoint),
 * api/owner/instant-payouts.js (the owner's Turn back on) and Live Ops read
 * from here; none of them decides any of this for itself.
 *
 * THE INCIDENT (owner, 2026-12-21). The Easer app offered "Available now
 * $96.21, Instant fee (1.5%) -$1.44, You receive $94.77, Get paid now". The tap
 * showed Stripe's own words: "You have exceeded your daily volume limit of
 * $0.00 usd for Instant Payouts across your connected accounts. Please contact
 * us at https://support.stripe.com/contact/email for assistance." Instant
 * payout had never once succeeded. Three things were wrong:
 *
 *   1. Stripe's platform-facing error reached the Easer word for word, with
 *      an instruction to contact Stripe about a problem that is ours.
 *   2. Nothing remembered the refusal, so every Easer kept being offered a
 *      payout Stripe would refuse (Rule 16: a tap bound to fail).
 *   3. The fee was ours, not Stripe's. Our Easers are Express accounts
 *      (api/assembler/connect-link.js), and for those Stripe bills the
 *      instant payout fee to the PLATFORM (fee payer application_express;
 *      docs.stripe.com/connect/direct-charges-fee-payer-behavior). The Easer is
 *      charged only what the platform sets in Stripe's Platform Pricing Tool,
 *      and Stripe reports exactly that per destination in
 *      balance.instant_available[].net_available. Production showed net equal
 *      to gross ($96.21), so the "-$1.44" was never going to be taken: the
 *      screen stated a deduction that did not exist (Article 16).
 *
 * WHAT STRIPE SAYS (docs.stripe.com/connect/instant-payouts, read 2026-12-21)
 *   - "Instant Payouts requires your platform to have an active Instant
 *     Payouts daily volume limit." The limit is shared by every connected
 *     account and resets at midnight US Central. No API field shows it, so the
 *     only way to know it is $0 is a refusal; that refusal is remembered here.
 *   - Raising it is a request to Stripe support, subject to risk review.
 *   - "When using application fees, always use the Balance object's
 *     instant_available.net_available property to determine the maximum payout
 *     amount... Using the gross instant_available.amount instead can cause
 *     payout failures." So the payout asks for the net amount, to the
 *     destination Stripe priced it for.
 *   - US limits: $0.50 to $9,999 per payout, 10 per account per day.
 */

const TIME_ZONE = 'America/Chicago';
const HOUR_MS = 3600000;

// Where the owner asks for the platform's Instant Payouts limit (the link in Stripe's own refusal).
export const STRIPE_SUPPORT_URL = 'https://support.stripe.com/contact/email';

export const INSTANT_PAYOUT_RULES = Object.freeze({
  // Our own floor, not Stripe's ($0.50): an instant payout under $5 is not offered.
  minPayoutCents: 500,
  // Stripe's US ceiling for one instant payout.
  maxPayoutCents: 999900,
  // A fee the platform sets in Stripe is never offered when it takes more than this share.
  maxFeeSharePct: 10,
});

// operational_events rows that hold the pause (no migration: migration 012's
// table, unique on (request_id, event_type), already written by several routes).
export const INSTANT_PAUSED_EVENT = 'instant_payout_paused';
export const INSTANT_RESUMED_EVENT = 'instant_payout_resumed';
const ROUTE = '/api/assembler/instant-payout';

// The machine codes the apps receive. The words are below; the apps never
// build their own.
export const INSTANT_PAYOUT_CODE = Object.freeze({
  UNAVAILABLE: 'INSTANT_PAYOUT_UNAVAILABLE',
  NOT_TODAY: 'INSTANT_PAYOUT_NOT_TODAY',
  ACCOUNT_PAYOUTS_OFF: 'INSTANT_PAYOUT_ACCOUNT_PAYOUTS_OFF',
  NEEDS_DEBIT_CARD: 'INSTANT_PAYOUT_NEEDS_DEBIT_CARD',
  CARD_NOT_SUPPORTED: 'INSTANT_PAYOUT_CARD_NOT_SUPPORTED',
  NOTHING_AVAILABLE: 'INSTANT_PAYOUT_NOTHING_AVAILABLE',
  BELOW_MINIMUM: 'INSTANT_PAYOUT_BELOW_MINIMUM',
  QUOTE_STALE: 'QUOTE_STALE',
});

const money = cents => `$${(Math.max(0, Number(cents) || 0) / 100).toFixed(2)}`;

// What an Easer reads. The fact and the one action; never the reason behind a
// rule, never the payment processor, never a person to contact (CLAUDE.md
// seat 15, Rule 16, AGENTS.md copy boundary).
export const EASER_INSTANT_WORDS = Object.freeze({
  [INSTANT_PAYOUT_CODE.UNAVAILABLE]: 'Instant payout is not available right now. Your earnings still go to your bank on the standard schedule at no charge.',
  [INSTANT_PAYOUT_CODE.NOT_TODAY]: 'Instant payout is not available again today. Your earnings still go to your bank on the standard schedule at no charge.',
  // Stripe turned payouts off on the account, so the standard schedule is not promised either.
  [INSTANT_PAYOUT_CODE.ACCOUNT_PAYOUTS_OFF]: 'Instant payout is not available right now.',
  [INSTANT_PAYOUT_CODE.NEEDS_DEBIT_CARD]: 'To get paid instantly, add a debit card in your payout settings.',
  [INSTANT_PAYOUT_CODE.CARD_NOT_SUPPORTED]: 'Instant payout cannot go to this card. Add a debit card that is not prepaid in your payout settings.',
  [INSTANT_PAYOUT_CODE.NOTHING_AVAILABLE]: 'No earnings are ready for instant payout yet.',
  [INSTANT_PAYOUT_CODE.BELOW_MINIMUM]: `Instant payout starts at ${money(INSTANT_PAYOUT_RULES.minPayoutCents)}. Your earnings still go to your bank on the standard schedule at no charge.`,
  [INSTANT_PAYOUT_CODE.QUOTE_STALE]: 'Your available amount changed. Check the new amount and try again.',
});

/** INSTANT_PAYOUTS_ENABLED: on unless set to "false". Off withdraws the offer with the same plain words. */
export function instantPayoutsSwitchedOn(env = process.env) {
  return String(env?.INSTANT_PAYOUTS_ENABLED ?? '').trim().toLowerCase() !== 'false';
}

// ── What Stripe says the Easer can take now ─────────────────────────────────

const cents = value => Math.max(0, Math.round(Number(value) || 0));

/**
 * Pure: Stripe's balance (retrieved with expand instant_available.net_available)
 * and the account's external accounts, read into what can be offered.
 *   grossCents     Stripe's instant_available (USD), before any platform fee
 *   netCents       what Stripe says the chosen destination would receive, or
 *                  null when Stripe priced no instant-capable destination
 *   destination    that destination's id
 *   availableCents the settled balance (the free, standard schedule)
 */
export function readInstantBalance(balance, externalAccounts = []) {
  const usd = rows => (Array.isArray(rows) ? rows : []).filter(row => row && row.currency === 'usd');
  const instantRows = usd(balance?.instant_available);
  const grossCents = instantRows.reduce((sum, row) => sum + cents(row.amount), 0);
  const availableCents = usd(balance?.available).reduce((sum, row) => sum + cents(row.amount), 0);
  const capable = (Array.isArray(externalAccounts) ? externalAccounts : [])
    .filter(e => e && Array.isArray(e.available_payout_methods) && e.available_payout_methods.includes('instant'));
  const capableIds = new Set(capable.map(e => e.id));
  const priced = instantRows
    .flatMap(row => (Array.isArray(row.net_available) ? row.net_available : []))
    .filter(entry => entry && capableIds.has(entry.destination) && Number.isFinite(Number(entry.amount)));
  const preferred = capable.find(e => e.default_for_currency)?.id;
  const chosen = priced.find(entry => entry.destination === preferred) || priced[0] || null;
  return {
    grossCents,
    availableCents,
    instantCapable: capable.length > 0,
    destination: chosen ? chosen.destination : null,
    netCents: chosen ? cents(chosen.amount) : null,
  };
}

/**
 * Pure: the quote, from Stripe's own two numbers. The fee is gross minus what
 * Stripe says the Easer receives; nothing here knows a percentage. The payout
 * asks for the net amount (Stripe's rule when a platform fee is set; equal to
 * the gross when none is).
 */
export function priceInstantPayout({ grossCents, netCents }) {
  const gross = cents(grossCents);
  const net = netCents == null ? null : cents(netCents);
  if (net == null) return { grossCents: gross, feeCents: 0, netCents: 0, payoutCents: 0, feePct: 0, eligible: false, priced: false };
  const fee = Math.max(0, gross - net);
  let payout = net;
  let shownGross = gross;
  if (payout > INSTANT_PAYOUT_RULES.maxPayoutCents) {
    // With no fee the amount is simply capped. With a fee, the fee on a
    // smaller amount is Stripe's to say, so nothing is offered.
    if (fee > 0) return { grossCents: gross, feeCents: fee, netCents: net, payoutCents: 0, feePct: 0, eligible: false, priced: true, overMaximum: true };
    payout = INSTANT_PAYOUT_RULES.maxPayoutCents;
    shownGross = payout;
  }
  const feePct = shownGross > 0 ? Math.round((fee * 1000) / shownGross) / 10 : 0;
  return {
    grossCents: shownGross,
    feeCents: fee,
    netCents: payout,
    payoutCents: payout,
    feePct,
    eligible: payout >= INSTANT_PAYOUT_RULES.minPayoutCents
      && shownGross > 0
      && (fee * 100) / shownGross <= INSTANT_PAYOUT_RULES.maxFeeSharePct,
    priced: true,
  };
}

/**
 * Pure: the answer to "can this Easer get paid now?", from the Stripe reading
 * and the gate (switch and remembered refusals). The body the quote returns.
 *   instantAvailable  the offer can be sent now
 *   eligible          the amount passes our rules (both must be true to offer)
 *   showReason        the screen states `reason` in place of the offer: only
 *                     when the Easer has money Stripe would pay instantly
 */
export function instantQuoteVerdict(reading, gate = { open: true }) {
  const price = priceInstantPayout(reading);
  const amounts = {
    grossCents: price.grossCents,
    feeCents: price.feeCents,
    netCents: price.netCents,
    feePct: price.feePct,
  };
  const hasMoney = reading.grossCents > 0;
  const closed = (code, showReason) => ({
    instantAvailable: false, eligible: false, code, reason: EASER_INSTANT_WORDS[code], showReason, ...amounts,
  });
  if (!gate.open) return closed(gate.code || INSTANT_PAYOUT_CODE.UNAVAILABLE, hasMoney);
  // Not put on the card: asking an Easer to add a debit card for a payout
  // Stripe has never yet sent would be work bound to fail (Rule 16; backlog
  // INSTANT-PAYOUT-PLATFORM-LIMIT decides this once one succeeds).
  if (!reading.instantCapable) return closed(INSTANT_PAYOUT_CODE.NEEDS_DEBIT_CARD, false);
  if (!hasMoney) return closed(INSTANT_PAYOUT_CODE.NOTHING_AVAILABLE, false);
  if (!price.priced) return closed(INSTANT_PAYOUT_CODE.UNAVAILABLE, false);
  if (price.overMaximum) return closed(INSTANT_PAYOUT_CODE.UNAVAILABLE, true);
  if (!price.eligible) {
    return { instantAvailable: true, eligible: false, code: INSTANT_PAYOUT_CODE.BELOW_MINIMUM, reason: EASER_INSTANT_WORDS[INSTANT_PAYOUT_CODE.BELOW_MINIMUM], showReason: false, ...amounts };
  }
  return { instantAvailable: true, eligible: true, code: null, reason: null, showReason: false, ...amounts, payoutCents: price.payoutCents, destination: reading.destination };
}

// ── Stripe's refusals ───────────────────────────────────────────────────────

export const REFUSAL_KIND = Object.freeze({
  PLATFORM_NOT_ACTIVATED: 'platform_limit_not_activated',
  PLATFORM_DAILY_LIMIT: 'platform_daily_limit_reached',
  ACCOUNT_NOT_ENABLED: 'account_not_enabled',
  ACCOUNT_PAYOUTS_OFF: 'account_payouts_off',
  ACCOUNT_DAILY_LIMIT: 'account_daily_limit_reached',
  DESTINATION_UNSUPPORTED: 'destination_unsupported',
  CARD_NOT_SUPPORTED: 'card_not_supported',
  AMOUNT_CHANGED: 'amount_changed',
  UNKNOWN_REQUEST: 'unknown_request_refusal',
  UNKNOWN: 'unknown',
});

// The words in the one refusal ever seen: "daily volume limit of $0.00 usd for
// Instant Payouts across your connected accounts". Stripe does not publish
// which code carries it and our old handler never logged the code, so a
// refusal that names the platform-wide limit is read as one whatever its code.
const PLATFORM_WIDE = /across (?:all )?(?:of )?your connected accounts/i;
// "$0", "$0.00" or "0.00 usd", never "$0.50": the zero must end the amount.
const ZERO_LIMIT = /limit of \$?0(?:\.0+)?(?![\d.])/i;

const KIND_RULES = Object.freeze({
  // scope: who stops being offered; until: when the offer may return on its
  // own (null = only the owner's Turn back on, or a payout that succeeds).
  // audit: 'failed' puts the refusal in Live Ops' recorded failures, for what
  // the owner should see that no alert below already says.
  [REFUSAL_KIND.PLATFORM_NOT_ACTIVATED]: { scope: 'platform', until: null, ownerAlert: true, audit: 'refused', code: INSTANT_PAYOUT_CODE.UNAVAILABLE },
  [REFUSAL_KIND.PLATFORM_DAILY_LIMIT]: { scope: 'platform', until: 'midnight', ownerAlert: true, audit: 'refused', code: INSTANT_PAYOUT_CODE.UNAVAILABLE },
  [REFUSAL_KIND.ACCOUNT_NOT_ENABLED]: { scope: 'easer', until: null, ownerAlert: true, audit: 'refused', code: INSTANT_PAYOUT_CODE.UNAVAILABLE },
  // Our record said payouts were on and Stripe says they are off: standard payouts stop too, so the owner sees it.
  [REFUSAL_KIND.ACCOUNT_PAYOUTS_OFF]: { scope: 'easer', until: 'midnight', ownerAlert: false, audit: 'failed', code: INSTANT_PAYOUT_CODE.ACCOUNT_PAYOUTS_OFF },
  [REFUSAL_KIND.ACCOUNT_DAILY_LIMIT]: { scope: 'easer', until: 'midnight', ownerAlert: false, audit: 'refused', code: INSTANT_PAYOUT_CODE.NOT_TODAY },
  [REFUSAL_KIND.DESTINATION_UNSUPPORTED]: { scope: 'easer', until: 'midnight', ownerAlert: false, audit: 'refused', code: INSTANT_PAYOUT_CODE.UNAVAILABLE, destinationSpecific: true },
  [REFUSAL_KIND.CARD_NOT_SUPPORTED]: { scope: 'easer', until: 'midnight', ownerAlert: false, audit: 'refused', code: INSTANT_PAYOUT_CODE.CARD_NOT_SUPPORTED, destinationSpecific: true },
  [REFUSAL_KIND.AMOUNT_CHANGED]: { scope: null, until: null, ownerAlert: false, audit: 'refused', code: INSTANT_PAYOUT_CODE.QUOTE_STALE },
  // A request Stripe would refuse again, for a reason not listed: that Easer waits a day; the owner sees it in Live Ops.
  [REFUSAL_KIND.UNKNOWN_REQUEST]: { scope: 'easer', until: 'midnight', ownerAlert: false, audit: 'failed', code: INSTANT_PAYOUT_CODE.UNAVAILABLE, unrecognised: true },
  // Stripe unreachable, rate limited or erroring: nothing is remembered; the next tap may work.
  [REFUSAL_KIND.UNKNOWN]: { scope: null, until: null, ownerAlert: false, audit: 'failed', code: INSTANT_PAYOUT_CODE.UNAVAILABLE, unrecognised: true },
});

/**
 * Pure: a payouts.create error, read by Stripe's error code (docs.stripe.com/
 * error-codes; only codes on that page are named here) into what happens next.
 * The Easer's words come from the result's `code`; Stripe's message is kept
 * for the logs and the audit only.
 */
export function classifyInstantPayoutRefusal(err) {
  const stripeCode = String(err?.code || err?.raw?.code || '').trim();
  const stripeType = String(err?.rawType || err?.raw?.type || err?.type || '').trim();
  const stripeMessage = String(err?.message || err?.raw?.message || '').trim();
  let kind;
  if (stripeCode === 'instant_payouts_limit_exceeded' || PLATFORM_WIDE.test(stripeMessage)) {
    kind = ZERO_LIMIT.test(stripeMessage) ? REFUSAL_KIND.PLATFORM_NOT_ACTIVATED : REFUSAL_KIND.PLATFORM_DAILY_LIMIT;
  } else if (stripeCode === 'instant_payouts_config_disabled') {
    kind = REFUSAL_KIND.ACCOUNT_NOT_ENABLED;
  } else if (stripeCode === 'payouts_not_allowed') {
    kind = REFUSAL_KIND.ACCOUNT_PAYOUTS_OFF;
  } else if (stripeCode === 'payouts_limit_exceeded') {
    kind = REFUSAL_KIND.ACCOUNT_DAILY_LIMIT;
  } else if (stripeCode === 'instant_payouts_unsupported') {
    kind = REFUSAL_KIND.DESTINATION_UNSUPPORTED;
  } else if (stripeCode === 'invalid_card_type') {
    kind = REFUSAL_KIND.CARD_NOT_SUPPORTED;
  } else if (['balance_insufficient', 'amount_too_large', 'amount_too_small'].includes(stripeCode)) {
    kind = REFUSAL_KIND.AMOUNT_CHANGED;
  } else if (/invalid_request_error|StripeInvalidRequestError|card_error|StripeCardError/.test(stripeType)) {
    kind = REFUSAL_KIND.UNKNOWN_REQUEST;
  } else {
    kind = REFUSAL_KIND.UNKNOWN;
  }
  const rule = KIND_RULES[kind];
  return {
    kind,
    scope: rule.scope,
    until: rule.until,
    ownerAlert: rule.ownerAlert,
    auditStatus: rule.audit,
    destinationSpecific: rule.destinationSpecific === true,
    unrecognised: rule.unrecognised === true,
    code: rule.code,
    easerMessage: EASER_INSTANT_WORDS[rule.code],
    stripeCode: stripeCode || null,
    stripeType: stripeType || null,
    stripeMessage: stripeMessage || null,
    stripeRequestId: err?.requestId || err?.raw?.requestId || null,
  };
}

// ── Time ────────────────────────────────────────────────────────────────────

/** The first instant of the next calendar day in US Central, when Stripe's daily limits reset. */
export function nextCentralMidnight(now = new Date()) {
  const today = parseIsoCalendarDate(chicagoTodayIso(now));
  const tomorrow = new Date(today.getTime() + 24 * HOUR_MS).toISOString().slice(0, 10);
  let t = appointmentTimestampMs(tomorrow, '12:00 AM', TIME_ZONE);
  // The zone offset is read at noon; on a clock-change day midnight sits an hour to one side.
  if (localCalendarDate(new Date(t), TIME_ZONE) !== tomorrow) t += HOUR_MS;
  else if (localCalendarDate(new Date(t - HOUR_MS), TIME_ZONE) === tomorrow) t -= HOUR_MS;
  return new Date(t);
}

// ── The remembered refusals ─────────────────────────────────────────────────

const scopeKey = (scope, easerId) => (scope === 'platform' ? 'platform' : `easer:${easerId}`);
const asMs = value => {
  const ms = Date.parse(value || '');
  return Number.isFinite(ms) ? ms : null;
};

/**
 * Pure: the pauses still in force. A pause ends when its `until` has passed,
 * or when a Turn back on (scope 'all') or a resume for its own scope was
 * recorded after its latest refusal. A pause tied to one destination binds
 * only while that destination is the one Stripe would pay.
 */
export function activePauses(pauseRows = [], resumeRows = [], { now = new Date(), easerId = null, destination = null } = {}) {
  const nowMs = now.getTime();
  const latestResume = new Map();
  for (const row of resumeRows || []) {
    // Both times come from the server that wrote them (payload), so a
    // database clock a moment apart cannot reorder a refusal and a resume.
    const at = asMs(row?.payload?.at) ?? asMs(row?.created_at);
    const key = String(row?.reason_detail || '');
    if (at != null && (!latestResume.has(key) || at > latestResume.get(key))) latestResume.set(key, at);
  }
  const resumedAfter = (scope, refusedAt) => {
    const all = latestResume.get('all');
    const own = latestResume.get(scope);
    return (all != null && all >= refusedAt) || (own != null && own >= refusedAt);
  };
  const seen = new Set();
  const active = [];
  for (const row of pauseRows || []) {
    const p = row?.payload || {};
    const scope = String(row?.reason_detail || p.scope || '');
    if (easerId && scope !== 'platform' && scope !== `easer:${easerId}`) continue;
    const refusedAt = asMs(p.lastRefusedAt) ?? asMs(row?.created_at);
    if (refusedAt == null) continue;
    const untilMs = asMs(p.until);
    if (p.until && untilMs != null && untilMs <= nowMs) continue;
    if (resumedAfter(scope, refusedAt)) continue;
    if (p.destination && destination && p.destination !== destination) continue;
    const kind = String(row?.reason_code || p.kind || '');
    const key = `${scope}|${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    active.push({ scope, kind, until: p.until || null, refusedAt: new Date(refusedAt).toISOString(), easerId: p.easerId || null, easerLabel: p.easerLabel || null, amountCents: Number(p.amountCents) || 0 });
  }
  return active.sort((a, b) => (a.scope === 'platform' ? -1 : 0) - (b.scope === 'platform' ? -1 : 0) || b.refusedAt.localeCompare(a.refusedAt));
}

async function readPauseRows(sb, scopes) {
  const pausesQuery = sb.from('operational_events')
    .select('reason_code, reason_detail, payload, created_at')
    .eq('event_type', INSTANT_PAUSED_EVENT);
  const resumesQuery = sb.from('operational_events')
    .select('reason_detail, payload, created_at')
    .eq('event_type', INSTANT_RESUMED_EVENT);
  const [pauses, resumes] = await Promise.all([
    (scopes ? pausesQuery.in('reason_detail', scopes) : pausesQuery).order('created_at', { ascending: false }).limit(200),
    (scopes ? resumesQuery.in('reason_detail', ['all', ...scopes]) : resumesQuery).order('created_at', { ascending: false }).limit(200),
  ]);
  if (pauses.error) throw pauses.error;
  if (resumes.error) throw resumes.error;
  return { pauses: pauses.data || [], resumes: resumes.data || [] };
}

/**
 * Whether this Easer may be offered an instant payout now: the switch first,
 * then any refusal still remembered for the platform or for them.
 * Returns { open, code, pauses, error }. A failed read leaves the offer open
 * (Stripe still decides, and its refusal is handled) and is logged.
 */
export async function instantPayoutGate(sb, { easerId, destination = null, now = new Date(), env = process.env } = {}) {
  if (!instantPayoutsSwitchedOn(env)) return { open: false, code: INSTANT_PAYOUT_CODE.UNAVAILABLE, switchedOff: true, pauses: [] };
  let rows;
  try {
    rows = await readPauseRows(sb, ['platform', scopeKey('easer', easerId)]);
  } catch (err) {
    console.error('[instant-payout] pause state unreadable:', err?.message || err);
    return { open: true, code: null, pauses: [], error: err?.message || String(err) };
  }
  const pauses = activePauses(rows.pauses, rows.resumes, { now, easerId, destination });
  if (!pauses.length) return { open: true, code: null, pauses };
  return { open: false, code: KIND_RULES[pauses[0].kind]?.code || INSTANT_PAYOUT_CODE.UNAVAILABLE, pauses };
}

/** Remember a refusal so nobody is offered what Stripe will refuse. Upserted once per scope, kind and Central day. */
export async function recordInstantPayoutPause(sb, { refusal, easerId, easerLabel = null, destination = null, amountCents = 0, now = new Date() }) {
  if (!refusal?.scope) return { ok: true, recorded: false };
  const scope = scopeKey(refusal.scope, easerId);
  const until = refusal.until === 'midnight' ? nextCentralMidnight(now).toISOString() : null;
  const row = {
    request_id: `instant-payout-paused:${scope}:${refusal.kind}:${chicagoTodayIso(now)}`,
    event_type: INSTANT_PAUSED_EVENT,
    route: ROUTE,
    method: 'POST',
    actor_role: 'easer',
    stage: 'payout',
    status_code: 402,
    reason_code: refusal.kind,
    reason_detail: scope,
    mutation_result: 'refused',
    payload: {
      kind: refusal.kind,
      scope,
      until,
      lastRefusedAt: now.toISOString(),
      destination: refusal.destinationSpecific ? destination : null,
      amountCents: cents(amountCents),
      easerId: easerId || null,
      easerLabel,
      stripeCode: refusal.stripeCode,
    },
  };
  try {
    const { error } = await sb.from('operational_events').upsert(row, { onConflict: 'request_id,event_type' });
    if (error) throw error;
    return { ok: true, recorded: true, until };
  } catch (err) {
    console.error('[instant-payout] pause not recorded:', err?.message || err);
    return { ok: false, recorded: false, error: err?.message || String(err) };
  }
}

/**
 * Lift pauses. scope 'all' (the owner's Turn back on) lifts every one; a
 * payout that succeeds lifts the platform's and that Easer's, because it
 * proves Stripe pays instantly again.
 */
export async function resumeInstantPayouts(sb, { scopes = ['all'], by = 'owner', now = new Date() } = {}) {
  const stamp = `${now.getTime()}-${Math.random().toString(36).slice(2, 10)}`;
  const rows = scopes.map(scope => ({
    request_id: `instant-payout-resumed:${scope}:${stamp}`,
    event_type: INSTANT_RESUMED_EVENT,
    route: by === 'owner' ? '/api/owner/instant-payouts' : ROUTE,
    method: 'POST',
    actor_role: by === 'owner' ? 'owner' : 'easer',
    stage: 'resume',
    status_code: 200,
    reason_code: by,
    reason_detail: scope,
    mutation_result: 'resumed',
    payload: { by, at: now.toISOString() },
  }));
  try {
    const { error } = await sb.from('operational_events').upsert(rows, { onConflict: 'request_id,event_type' });
    if (error) throw error;
    return { ok: true };
  } catch (err) {
    console.error('[instant-payout] resume not recorded:', err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}

/** After a payout succeeds: lift any pause it disproves. Writes nothing when none is in force. */
export async function clearPausesAfterSuccess(sb, { easerId, now = new Date() }) {
  try {
    const rows = await readPauseRows(sb, ['platform', scopeKey('easer', easerId)]);
    const still = activePauses(rows.pauses, rows.resumes, { now, easerId });
    if (!still.length) return { ok: true, cleared: false };
    const result = await resumeInstantPayouts(sb, { scopes: ['platform', scopeKey('easer', easerId)], by: 'payout_succeeded', now });
    return { ...result, cleared: result.ok };
  } catch (err) {
    console.error('[instant-payout] pause check after payout failed:', err?.message || err);
    return { ok: false, cleared: false, error: err?.message || String(err) };
  }
}

// ── What the owner is told ──────────────────────────────────────────────────

/** "Travis G.": the Easer as the owner's alerts name people. */
export function easerAlertName(fullName) {
  return maskCustomerNameForEaser(normalizePersonName(fullName)) || 'An Easer';
}

/**
 * The owner's sentence for a pause: what was refused, for whom, the amount,
 * and the one thing to do. Plain words; never Stripe's text.
 */
export function ownerInstantPauseWords({ kind, easerLabel, amountCents } = {}) {
  const who = easerLabel || 'An Easer';
  const what = `Stripe refused ${who}'s instant payout of ${money(amountCents)}.`;
  if (kind === REFUSAL_KIND.PLATFORM_NOT_ACTIVATED) {
    return `${what} Your platform's daily Instant Payouts limit is $0, so instant payout is off for every Easer. Ask Stripe support to activate a daily Instant Payouts volume limit for your platform (${STRIPE_SUPPORT_URL}), then press Turn back on. Standard payouts are not affected.`;
  }
  if (kind === REFUSAL_KIND.PLATFORM_DAILY_LIMIT) {
    return `${what} Your platform reached its daily Instant Payouts limit, so instant payout is off for every Easer until midnight Central. To raise the limit, ask Stripe support (${STRIPE_SUPPORT_URL}). Standard payouts are not affected.`;
  }
  if (kind === REFUSAL_KIND.ACCOUNT_NOT_ENABLED) {
    return `${what} Instant Payouts are not turned on for ${who}'s payout account. Ask Stripe support to turn on Instant Payouts for your connected accounts (${STRIPE_SUPPORT_URL}), then press Turn back on. Standard payouts are not affected.`;
  }
  if (kind === REFUSAL_KIND.ACCOUNT_PAYOUTS_OFF) {
    return `${what} Stripe has turned off payouts on ${who}'s payout account, so standard payouts to ${who} are stopped too. Open ${who}'s account under Connect in the Stripe Dashboard to see what it needs.`;
  }
  return `${what} Instant payout is off for ${who} until midnight Central. Standard payouts are not affected.`;
}

/** The plain line written to the financial audit (shown in Live Ops when its audit status is 'failed'). */
export function ownerRefusalAuditLine(refusal, { easerLabel, amountCents } = {}) {
  if (refusal.unrecognised) {
    const who = easerLabel || 'an Easer';
    const after = refusal.scope
      ? `Instant payout is off for ${who} until midnight Central.`
      : `${who} can try again.`;
    return `Stripe refused ${who}'s instant payout of ${money(amountCents)} for a reason this platform does not recognise. ${who} was told instant payout is not available right now. ${after}`;
  }
  return ownerInstantPauseWords({ kind: refusal.kind, easerLabel, amountCents });
}

export function buildOwnerInstantAlertEmail({ kind, easerLabel, amountCents }) {
  const sentence = ownerInstantPauseWords({ kind, easerLabel, amountCents });
  const subject = kind === REFUSAL_KIND.PLATFORM_DAILY_LIMIT
    ? 'Instant payout is off until midnight'
    : 'Instant payout is off: Stripe needs to turn it on';
  const seen = KIND_RULES[kind]?.scope === 'platform'
    ? 'Every Easer sees that instant payout is not available right now, and their earnings still go to their bank on the standard schedule.'
    : `${easerLabel || 'The Easer'} sees that instant payout is not available right now, and their earnings still go to their bank on the standard schedule.`;
  const html = `<div style="font-family:sans-serif;max-width:640px;margin:0 auto;padding:2rem">
    <h2 style="color:#0099CC;margin:0 0 0.5rem">${esc(subject)}</h2>
    <p style="color:#3f3f46;line-height:1.6">${esc(sentence)}</p>
    <p style="color:#3f3f46;line-height:1.6">${esc(seen)}</p>
    <p><a href="${STRIPE_SUPPORT_URL}" style="color:#0099CC">Contact Stripe support</a> &middot; <a href="https://www.assembleatease.com/owner/" style="color:#0099CC">Open Live Ops</a></p>
  </div>`;
  return { subject, html };
}

/** Email the owner, at most once per Central day (notification_log durable key). */
export async function sendOwnerInstantAlert({ kind, easerLabel, amountCents, now = new Date() }, { send = null } = {}) {
  const { subject, html } = buildOwnerInstantAlertEmail({ kind, easerLabel, amountCents });
  const message = {
    to: ownerEmail(),
    subject,
    html,
    meta: {
      notificationType: 'instant_payout_paused_owner',
      recipientType: 'owner',
      notificationKey: `instant-payout-paused:${chicagoTodayIso(now)}`,
    },
  };
  try {
    // `send` is the tests' stand-in; production goes through sendEmail and its notification_log.
    return await (send ? send(message) : sendEmail(message));
  } catch (err) {
    console.error('[instant-payout] owner alert not sent:', err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Everything a Stripe refusal sets in motion: the server log with Stripe's
 * code and words, the remembered pause, the financial audit row and the
 * owner's alert. Returns the Easer's answer: { status, body }. Nothing here
 * can change that answer: every write fails soft.
 */
export async function handleInstantPayoutRefusal(sb, { err, easerId, easerName, accountId, destination, amountCents, now = new Date() }, deps = {}) {
  const refusal = classifyInstantPayoutRefusal(err);
  const easerLabel = easerAlertName(easerName);
  console.error('[instant-payout] Stripe refused the payout', JSON.stringify({
    kind: refusal.kind, stripeCode: refusal.stripeCode, stripeType: refusal.stripeType,
    stripeMessage: refusal.stripeMessage, stripeRequestId: refusal.stripeRequestId, easerId, accountId,
  }));
  const pause = await recordInstantPayoutPause(sb, { refusal, easerId, easerLabel, destination, amountCents, now });
  const auditLine = ownerRefusalAuditLine(refusal, { easerLabel, amountCents });
  await Promise.allSettled([
    writeFinancialAudit(sb, {
      eventType: 'easer_instant_payout_refused',
      // 'failed' puts it in Live Ops' recorded failures; a refusal that is
      // already its own Live Ops alert (or the Easer's to fix) is 'refused'.
      status: refusal.auditStatus,
      metadata: {
        easerId, accountId, destination: destination || null, amountCents: cents(amountCents),
        kind: refusal.kind, stripeCode: refusal.stripeCode, stripeType: refusal.stripeType,
        stripeMessage: refusal.stripeMessage, stripeRequestId: refusal.stripeRequestId,
        pausedUntil: pause.until ?? null, pauseRecorded: pause.recorded === true,
      },
      error: auditLine,
    }),
    refusal.ownerAlert
      ? sendOwnerInstantAlert({ kind: refusal.kind, easerLabel, amountCents, now }, deps)
      : Promise.resolve(null),
  ]);
  return {
    refusal,
    status: refusal.code === INSTANT_PAYOUT_CODE.QUOTE_STALE ? 409 : 402,
    body: { error: refusal.easerMessage, code: refusal.code, instantAvailable: false },
  };
}

/**
 * Live Ops: one alert per pause the owner can act on. Returns { ok, alerts, error }.
 */
export async function loadInstantPayoutAlerts(sb, { now = new Date() } = {}) {
  try {
    const rows = await readPauseRows(sb, null);
    const alerts = activePauses(rows.pauses, rows.resumes, { now })
      .filter(p => KIND_RULES[p.kind]?.ownerAlert)
      .map(p => ({
        type: 'instant_payouts_paused',
        severity: p.kind === REFUSAL_KIND.PLATFORM_DAILY_LIMIT ? 'low' : 'medium',
        ref: '',
        bookingId: '',
        message: ownerInstantPauseWords(p),
        action: 'resume_instant_payouts',
      }));
    return { ok: true, alerts, error: null };
  } catch (err) {
    return { ok: false, alerts: [], error: err?.message || String(err) };
  }
}

/** The owner endpoint's view: the switch and the pauses in force, in owner words. */
export async function loadInstantPayoutStatus(sb, { now = new Date(), env = process.env } = {}) {
  const rows = await readPauseRows(sb, null);
  return {
    switchedOn: instantPayoutsSwitchedOn(env),
    pauses: activePauses(rows.pauses, rows.resumes, { now }).map(p => ({
      scope: p.scope === 'platform' ? 'every Easer' : (p.easerLabel || 'one Easer'),
      kind: p.kind,
      since: p.refusedAt,
      until: p.until,
      message: ownerInstantPauseWords(p),
    })),
  };
}
