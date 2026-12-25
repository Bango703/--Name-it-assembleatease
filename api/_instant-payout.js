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
  // Under our floor with no fee in the quote, so the balance is the payout and the floor can be named.
  BELOW_MINIMUM: 'INSTANT_PAYOUT_BELOW_MINIMUM',
  // Not offered for this amount once a fee is in the quote: under our floor or
  // over the fee share. The fee is Stripe's number, so no floor can be named.
  NOT_FOR_THIS_AMOUNT: 'INSTANT_PAYOUT_NOT_FOR_THIS_AMOUNT',
  QUOTE_STALE: 'QUOTE_STALE',
  // Stripe did not take the request (no answer, or too many at once) and no payout exists.
  NOT_SENT: 'INSTANT_PAYOUT_NOT_SENT',
  // Stripe did not answer and whether the payout exists could not be looked up.
  UNCONFIRMED: 'INSTANT_PAYOUT_UNCONFIRMED',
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
  [INSTANT_PAYOUT_CODE.NOT_FOR_THIS_AMOUNT]: 'Instant payout is not available for this amount. Your earnings still go to your bank on the standard schedule at no charge.',
  [INSTANT_PAYOUT_CODE.QUOTE_STALE]: 'Your available amount changed. Check the new amount and try again.',
  [INSTANT_PAYOUT_CODE.NOT_SENT]: 'Instant payout did not go through. Try again in a few minutes.',
  [INSTANT_PAYOUT_CODE.UNCONFIRMED]: 'Your instant payout could not be confirmed yet. Check again in a few minutes.',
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

const closedVerdict = (amounts, code, showReason) => ({
  instantAvailable: false, eligible: false, code, reason: EASER_INSTANT_WORDS[code], showReason, ...amounts,
});

// The verdict from Stripe's numbers alone, before the switch and the remembered refusals.
function stripeQuoteVerdict(reading) {
  const price = priceInstantPayout(reading);
  const amounts = {
    grossCents: price.grossCents,
    feeCents: price.feeCents,
    netCents: price.netCents,
    feePct: price.feePct,
  };
  const closed = (code, showReason) => closedVerdict(amounts, code, showReason);
  // Not put on the card: asking an Easer to add a debit card for a payout
  // Stripe has never yet sent would be work bound to fail (Rule 16; backlog
  // INSTANT-PAYOUT-PLATFORM-LIMIT decides this once one succeeds).
  if (!reading.instantCapable) return closed(INSTANT_PAYOUT_CODE.NEEDS_DEBIT_CARD, false);
  if (!(reading.grossCents > 0)) return closed(INSTANT_PAYOUT_CODE.NOTHING_AVAILABLE, false);
  if (!price.priced) return closed(INSTANT_PAYOUT_CODE.UNAVAILABLE, false);
  if (price.overMaximum) return closed(INSTANT_PAYOUT_CODE.UNAVAILABLE, true);
  if (!price.eligible) {
    // "Starts at $5.00" is true only with no fee: then the balance the Easer
    // sees is the payout. With a fee (agreement 3.14: 1.5%, $1.00 minimum) an
    // $8 balance is refused for the fee share and a $5.50 one pays out $4.50,
    // so naming $5.00 would be false (Article 16); no amount is named.
    const code = price.feeCents === 0 ? INSTANT_PAYOUT_CODE.BELOW_MINIMUM : INSTANT_PAYOUT_CODE.NOT_FOR_THIS_AMOUNT;
    return { instantAvailable: true, eligible: false, code, reason: EASER_INSTANT_WORDS[code], showReason: false, ...amounts };
  }
  return { instantAvailable: true, eligible: true, code: null, reason: null, showReason: false, ...amounts, payoutCents: price.payoutCents, destination: reading.destination };
}

/**
 * Pure: the answer to "can this Easer get paid now?", from the Stripe reading
 * and the gate (switch and remembered refusals). The body the quote returns.
 *   instantAvailable  the offer can be sent now
 *   eligible          the amount passes our rules (both must be true to offer)
 *   showReason        the screen states `reason` in place of the offer: only
 *                     where the offer itself would otherwise be. Never while
 *                     the owner has the switch off: nobody was refused.
 * rendersZeroFee: the app says it shows a zero fee as no fee line. iPhone
 * builds made before 2026-12-21 print "Instant fee (0%) -$0.00" and "A $0.00
 * instant fee applies.", so a fee-free offer is not sent to them.
 */
export function instantQuoteVerdict(reading, gate = { open: true }, { rendersZeroFee = true } = {}) {
  const verdict = stripeQuoteVerdict(reading);
  const amounts = { grossCents: verdict.grossCents, feeCents: verdict.feeCents, netCents: verdict.netCents, feePct: verdict.feePct };
  const offerable = verdict.instantAvailable && verdict.eligible;
  if (!gate.open) {
    const showReason = !gate.switchedOff && (offerable || verdict.showReason);
    return closedVerdict(amounts, gate.code || INSTANT_PAYOUT_CODE.UNAVAILABLE, showReason);
  }
  if (offerable && verdict.feeCents === 0 && !rendersZeroFee) return closedVerdict(amounts, INSTANT_PAYOUT_CODE.UNAVAILABLE, false);
  return verdict;
}

// ── Stripe's refusals ───────────────────────────────────────────────────────

export const REFUSAL_KIND = Object.freeze({
  PLATFORM_NOT_ACTIVATED: 'platform_limit_not_activated',
  PLATFORM_DAILY_LIMIT: 'platform_daily_limit_reached',
  // One Easer's payout is larger than the platform's whole daily limit: it can never fit.
  PLATFORM_LIMIT_BELOW_AMOUNT: 'platform_limit_below_amount',
  ACCOUNT_NOT_ENABLED: 'account_not_enabled',
  ACCOUNT_PAYOUTS_OFF: 'account_payouts_off',
  ACCOUNT_DAILY_LIMIT: 'account_daily_limit_reached',
  DESTINATION_UNSUPPORTED: 'destination_unsupported',
  CARD_NOT_SUPPORTED: 'card_not_supported',
  // Stripe refused the amount AND a fresh read shows a different amount: the only time an Easer is told it changed.
  AMOUNT_CHANGED: 'amount_changed',
  // Stripe refused the amount and its balance still shows the same amount.
  AMOUNT_TOO_LARGE: 'amount_too_large',
  AMOUNT_TOO_SMALL: 'amount_too_small',
  BALANCE_SHORT: 'balance_short',
  UNKNOWN_REQUEST: 'unknown_request_refusal',
  // Stripe said too many requests at once: it processed nothing.
  RATE_LIMITED: 'rate_limited',
  // Stripe did not answer (after the SDK's own retries). Never left as is:
  // the endpoint looks for the payout, which makes it one of the two below.
  UNKNOWN: 'unknown',
  NOT_SENT: 'not_sent',
  UNCONFIRMED: 'unconfirmed',
});

// The words in the one refusal ever seen: "daily volume limit of $0.00 usd for
// Instant Payouts across your connected accounts". Stripe does not publish
// which code carries it and our old handler never logged the code, so a
// refusal that names the platform-wide limit is read as one whatever its code.
const PLATFORM_WIDE = /across (?:all )?(?:of )?your connected accounts/i;
// The limit Stripe states: "$0", "$0.00", "$500.00", "$1,000.00 usd".
const STATED_LIMIT = /limit of \$?(\d[\d,]*(?:\.\d+)?)/i;

/** Pure: the daily limit Stripe names in its message, in cents, or null when it names none. */
export function statedLimitCents(message) {
  const match = STATED_LIMIT.exec(String(message || ''));
  if (!match) return null;
  const dollars = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(dollars) ? Math.round(dollars * 100) : null;
}

const KIND_RULES = Object.freeze({
  // scope: who stops being offered; until: when the offer may return on its
  // own (null = only the owner's Turn back on, or a payout that succeeds).
  // audit: 'failed' puts the refusal in Live Ops' recorded failures, for what
  // the owner should see that no alert below already says.
  // amountBound: the pause holds only for amounts Stripe would refuse the same
  // way ('at_or_above' / 'at_or_below' the refused amount, 'above_limit' the
  // limit Stripe stated), so a different balance is offered again on its own.
  [REFUSAL_KIND.PLATFORM_NOT_ACTIVATED]: { scope: 'platform', until: null, ownerAlert: true, audit: 'refused', code: INSTANT_PAYOUT_CODE.UNAVAILABLE },
  [REFUSAL_KIND.PLATFORM_DAILY_LIMIT]: { scope: 'platform', until: 'midnight', ownerAlert: true, audit: 'refused', code: INSTANT_PAYOUT_CODE.UNAVAILABLE },
  [REFUSAL_KIND.PLATFORM_LIMIT_BELOW_AMOUNT]: { scope: 'easer', until: null, ownerAlert: true, audit: 'refused', code: INSTANT_PAYOUT_CODE.UNAVAILABLE, amountBound: 'above_limit' },
  [REFUSAL_KIND.ACCOUNT_NOT_ENABLED]: { scope: 'easer', until: null, ownerAlert: true, audit: 'refused', code: INSTANT_PAYOUT_CODE.UNAVAILABLE },
  // Our record said payouts were on and Stripe says they are off: standard payouts stop too, so the owner sees it.
  [REFUSAL_KIND.ACCOUNT_PAYOUTS_OFF]: { scope: 'easer', until: 'midnight', ownerAlert: false, audit: 'failed', code: INSTANT_PAYOUT_CODE.ACCOUNT_PAYOUTS_OFF },
  [REFUSAL_KIND.ACCOUNT_DAILY_LIMIT]: { scope: 'easer', until: 'midnight', ownerAlert: false, audit: 'refused', code: INSTANT_PAYOUT_CODE.NOT_TODAY },
  [REFUSAL_KIND.DESTINATION_UNSUPPORTED]: { scope: 'easer', until: 'midnight', ownerAlert: false, audit: 'refused', code: INSTANT_PAYOUT_CODE.UNAVAILABLE, destinationSpecific: true },
  [REFUSAL_KIND.CARD_NOT_SUPPORTED]: { scope: 'easer', until: 'midnight', ownerAlert: false, audit: 'refused', code: INSTANT_PAYOUT_CODE.CARD_NOT_SUPPORTED, destinationSpecific: true },
  [REFUSAL_KIND.AMOUNT_CHANGED]: { scope: null, until: null, ownerAlert: false, audit: 'refused', code: INSTANT_PAYOUT_CODE.QUOTE_STALE },
  // A cap Stripe set below our $9,999 ceiling: only Stripe can raise it, so the owner is told.
  [REFUSAL_KIND.AMOUNT_TOO_LARGE]: { scope: 'easer', until: null, ownerAlert: true, audit: 'refused', code: INSTANT_PAYOUT_CODE.UNAVAILABLE, amountBound: 'at_or_above' },
  [REFUSAL_KIND.AMOUNT_TOO_SMALL]: { scope: 'easer', until: 'midnight', ownerAlert: false, audit: 'failed', code: INSTANT_PAYOUT_CODE.UNAVAILABLE, amountBound: 'at_or_below' },
  [REFUSAL_KIND.BALANCE_SHORT]: { scope: 'easer', until: 'midnight', ownerAlert: false, audit: 'failed', code: INSTANT_PAYOUT_CODE.UNAVAILABLE, amountBound: 'at_or_above' },
  // A request Stripe would refuse again, for a reason not listed: that Easer waits a day; the owner sees it in Live Ops.
  [REFUSAL_KIND.UNKNOWN_REQUEST]: { scope: 'easer', until: 'midnight', ownerAlert: false, audit: 'failed', code: INSTANT_PAYOUT_CODE.UNAVAILABLE, unrecognised: true },
  // Nothing was processed or nothing could be confirmed: nothing is remembered; the next tap may work.
  [REFUSAL_KIND.RATE_LIMITED]: { scope: null, until: null, ownerAlert: false, audit: 'failed', code: INSTANT_PAYOUT_CODE.NOT_SENT },
  [REFUSAL_KIND.NOT_SENT]: { scope: null, until: null, ownerAlert: false, audit: 'failed', code: INSTANT_PAYOUT_CODE.NOT_SENT },
  [REFUSAL_KIND.UNCONFIRMED]: { scope: null, until: null, ownerAlert: false, audit: 'failed', code: INSTANT_PAYOUT_CODE.UNCONFIRMED },
  [REFUSAL_KIND.UNKNOWN]: { scope: null, until: null, ownerAlert: false, audit: 'failed', code: INSTANT_PAYOUT_CODE.UNCONFIRMED, checkSent: true },
});

/** Pure: the same refusal read as another kind (after the endpoint checked Stripe again). */
function asKind(refusal, kind) {
  const rule = KIND_RULES[kind];
  return {
    ...refusal,
    kind,
    scope: rule.scope,
    until: rule.until,
    ownerAlert: rule.ownerAlert,
    auditStatus: rule.audit,
    destinationSpecific: rule.destinationSpecific === true,
    amountBound: rule.amountBound || null,
    unrecognised: rule.unrecognised === true,
    checkSent: rule.checkSent === true,
    code: rule.code,
    easerMessage: EASER_INSTANT_WORDS[rule.code],
  };
}

/**
 * Pure: a payouts.create error, read by Stripe's error code (docs.stripe.com/
 * error-codes; only codes on that page are named here) into what happens next.
 * amountCents is the amount that was asked for: a limit Stripe states that is
 * below it can never be met, so only that Easer stops being offered.
 * The Easer's words come from the result's `code`; Stripe's message is kept
 * for the logs and the audit only.
 *   checkBalance  Stripe refused the amount: the endpoint reads the balance
 *                 again and says "changed" only if it did (settleInstantPayoutError)
 *   checkSent     Stripe did not answer: the endpoint looks for the payout
 */
export function classifyInstantPayoutRefusal(err, { amountCents = null } = {}) {
  const stripeCode = String(err?.code || err?.raw?.code || '').trim();
  const stripeType = String(err?.rawType || err?.raw?.type || err?.type || '').trim();
  const stripeMessage = String(err?.message || err?.raw?.message || '').trim();
  const limitCents = statedLimitCents(stripeMessage);
  let kind;
  if (stripeCode === 'instant_payouts_limit_exceeded' || PLATFORM_WIDE.test(stripeMessage)) {
    if (limitCents === 0) kind = REFUSAL_KIND.PLATFORM_NOT_ACTIVATED;
    else if (limitCents != null && amountCents != null && cents(amountCents) > limitCents) kind = REFUSAL_KIND.PLATFORM_LIMIT_BELOW_AMOUNT;
    else kind = REFUSAL_KIND.PLATFORM_DAILY_LIMIT;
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
  } else if (stripeCode === 'amount_too_large') {
    kind = REFUSAL_KIND.AMOUNT_TOO_LARGE;
  } else if (stripeCode === 'amount_too_small') {
    kind = REFUSAL_KIND.AMOUNT_TOO_SMALL;
  } else if (stripeCode === 'balance_insufficient') {
    kind = REFUSAL_KIND.BALANCE_SHORT;
  } else if (stripeType === 'StripeRateLimitError' || stripeCode === 'rate_limit' || stripeCode === 'lock_timeout' || Number(err?.statusCode) === 429) {
    kind = REFUSAL_KIND.RATE_LIMITED;
  } else if (/invalid_request_error|StripeInvalidRequestError|card_error|StripeCardError/.test(stripeType)) {
    kind = REFUSAL_KIND.UNKNOWN_REQUEST;
  } else {
    kind = REFUSAL_KIND.UNKNOWN;
  }
  return {
    ...asKind({}, kind),
    checkBalance: [REFUSAL_KIND.AMOUNT_TOO_LARGE, REFUSAL_KIND.AMOUNT_TOO_SMALL, REFUSAL_KIND.BALANCE_SHORT].includes(kind),
    limitCents: kind === REFUSAL_KIND.PLATFORM_LIMIT_BELOW_AMOUNT || kind === REFUSAL_KIND.PLATFORM_DAILY_LIMIT ? limitCents : null,
    stripeCode: stripeCode || null,
    stripeType: stripeType || null,
    stripeMessage: stripeMessage || null,
    stripeRequestId: err?.requestId || err?.raw?.requestId || null,
  };
}

/**
 * After a payouts.create error, check Stripe again before anyone is told
 * anything (Article 16: never a cause the code did not check).
 *   - Stripe refused the amount: read the balance again. Only a different
 *     amount, fee or destination is "your available amount changed".
 *   - Stripe did not answer: look for the payout. Found, it was sent (the
 *     caller finishes it as a success); not found, it was not sent; the
 *     lookup failing too, it is unconfirmed.
 * sent: { amountCents, feeCents, destination } as requested.
 * recheck: async () => readInstantBalance(...) now.
 * findSent: async () => ({ checked, payout }) (findInstantPayout).
 * Returns { refusal, payout }: payout set only when Stripe did make it.
 */
export async function settleInstantPayoutError(err, { sent = {}, recheck = null, findSent = null } = {}) {
  let refusal = classifyInstantPayoutRefusal(err, { amountCents: sent.amountCents });
  if (refusal.checkBalance && recheck) {
    try {
      const reading = await recheck();
      const price = priceInstantPayout(reading);
      const changed = price.payoutCents !== cents(sent.amountCents)
        || price.feeCents !== cents(sent.feeCents)
        || (reading.destination || null) !== (sent.destination || null);
      if (changed) refusal = asKind(refusal, REFUSAL_KIND.AMOUNT_CHANGED);
    } catch (recheckErr) {
      // Unread, Stripe's refusal of this amount stands; the pause holds only for this amount.
      console.error('[instant-payout] balance re-read after refusal failed:', recheckErr?.message || recheckErr);
    }
  }
  if (refusal.checkSent) {
    let found = { checked: false, payout: null };
    if (findSent) {
      try { found = await findSent(); } catch (findErr) { found = { checked: false, payout: null, error: findErr?.message || String(findErr) }; }
    }
    if (found.payout) return { refusal, payout: found.payout };
    refusal = asKind(refusal, found.checked ? REFUSAL_KIND.NOT_SENT : REFUSAL_KIND.UNCONFIRMED);
  }
  return { refusal, payout: null };
}

/**
 * Whether Stripe made this payout although it did not answer: the account's
 * payouts since the request started, matched on method, amount, destination
 * and the Easer it was made for. Returns { checked, payout, error }.
 */
export async function findInstantPayout(stripe, { accountId, easerId, amountCents, destination = null, since = new Date() }) {
  try {
    const list = await stripe.payouts.list(
      { created: { gte: Math.floor(since.getTime() / 1000) - 120 }, limit: 20 },
      { stripeAccount: accountId },
    );
    const payout = (list?.data || []).find(p => p
      && p.method === 'instant'
      && Number(p.amount) === cents(amountCents)
      && (!destination || (typeof p.destination === 'string' ? p.destination : p.destination?.id) === destination)
      && p.metadata?.easerId === easerId) || null;
    return { checked: true, payout };
  } catch (err) {
    console.error('[instant-payout] payout lookup after no answer failed:', err?.message || err);
    return { checked: false, payout: null, error: err?.message || String(err) };
  }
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
 * only while that destination is the one Stripe would pay; one tied to an
 * amount (minBlockedCents / maxBlockedCents) only while the amount that would
 * be paid (payoutCents) is in that range. Without destination or payoutCents
 * (Live Ops, the owner's status) every pause in force is listed.
 */
export function activePauses(pauseRows = [], resumeRows = [], { now = new Date(), easerId = null, destination = null, payoutCents = null } = {}) {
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
    if (payoutCents != null) {
      const min = p.minBlockedCents == null ? null : Number(p.minBlockedCents);
      const max = p.maxBlockedCents == null ? null : Number(p.maxBlockedCents);
      if ((min != null && payoutCents < min) || (max != null && payoutCents > max)) continue;
    }
    const kind = String(row?.reason_code || p.kind || '');
    const key = `${scope}|${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    active.push({
      scope, kind, until: p.until || null, refusedAt: new Date(refusedAt).toISOString(),
      easerId: p.easerId || null, easerLabel: p.easerLabel || null, amountCents: Number(p.amountCents) || 0,
      limitCents: p.limitCents == null ? null : Number(p.limitCents),
    });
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
 * then any refusal still remembered for the platform or for them, for the
 * destination and amount Stripe's balance (reading) would pay now.
 * Returns { open, code, pauses, error }. A failed read leaves the offer open
 * (Stripe still decides, and its refusal is handled) and is logged.
 */
export async function instantPayoutGate(sb, { easerId, reading = null, now = new Date(), env = process.env } = {}) {
  if (!instantPayoutsSwitchedOn(env)) return { open: false, code: INSTANT_PAYOUT_CODE.UNAVAILABLE, switchedOff: true, pauses: [] };
  let rows;
  try {
    rows = await readPauseRows(sb, ['platform', scopeKey('easer', easerId)]);
  } catch (err) {
    console.error('[instant-payout] pause state unreadable:', err?.message || err);
    return { open: true, code: null, pauses: [], error: err?.message || String(err) };
  }
  const pauses = activePauses(rows.pauses, rows.resumes, {
    now,
    easerId,
    destination: reading?.destination || null,
    payoutCents: reading ? priceInstantPayout(reading).payoutCents : null,
  });
  if (!pauses.length) return { open: true, code: null, pauses };
  return { open: false, code: KIND_RULES[pauses[0].kind]?.code || INSTANT_PAYOUT_CODE.UNAVAILABLE, pauses };
}

/**
 * Whether a message may tell this Easer instant payout is there to use, such as the
 * payout email's "Need it sooner?" line. Stricter than the offer itself: a message
 * cannot take its words back, so an unreadable pause state answers no (the offer,
 * by contrast, stays open and lets Stripe decide). Never throws.
 */
export async function instantPayoutMayBeMentioned(sb, { easerId, now = new Date(), env = process.env } = {}) {
  try {
    const gate = await instantPayoutGate(sb, { easerId, now, env });
    return gate.open === true && !gate.error;
  } catch {
    return false;
  }
}

/** Remember a refusal so nobody is offered what Stripe will refuse. Upserted once per scope, kind and Central day. */
export async function recordInstantPayoutPause(sb, { refusal, easerId, easerLabel = null, destination = null, amountCents = 0, now = new Date() }) {
  if (!refusal?.scope) return { ok: true, recorded: false };
  const scope = scopeKey(refusal.scope, easerId);
  const until = refusal.until === 'midnight' ? nextCentralMidnight(now).toISOString() : null;
  const amount = cents(amountCents);
  const limit = refusal.limitCents == null ? null : cents(refusal.limitCents);
  const minBlockedCents = refusal.amountBound === 'at_or_above' ? amount
    : refusal.amountBound === 'above_limit' && limit != null ? limit + 1
      : null;
  const maxBlockedCents = refusal.amountBound === 'at_or_below' ? amount : null;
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
      amountCents: amount,
      limitCents: limit,
      minBlockedCents,
      maxBlockedCents,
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
 * The owner's sentence for a pause in force: what was refused, for whom, the
 * amount, who is affected until when, and the one thing to do. Plain words;
 * never Stripe's text. supportUrl: false where the support link is a link of
 * its own (the email), so it is given once.
 */
export function ownerInstantPauseWords({ kind, easerLabel, amountCents, limitCents = null } = {}, { supportUrl = true } = {}) {
  const who = easerLabel || 'An Easer';
  const what = `Stripe refused ${who}'s instant payout of ${money(amountCents)}.`;
  const at = supportUrl ? ` (${STRIPE_SUPPORT_URL})` : '';
  const limit = limitCents ? ` of ${money(limitCents)}` : '';
  switch (kind) {
    case REFUSAL_KIND.PLATFORM_NOT_ACTIVATED:
      return `${what} Your platform's daily Instant Payouts limit is $0, so instant payout is off for every Easer. Ask Stripe support to activate a daily Instant Payouts volume limit for your platform${at}, then press Turn back on. Standard payouts are not affected.`;
    case REFUSAL_KIND.PLATFORM_DAILY_LIMIT:
      return `${what} Stripe says your platform's daily Instant Payouts limit${limit} is reached, so instant payout is off for every Easer until midnight Central. To raise the limit, ask Stripe support${at}. Standard payouts are not affected.`;
    case REFUSAL_KIND.PLATFORM_LIMIT_BELOW_AMOUNT:
      return `${what} That is more than your platform's whole daily Instant Payouts limit${limit}, so instant payout is off for ${who} while more than ${money(limitCents)} is ready. To raise the limit, ask Stripe support${at}, then press Turn back on. Standard payouts are not affected.`;
    case REFUSAL_KIND.ACCOUNT_NOT_ENABLED:
      return `${what} Instant Payouts are not turned on for ${who}'s payout account. Ask Stripe support to turn on Instant Payouts for your connected accounts${at}, then press Turn back on. Standard payouts are not affected.`;
    case REFUSAL_KIND.ACCOUNT_PAYOUTS_OFF:
      // Live Ops shows a recorded failure's first 240 characters: the action must fit.
      return `${what} Stripe turned off payouts on ${who}'s account, so standard payouts to ${who} are stopped too. See what it needs under Connect in the Stripe Dashboard.`;
    case REFUSAL_KIND.AMOUNT_TOO_LARGE:
      return `${what} Stripe says that is more than it allows in one instant payout, so instant payout is off for ${who} while ${money(amountCents)} or more is ready. To raise the limit, ask Stripe support${at}, then press Turn back on. Standard payouts are not affected.`;
    case REFUSAL_KIND.AMOUNT_TOO_SMALL:
      return `${what} Stripe says that is less than it allows in one instant payout, so instant payout is off for ${who} until midnight Central or until more is ready.`;
    case REFUSAL_KIND.BALANCE_SHORT:
      return `${what} Stripe said the balance was too low though it still shows that amount ready, so instant payout is off for ${who} until midnight Central.`;
    case REFUSAL_KIND.ACCOUNT_DAILY_LIMIT:
      return `${what} Stripe says ${who}'s payout account reached its daily limit for instant payouts, so instant payout is off for ${who} until midnight Central. Standard payouts are not affected.`;
    case REFUSAL_KIND.DESTINATION_UNSUPPORTED:
      return `${what} Stripe says instant payout is not available for that request, so instant payout to that destination is off for ${who} until midnight Central. Standard payouts are not affected.`;
    case REFUSAL_KIND.CARD_NOT_SUPPORTED:
      return `${what} Stripe cannot send instant payouts to ${who}'s card, so instant payout to that card is off for ${who} until midnight Central. ${who} was asked to add a debit card that is not prepaid.`;
    case REFUSAL_KIND.UNKNOWN_REQUEST:
      return `${what} Stripe gave a reason this platform does not recognise, so instant payout is off for ${who} until midnight Central.`;
    default:
      return what;
  }
}

/**
 * The plain line written to the financial audit (shown in Live Ops when its
 * audit status is 'failed'). It states the pause only when one was saved.
 */
export function ownerRefusalAuditLine(refusal, { easerLabel, amountCents, pause = { recorded: true } } = {}) {
  const who = easerLabel || 'An Easer';
  const amount = money(amountCents);
  switch (refusal.kind) {
    case REFUSAL_KIND.RATE_LIMITED:
      return `Stripe turned away ${who}'s instant payout of ${amount} as too many requests at once, so nothing was sent. ${who} was told it did not go through and can try again.`;
    case REFUSAL_KIND.NOT_SENT:
      return `Stripe did not answer ${who}'s instant payout of ${amount}, and no such payout was found in Stripe afterwards. ${who} was told it did not go through and can try again.`;
    case REFUSAL_KIND.UNCONFIRMED:
    case REFUSAL_KIND.UNKNOWN:
      return `Stripe did not answer ${who}'s instant payout of ${amount}, and whether it was sent could not be checked. ${who} was told it could not be confirmed yet. Check ${who}'s payouts in Stripe.`;
    case REFUSAL_KIND.AMOUNT_CHANGED:
      return `Stripe refused ${who}'s instant payout of ${amount}, and Stripe's balance had changed since ${who} was shown it. ${who} was asked to check the new amount and try again.`;
    default:
      break;
  }
  if (refusal.scope && pause?.recorded !== true) {
    return `Stripe refused ${who}'s instant payout of ${amount}. The refusal could not be saved, so instant payout is still offered and Stripe may refuse it again.`;
  }
  if (refusal.unrecognised) {
    return `Stripe refused ${who}'s instant payout of ${amount} for a reason this platform does not recognise. ${who} was told instant payout is not available right now. Instant payout is off for ${who} until midnight Central.`;
  }
  return ownerInstantPauseWords({ kind: refusal.kind, easerLabel, amountCents, limitCents: refusal.limitCents });
}

export function buildOwnerInstantAlertEmail({ kind, easerLabel, amountCents, limitCents = null }) {
  const sentence = ownerInstantPauseWords({ kind, easerLabel, amountCents, limitCents }, { supportUrl: false });
  const who = easerLabel || 'An Easer';
  const subject = {
    [REFUSAL_KIND.PLATFORM_DAILY_LIMIT]: 'Instant payout is off until midnight',
    [REFUSAL_KIND.PLATFORM_LIMIT_BELOW_AMOUNT]: `Instant payout is off for ${who}: over your Stripe limit`,
    [REFUSAL_KIND.AMOUNT_TOO_LARGE]: `Instant payout is off for ${who}: over your Stripe limit`,
    [REFUSAL_KIND.ACCOUNT_NOT_ENABLED]: `Instant payout is off for ${who}: Stripe needs to turn it on`,
  }[kind] || 'Instant payout is off: Stripe needs to turn it on';
  // Only an Easer whose money the offer would otherwise show is told (instantQuoteVerdict).
  const seen = KIND_RULES[kind]?.scope === 'platform'
    ? 'Easers with earnings ready for instant payout are told it is not available right now.'
    : `${who} is told instant payout is not available right now.`;
  const html = `<div style="font-family:sans-serif;max-width:640px;margin:0 auto;padding:2rem">
    <h2 style="color:#0099CC;margin:0 0 0.5rem">${esc(subject)}</h2>
    <p style="color:#3f3f46;line-height:1.6">${esc(sentence)}</p>
    <p style="color:#3f3f46;line-height:1.6">${esc(seen)}</p>
    <p><a href="${STRIPE_SUPPORT_URL}" style="color:#0099CC">Contact Stripe support</a> &middot; <a href="https://www.assembleatease.com/owner/" style="color:#0099CC">Open Live Ops</a></p>
  </div>`;
  return { subject, html };
}

/**
 * Email the owner at most once per problem per Central day: the durable
 * notification_log key names the kind and who it stops, so one alert never
 * hides a different one sent the same day.
 */
export async function sendOwnerInstantAlert({ kind, scope = 'platform', easerLabel, amountCents, limitCents = null, now = new Date() }, { send = null } = {}) {
  const { subject, html } = buildOwnerInstantAlertEmail({ kind, easerLabel, amountCents, limitCents });
  const message = {
    to: ownerEmail(),
    subject,
    html,
    meta: {
      notificationType: 'instant_payout_paused_owner',
      recipientType: 'owner',
      notificationKey: `instant-payout-paused:${kind}:${scope}:${chicagoTodayIso(now)}`,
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
 * owner's alert. Takes the refusal settleInstantPayoutError settled (or the
 * raw error, read as is). Returns the Easer's answer: { status, body }.
 * Nothing here can change that answer: every write fails soft.
 */
export async function handleInstantPayoutRefusal(sb, { refusal: settled = null, err = null, easerId, easerName, accountId, destination, amountCents, now = new Date() }, deps = {}) {
  const refusal = settled || classifyInstantPayoutRefusal(err, { amountCents });
  const easerLabel = easerAlertName(easerName);
  console.error('[instant-payout] Stripe refused the payout', JSON.stringify({
    kind: refusal.kind, stripeCode: refusal.stripeCode, stripeType: refusal.stripeType,
    stripeMessage: refusal.stripeMessage, stripeRequestId: refusal.stripeRequestId, easerId, accountId,
  }));
  const pause = await recordInstantPayoutPause(sb, { refusal, easerId, easerLabel, destination, amountCents, now });
  const auditLine = ownerRefusalAuditLine(refusal, { easerLabel, amountCents, pause });
  // A pause that could not be saved is neither an alert nor in force: the
  // owner sees the refusal in Live Ops' recorded failures instead, and is not
  // emailed that instant payout is off when it is not.
  const unsaved = Boolean(refusal.scope) && pause.recorded !== true;
  await Promise.allSettled([
    writeFinancialAudit(sb, {
      eventType: 'easer_instant_payout_refused',
      // 'failed' puts it in Live Ops' recorded failures; a refusal that is
      // already its own Live Ops alert (or the Easer's to fix) is 'refused'.
      status: unsaved ? 'failed' : refusal.auditStatus,
      metadata: {
        easerId, accountId, destination: destination || null, amountCents: cents(amountCents),
        kind: refusal.kind, stripeCode: refusal.stripeCode, stripeType: refusal.stripeType,
        stripeMessage: refusal.stripeMessage, stripeRequestId: refusal.stripeRequestId,
        limitCents: refusal.limitCents ?? null,
        pausedUntil: pause.until ?? null, pauseRecorded: pause.recorded === true,
      },
      error: auditLine,
    }),
    refusal.ownerAlert && !unsaved
      ? sendOwnerInstantAlert({
        kind: refusal.kind, scope: scopeKey(refusal.scope, easerId), easerLabel, amountCents, limitCents: refusal.limitCents ?? null, now,
      }, deps)
      : Promise.resolve(null),
  ]);
  // Stripe took nothing (no answer, or too many requests): 502, as for any
  // answer Stripe did not give. A refused request: 402. A changed amount: 409.
  const status = refusal.code === INSTANT_PAYOUT_CODE.QUOTE_STALE ? 409
    : [INSTANT_PAYOUT_CODE.NOT_SENT, INSTANT_PAYOUT_CODE.UNCONFIRMED].includes(refusal.code) ? 502
      : 402;
  return {
    refusal,
    status,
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
        // Ends on its own at midnight: low. Everything else waits on the owner: medium.
        severity: p.until ? 'low' : 'medium',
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
