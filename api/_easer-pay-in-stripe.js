// Easer pay that must stay in Stripe.
//
// This module is the one owner (Article 1) of three money rules:
//   1. Which Easer payouts are owed and must not leave Stripe for the bank
//      (loadEaserPayInStripe), and the platform minimum balance that keeps them
//      in Stripe (computeHeldPayFloor, applyHeldPayFloor).
//   2. When a held payout is short because its charge was already paid out to
//      the bank, the automatic top-up that brings the shortfall back
//      (planAndCreateTopups, syncTopups, approveTopup), and when one that did
//      not move money is asked again (topupRetryState, retryTopup). Before any
//      new top-up key is used, Stripe's own list of recent top-ups is read
//      (listRecentStripeTopups): one made for a booking whose answer we never
//      recorded is adopted onto its row instead of asked for again, and one the
//      owner made in the Dashboard counts as money on its way. Every new
//      top-up names the platform's bank, which Stripe may pull from only with
//      the owner's OK (Allow bank pulls: api/_topup-bank-mandate.js); without
//      it nothing is asked, and a refusal only the owner can fix is not asked
//      again by itself (topupRetryState 'bank').
//   3. Whether a Connect payment may be released at all
//      (connectPaymentReleasable), read by api/cron/release-payouts.js.
//
// Why. AAE-JMVJPSQXFJ (2026-12): an owner pause held an Easer's $352.37 past
// the charge's settlement. Stripe's daily automatic payout then sent the
// settled money to the bank, and the resumed transfer was refused with
// balance_insufficient. A source_transaction transfer only works while its
// charge is still pending, or while the platform's available balance covers it.
//
// Spec: the "BUILD SPEC: Held-Pay Floor". Migration 141 adds the columns and
// tables. Every caller here is dependency-injected (sb, stripe, now) so the
// tests drive it with fakes, and every env flag is read at call time.
//
// Flags (all default safe):
//   HELD_PAY_FLOOR_ENABLED            false: compute and record only
//   HELD_PAY_FLOOR_BASE_CENTS         50000 (owner, 2026-12-22: keep $500 in Stripe)
//   HELD_PAY_FLOOR_LOOKAHEAD_HOURS    26
//   HELD_PAY_FLOOR_MAX_CENTS          500000
//   EASER_PAY_AUTO_TOPUP_ENABLED      false
//   EASER_PAY_AUTO_TOPUP_MAX_CENTS    100000 per top-up
//   EASER_PAY_AUTO_TOPUP_WEEKLY_MAX_CENTS 200000 rolling 7 days
//   EASER_PAY_AUTO_TOPUP_AFTER_HOURS  0
//   EASER_PAY_TOPUP_RETRY_HOURS       24 (minimum 1) before a refused top-up is asked again
import { easerPayoutDueCents } from './_source-of-truth.js';
import { isPayoutPaused } from './_payout-pause.js';
import Stripe from 'stripe';
import { isStripeConnectEnabled, normalizeStripeConnectAccountId } from './_stripe-connect.js';
import { writeFinancialAudit } from './_financial-audit.js';
import { evidenceHoldActive } from './booking/_completion-evidence.js';
import { loadPayoutRouteHolds } from './booking/_payout-route-hold.js';
import { loadCrew } from './booking/_crew.js';
import { crewPayoutRouteReady, crewProPayouts, loadCrewLedger, perProRouteApplies, CREW_TRANSFER_STATUS, LEAD_ROW_REVIEW_TEXT } from './booking/_crew-payout-route.js';
import {
  isSchemaMissingError, classifyTopupRefusal, isBankPullReason, topupIdempotencyKey, topupKeyPaymentMethod,
  TOPUP_PAYMENT_METHOD_API_VERSION, readTopupFundingSource, recordTopupSourceRefusal, sourceUsable,
  requestTopupMandate, verifyTopupMandateDeposits,
} from './_topup-bank-mandate.js';

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const OWNER_TIME_ZONE = 'America/Chicago';

export const FLOOR_STATUSES = Object.freeze(['baseline', 'applied', 'unchanged', 'computed_only', 'capped', 'refused', 'restored', 'skipped_read_error']);
export const FUNDING_STATUSES = Object.freeze(['requested', 'needs_owner_ok', 'pending', 'succeeded', 'used', 'failed', 'canceled', 'reversed', 'refused', 'not_needed']);
// A bank transfer still being asked for: Stripe has not answered it
// (requested), Stripe is moving its money (pending), or it waits for the
// owner's OK (needs_owner_ok). While a booking has one, nothing new is asked
// for it (topupRetryState); migration 142 allows one per booking. One that
// arrived (succeeded) no longer blocks: its money is in Stripe, and a payout
// still short is asked for the rest under the next seq.
export const IN_FLIGHT_FUNDING_STATUSES = Object.freeze(['requested', 'needs_owner_ok', 'pending']);
// Not yet resolved: in flight, or arrived and not yet used by a transfer. The
// Finance card's "Open bank transfers" list.
export const OPEN_FUNDING_STATUSES = Object.freeze([...IN_FLIGHT_FUNDING_STATUSES, 'succeeded']);
// A top-up Stripe has already moved, or is moving, counts toward the weekly cap
// from when its key first went to Stripe (firstSentAt). So does one closed as
// not needed after Stripe moved its money (it holds a top-up id): capCounts.
const CAP_COUNTED_FUNDING_STATUSES = Object.freeze(['requested', 'pending', 'succeeded', 'used']);
// Stripe refused the request and moved nothing: asked again automatically,
// EASER_PAY_TOPUP_RETRY_HOURS after the refusal (topupRetryState).
const AUTO_RETRY_FUNDING_STATUSES = Object.freeze(['refused']);
// The top-up reached the bank and no money arrived: asked again only when the
// owner presses Try again now (retryTopup).
const NO_AUTO_RETRY_FUNDING_STATUSES = Object.freeze(['failed', 'canceled', 'reversed']);
// A latest top-up in one of these can be tried again by the owner.
export const RETRIABLE_FUNDING_STATUSES = Object.freeze([...AUTO_RETRY_FUNDING_STATUSES, ...NO_AUTO_RETRY_FUNDING_STATUSES]);
// Try again now asks Stripe after a latest top-up that moved no money, or
// after one that arrived while the payout is still short (the rest).
const ASK_AGAIN_AFTER_STATUSES = Object.freeze([...RETRIABLE_FUNDING_STATUSES, 'succeeded']);

export const TOPUP_STATEMENT_DESCRIPTOR = 'AAE EASER PAY';

// Every bank-transfer read whose rows reach topupRetryState, the owner's words
// or adoption. The columns those read (scripts/test-easer-pay-select-parity.mjs
// holds every reader to this list; the fake database returns whole rows, so
// only a source check catches a narrow select).
export const FUNDING_HISTORY_SELECT = [
  'id', 'booking_id', 'seq', 'status', 'amount_cents', 'stripe_topup_id', 'idempotency_key',
  'expected_available_at', 'failure_code', 'failure_message', 'approved_at',
  'created_at', 'updated_at', 'resolved_at',
].join(', ');

// How far back, and how many, of the platform's own top-ups are read from
// Stripe before a new one is asked for. Newest first.
const STRIPE_TOPUP_LOOKBACK_DAYS = 30;
const STRIPE_TOPUP_READ_MAX = 300;
// A Stripe top-up in one of these has moved, or is moving, money.
const STRIPE_TOPUP_MONEY_STATUSES = Object.freeze(['pending', 'succeeded']);
// The smallest bank transfer the planner asks for. A payout short by less is
// not asked for (Stripe's own top-up minimum is not documented; tracked in
// the backlog as TOPUP-SUB-DOLLAR-REMAINDER), and the owner's words name the
// few cents instead of calling the payout covered (coveredSentence).
const SMALLEST_TOPUP_CENTS = 100;

const TOPUPS_OFF_REFUSAL = 'Nothing was moved. Automatic bank transfers are off (EASER_PAY_AUTO_TOPUP_ENABLED).';
const STRIPE_UNREADABLE_REFUSAL = 'Nothing was moved. Stripe could not be checked for an earlier bank transfer for this booking. Try again in a minute.';
const BALANCE_UNREADABLE_REFUSAL = 'Nothing was moved. Stripe\'s balance could not be read. Try again in a minute.';
// Said instead of a time or a button when Stripe's top-up list could not be
// read for an owner screen about to promise a bank transfer.
const STRIPE_UNCHECKED_SENTENCE = 'Stripe could not be checked just now.';
// Said instead when Stripe answered but working out the rest failed on our
// side (a database read, or a code error, which is logged): no cause is named.
const NEXT_STEP_UNCHECKED_SENTENCE = 'What happens next could not be worked out just now.';
// The completion-photo hold when the photos could not be read: it holds.
const EVIDENCE_UNREADABLE_LABEL = 'Completion photos could not be checked';
// Stripe keeps an idempotency key for 24 hours; a request it never answered is
// sent again under its own key only inside this window.
const SAME_KEY_WINDOW_MS = 23 * 3600000;
// Said instead of a time or a button while the floor is not active: no top-up
// is made then (heldPayFloorActive), and the floor alert says why.
const FLOOR_WAIT_SENTENCE = 'The bank transfer waits until Stripe keeps Easer pay back from your bank deposits.';

// What release-payouts records on a booking whose Easer cannot receive a
// transfer yet. Read back by owedReason and fundingStatusForOwner.
export const CONNECT_NOT_READY_TEXT = 'Easer Stripe account not ready';

export const OWED_REASONS = Object.freeze([
  'paused', 'waiting_funds', 'review', 'dispute', 'damage', 'evidence',
  'reconciliation', 'transfer_in_flight', 'operation_in_progress',
  'connect_not_ready', 'in_hold_window', 'route_hold',
]);

const DISPUTE_CLOSED_FOR_PAYOUT = ['won', 'warning_closed', 'prevented'];

export const EASER_PAY_IN_STRIPE_SELECT = [
  'id', 'ref', 'status', 'assembler_id', 'assembler_name', 'assembler_due',
  'cancellation_easer_due_cents', 'cancellation_easer_payout_status',
  'easer_bonus_cents', 'easer_bonus_added_at', 'easer_reimbursement_cents', 'completed_at', 'cancelled_at', 'job_started_at',
  'payment_status', 'payout_status', 'payout_mode_snapshot', 'payout_review_status',
  'stripe_dispute_id', 'stripe_dispute_status', 'damage_review_status',
  'evidence_requested_at', 'financial_operation_key', 'financial_operation_type',
  'financial_operation_started_at', 'financial_reconciliation_required_at',
  'payout_paused_at', 'stripe_payment_intent_id', 'stripe_transfer_id',
  'stripe_source_charge_id', 'stripe_funds_available_at',
  'connect_transfer_waiting_since', 'connect_transfer_last_error',
  // The payout-route hold (api/booking/_payout-route-hold.js) compares the pay
  // with the booking's own card charge.
  'amount_charged', 'stripe_balance_payment_intent_id', 'stripe_balance_amount_captured',
].join(', ');

// ── Env (read at call time) ────────────────────────────────────────────────
function envInt(name, fallback, { min = 0 } = {}) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return fallback;
  const n = Math.round(Number(raw));
  return Number.isFinite(n) ? Math.max(min, n) : fallback;
}
export function heldPayFloorEnabled() {
  return String(process.env.HELD_PAY_FLOOR_ENABLED || '').toLowerCase() === 'true';
}
export function autoTopupEnabled() {
  return String(process.env.EASER_PAY_AUTO_TOPUP_ENABLED || '').toLowerCase() === 'true';
}
export function heldPayFloorConfig() {
  return {
    enabled: heldPayFloorEnabled(),
    baseCents: envInt('HELD_PAY_FLOOR_BASE_CENTS', 50000),
    lookaheadHours: envInt('HELD_PAY_FLOOR_LOOKAHEAD_HOURS', 26),
    maxCents: envInt('HELD_PAY_FLOOR_MAX_CENTS', 500000),
  };
}
export function autoTopupConfig() {
  return {
    enabled: autoTopupEnabled(),
    maxCents: envInt('EASER_PAY_AUTO_TOPUP_MAX_CENTS', 100000),
    weeklyMaxCents: envInt('EASER_PAY_AUTO_TOPUP_WEEKLY_MAX_CENTS', 200000),
    afterHours: envInt('EASER_PAY_AUTO_TOPUP_AFTER_HOURS', 0),
    retryHours: envInt('EASER_PAY_TOPUP_RETRY_HOURS', 24, { min: 1 }),
  };
}

// ── Small helpers ───────────────────────────────────────────────────────────
const toMs = (now) => (now instanceof Date ? now.getTime() : Number.isFinite(Number(now)) && now != null ? Number(now) : Date.now());
const isoAt = (ms) => new Date(ms).toISOString();
export const money = (cents) => `$${(Math.max(0, Math.round(Number(cents) || 0)) / 100).toFixed(2)}`;
/** A balance, which can be below zero (after a refund). Amounts owed use money(). */
export const signedMoney = (cents) => (Number(cents) < 0 ? `-${money(-Number(cents))}` : money(cents));

/** YYYYMMDDHH in UTC: the hour bucket of a floor write. */
export function utcHourKey(now) {
  return new Date(toMs(now)).toISOString().slice(0, 13).replace(/[-T]/g, '');
}

/** YYYY-MM-DD in the owner's time zone: the day bucket of a deferred audit. */
export function ownerDayKey(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: OWNER_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(toMs(now)));
  const get = (t) => parts.find(p => p.type === t)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function ownerDateTime(value) {
  const ms = new Date(value || '').getTime();
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: OWNER_TIME_ZONE, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  }).format(new Date(ms));
}

function ownerDate(value) {
  const ms = new Date(value || '').getTime();
  if (!Number.isFinite(ms)) return null;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: OWNER_TIME_ZONE, month: 'short', day: 'numeric',
  }).format(new Date(ms));
}

// isSchemaMissingError: written once, in api/_topup-bank-mandate.js (the
// lower module, which this one imports), and exported from here as before.
export { isSchemaMissingError };

function isUniqueViolation(error) {
  return String(error?.code || '') === '23505' || /duplicate key|unique constraint/i.test(String(error?.message || ''));
}

function stripeErrorCode(err) {
  return err?.code || err?.raw?.code || err?.type || null;
}

/** A 4xx refusal Stripe will give again for the same request. */
export function isDefinitiveStripeRefusal(err) {
  if (!err) return false;
  const status = Number(err.statusCode || err.raw?.statusCode || 0);
  if (err.type === 'StripeInvalidRequestError') return true;
  return status >= 400 && status < 500 && ![409, 429].includes(status);
}

// ── 1. Payment rules ────────────────────────────────────────────────────────

/**
 * Whether a Connect payout may be released, as far as the customer's payment
 * goes. Moved verbatim from api/cron/release-payouts.js so the rule is written
 * once (Article 3).
 */
export function connectPaymentReleasable(b) {
  const cancellation = b?.status === 'cancelled';
  return cancellation
    ? b.payment_status === 'cancellation_fee_captured'
    : (
      (b?.payment_status === 'captured' && b.payout_review_status !== 'review_required')
      || (
        ['partially_refunded', 'refunded'].includes(b?.payment_status)
        && b.payout_review_status === 'approved_full'
      )
    );
}

/** The customer's money is in hand, whatever holds apply to the payout. */
export function connectPaymentReceived(b) {
  if (!b) return false;
  if (b.status === 'cancelled') return b.payment_status === 'cancellation_fee_captured';
  if (['captured', 'partially_refunded'].includes(b.payment_status)) return true;
  return b.payment_status === 'refunded' && b.payout_review_status === 'approved_full';
}

/**
 * The last attempt stopped only because Stripe did not have the money: the
 * release cron's own pre-check line, or Stripe's balance_insufficient. Any
 * other refusal is a refusal, whatever an older waiting mark says.
 */
export function waitingForStripeFunds(b) {
  if (!b?.connect_transfer_waiting_since) return false;
  return isFundsReason(b.connect_transfer_last_error);
}

function isFundsReason(reason) {
  const text = String(reason || '');
  return !text || text === 'balance_insufficient' || /^Stripe available /.test(text);
}

/**
 * Whether a financial operation holds this booking: any of its lock columns
 * is set (migration 092). The one predicate (Article 3) read by
 * api/cron/release-payouts.js (classifyConnectPayoutLock) and by the hold
 * rule here. A lock left between runs is release-payouts' own payout_connect
 * lock on a transfer Stripe never answered: the next :00 run adopts that
 * transfer or sends the same key again, so the money a bank transfer would
 * bring is never what pays it. Another operation's lock (a refund, a
 * cancellation) holds the booking too.
 */
export function payoutOperationLocked(b) {
  return Boolean(b?.financial_operation_key || b?.financial_operation_type || b?.financial_operation_started_at);
}

function disputeOpen(b) {
  return Boolean(b?.stripe_dispute_id)
    && !DISPUTE_CLOSED_FOR_PAYOUT.includes(String(b.stripe_dispute_status || '').toLowerCase());
}

// ── 2. Charge settlement ────────────────────────────────────────────────────

/**
 * When the booking's charge settles in the platform balance.
 * Returns { chargeId, availableAt, settled }. settled is null when unknown.
 * Uses the stripe_source_charge_id / stripe_funds_available_at cache and fills
 * it on a fresh lookup (fails open when migration 141 is missing).
 */
export async function resolveChargeSettlement(sb, stripe, b, { now, cache = true } = {}) {
  const nowMs = toMs(now);
  const cachedAt = b?.stripe_funds_available_at ? new Date(b.stripe_funds_available_at).getTime() : NaN;
  if (b?.stripe_source_charge_id && Number.isFinite(cachedAt)) {
    return { chargeId: b.stripe_source_charge_id, availableAt: new Date(cachedAt), settled: cachedAt <= nowMs };
  }
  if (!b?.stripe_payment_intent_id || !stripe) return { chargeId: null, availableAt: null, settled: null };
  try {
    const intent = await stripe.paymentIntents.retrieve(b.stripe_payment_intent_id, {
      expand: ['latest_charge.balance_transaction'],
    });
    const charge = intent?.latest_charge;
    const chargeId = typeof charge === 'string' ? charge : charge?.id || null;
    const bt = typeof charge === 'object' ? charge?.balance_transaction : null;
    const availableAt = bt?.available_on ? new Date(bt.available_on * 1000) : null;
    let settled = null;
    if (bt && typeof bt === 'object') {
      settled = bt.status === 'available' || (availableAt ? availableAt.getTime() <= nowMs : false);
    }
    if (cache && sb && chargeId && availableAt && b.id) {
      try {
        const { error } = await sb.from('bookings').update({
          stripe_source_charge_id: chargeId,
          stripe_funds_available_at: availableAt.toISOString(),
        }).eq('id', b.id);
        if (error && !isSchemaMissingError(error)) {
          console.warn('[easer-pay-in-stripe] settlement cache write failed for', b.ref, error.message || error);
        }
      } catch (cacheErr) {
        console.warn('[easer-pay-in-stripe] settlement cache write failed for', b.ref, cacheErr?.message || cacheErr);
      }
    }
    return { chargeId, availableAt, settled };
  } catch (err) {
    console.error('[easer-pay-in-stripe] charge lookup failed:', b?.ref, err?.message || err);
    return { chargeId: null, availableAt: null, settled: null };
  }
}

/** The platform's own USD balance (no Stripe-Account header). */
export async function readPlatformBalance(stripe) {
  const balance = await stripe.balance.retrieve();
  const sum = (list) => (Array.isArray(list) ? list : [])
    .filter(entry => String(entry?.currency || '').toLowerCase() === 'usd')
    .reduce((total, entry) => total + (Number(entry.amount) || 0), 0);
  return { availableCents: sum(balance?.available), pendingCents: sum(balance?.pending) };
}

// ── 3. Who is owed ──────────────────────────────────────────────────────────

// evidence: evidenceHoldActive's verdict for this booking (the one photo rule,
// api/booking/_completion-evidence.js). Without a verdict a requested photo
// holds: a photo nobody checked never releases money.
function owedReason(b, { connectReady, evidence } = {}) {
  if (isPayoutPaused(b)) return 'paused';
  if (b.financial_reconciliation_required_at) return 'reconciliation';
  if (payoutOperationLocked(b)) return b.financial_operation_type === 'payout_connect' ? 'transfer_in_flight' : 'operation_in_progress';
  if (disputeOpen(b)) return 'dispute';
  if (b.damage_review_status === 'review_required') return 'damage';
  if (b.status !== 'cancelled' && !connectPaymentReleasable(b)) return 'review';
  if (b.status !== 'cancelled' && b.evidence_requested_at && (evidence == null || evidence.held)) return 'evidence';
  if (connectReady === false || b.connect_transfer_last_error === CONNECT_NOT_READY_TEXT) return 'connect_not_ready';
  if (b.connect_transfer_waiting_since) return 'waiting_funds';
  // Inside the hold window, or past it and about to be sent by the hourly run.
  return 'in_hold_window';
}

// Reasons the release would otherwise send through. A route hold replaces
// them; a pause, review or dispute the owner already sees stays first.
const ROUTE_HOLD_REPLACES = Object.freeze(['in_hold_window', 'waiting_funds', 'connect_not_ready']);

/** The owed reason, with the payout-route hold (if any) in the hold's own words. */
function owedReasonWithRoute(reason, holds) {
  const list = Array.isArray(holds) ? holds.filter(h => h?.code) : [];
  if (!list.length || !ROUTE_HOLD_REPLACES.includes(reason)) return { reason, routeHoldReason: null };
  return { reason: 'route_hold', routeHoldReason: list.map(h => h.reason).join('. ') };
}

/**
 * One pro's reason on a job paid one pro at a time. A booking-level hold (a
 * pause, review, dispute, photo) stays first. Before migration 151 the job is
 * held for the owner, in the hold's own words. After it, the pro's own state:
 * their Stripe account, Stripe funds, a refusal, a shortfall the owner pays,
 * or the hourly run sends it. Never "Sends automatically" for a pro the run
 * will not send.
 */
function perProReason(reasonBase, pro, { routeReady, connectReady, holds }) {
  if (!ROUTE_HOLD_REPLACES.includes(reasonBase)) return { reason: reasonBase, routeHoldReason: null };
  if (!routeReady) {
    // The owner pays each pro by hand until 151 (the run note names the code).
    const words = (Array.isArray(holds) ? holds : []).map(h => h?.reason).filter(Boolean).join('. ');
    return { reason: 'route_hold', routeHoldReason: words || null };
  }
  if (pro.reviewHold) return { reason: 'route_hold', routeHoldReason: LEAD_ROW_REVIEW_TEXT };
  const status = pro.row?.transfer_status || null;
  if (status === CREW_TRANSFER_STATUS.HELD || status === CREW_TRANSFER_STATUS.REFUSED) {
    return { reason: 'route_hold', routeHoldReason: pro.row?.transfer_last_error || (status === CREW_TRANSFER_STATUS.REFUSED ? 'Stripe refused the transfer' : 'Held for you to pay') };
  }
  if (connectReady === false || status === CREW_TRANSFER_STATUS.WAITING_CONNECT) return { reason: 'connect_not_ready', routeHoldReason: null };
  if (status === CREW_TRANSFER_STATUS.WAITING_FUNDS) return { reason: 'waiting_funds', routeHoldReason: null };
  return { reason: 'in_hold_window', routeHoldReason: null };
}

async function loadEaserNames(sb, ids) {
  const out = new Map();
  try {
    const { data, error } = await sb.from('profiles').select('id, full_name').in('id', ids);
    if (!error) for (const p of data || []) out.set(p.id, p.full_name || null);
  } catch { /* names are a label; the amounts do not depend on them */ }
  return out;
}

/**
 * The one completion-photo verdict (evidenceHoldActive) for each booking that
 * has a photo request; others need none. Map bookingId -> { held, reason,
 * error }. Never throws: a read error is a verdict that holds.
 */
async function loadEvidenceVerdicts(sb, bookings) {
  const out = new Map();
  for (const b of bookings || []) {
    if (!b?.id || out.has(b.id) || b.status === 'cancelled' || !b.evidence_requested_at) continue;
    out.set(b.id, await evidenceHoldActive(sb, b));
  }
  return out;
}

/** Each Easer's Stripe account can take a transfer, from their profile. Unknown ids are absent. */
export async function loadConnectReadiness(sb, assemblerIds) {
  const out = new Map();
  if (!assemblerIds.length) return out;
  try {
    const { data, error } = await sb.from('profiles')
      .select('id, stripe_connect_account_id, stripe_connect_onboarding_complete, stripe_connect_charges_enabled, stripe_connect_payouts_enabled')
      .in('id', assemblerIds);
    if (error) return out;
    for (const p of data || []) {
      out.set(p.id, Boolean(normalizeStripeConnectAccountId(p.stripe_connect_account_id)
        && p.stripe_connect_onboarding_complete
        && p.stripe_connect_charges_enabled
        && p.stripe_connect_payouts_enabled));
    }
  } catch { /* the label is a hint; membership does not depend on it */ }
  return out;
}

/**
 * Easer payouts that are owed and whose customer money is (or within the
 * lookahead will be) settled in the platform balance, whatever holds apply.
 * Returns { ok, rows, owedCents, error }. On any DB error ok is false, and
 * callers must not lower the floor.
 */
export async function loadEaserPayInStripe(sb, stripe, { now, lookaheadHours, maxResolve = 50 } = {}) {
  const nowMs = toMs(now);
  const lookahead = Number.isFinite(Number(lookaheadHours)) ? Number(lookaheadHours) : heldPayFloorConfig().lookaheadHours;
  let data;
  try {
    const result = await sb.from('bookings')
      .select(EASER_PAY_IN_STRIPE_SELECT)
      .eq('payout_mode_snapshot', 'stripe_connect')
      // 'partial': a crew job with some pros paid (migration 151); the rest
      // are still owed from the Stripe balance.
      .in('payout_status', ['pending', 'partial'])
      .is('stripe_transfer_id', null)
      .in('status', ['completed', 'cancelled'])
      .order('completed_at', { ascending: true, nullsFirst: true })
      .limit(200);
    if (result.error) return { ok: false, rows: [], owedCents: 0, error: result.error.message || String(result.error) };
    data = result.data || [];
  } catch (err) {
    return { ok: false, rows: [], owedCents: 0, error: err?.message || String(err) };
  }

  const candidates = data.filter(b => easerPayoutDueCents(b) > 0
    && connectPaymentReceived(b)
    && !(b.status === 'cancelled' && ['paid', 'transferred'].includes(b.cancellation_easer_payout_status)));

  const readiness = await loadConnectReadiness(sb, [...new Set(candidates.map(b => b.assembler_id).filter(Boolean))]);
  const evidence = await loadEvidenceVerdicts(sb, candidates);
  // The hourly release holds a payout whose route it cannot take (a helper on
  // the job, pay larger than its card charge, or a crew that could not be
  // read), so the owner is told that, never "Sends automatically". It still
  // counts toward the floor: the owner pays it from the Stripe balance.
  let routeHolds = new Map();
  try {
    routeHolds = await loadPayoutRouteHolds(sb, candidates);
  } catch (err) {
    console.warn('[easer-pay-in-stripe] payout-route holds unreadable:', err?.message || err);
  }
  // A job paid one pro at a time owes each pro on their own, so it is one row
  // per pro still owed (api/booking/_crew-payout-route.js), each with that
  // pro's own reason, and every pro's pay counts toward the floor. Before
  // migration 151 each row says the job is held for the owner; after it,
  // what the hourly run will do for that pro.
  const perProIds = candidates.filter(b => perProRouteApplies(routeHolds.get(b.id))).map(b => b.id);
  let perProCrew = new Map();
  let perProLedger = new Map();
  let routeReady = false;
  if (perProIds.length) {
    try {
      perProCrew = await loadCrew(perProIds, { sb, strict: true });
      routeReady = (await crewPayoutRouteReady(sb)) === true;
      // What each recorded pro was paid: the boost part still owed depends on it.
      if (routeReady) perProLedger = await loadCrewLedger(sb, perProIds);
    } catch (err) {
      console.warn('[easer-pay-in-stripe] crew unreadable; showing the job as one held payout:', err?.message || err);
      perProCrew = new Map();
    }
  }
  const proIds = [...new Set([...perProCrew.values()].flat().map(r => r.easer_id).filter(Boolean))];
  const proReadiness = proIds.length ? await loadConnectReadiness(sb, proIds) : new Map();
  const proNames = proIds.length ? await loadEaserNames(sb, proIds) : new Map();

  const rows = [];
  let resolved = 0;
  const horizonMs = nowMs + lookahead * HOUR_MS;
  for (const b of candidates) {
    const cached = b.stripe_source_charge_id && b.stripe_funds_available_at;
    let settlement = { chargeId: null, availableAt: null, settled: null };
    if (cached || resolved < maxResolve) {
      if (!cached) resolved++;
      settlement = await resolveChargeSettlement(sb, stripe, b, { now: nowMs });
    }
    const availableMs = settlement.availableAt ? settlement.availableAt.getTime() : NaN;
    const include = settlement.settled === null
      || settlement.settled === true
      || (Number.isFinite(availableMs) && availableMs <= horizonMs);
    if (!include) continue;
    const reasonBase = owedReason(b, { connectReady: readiness.has(b.assembler_id) ? readiness.get(b.assembler_id) : null, evidence: evidence.get(b.id) });
    if (perProCrew.has(b.id)) {
      for (const pro of crewProPayouts(b, perProCrew.get(b.id) || [], { splitBoost: routeReady, ledger: perProLedger.get(b.id) || [] })) {
        if (pro.paid || pro.row?.stripe_transfer_id || pro.amountCents <= 0) continue;
        rows.push({
          bookingId: b.id,
          ref: b.ref,
          easerId: pro.easerId,
          role: pro.role,
          easerName: proNames.get(pro.easerId) || (pro.easerId === b.assembler_id ? b.assembler_name : null) || null,
          dueCents: pro.amountCents,
          settlesAt: settlement.availableAt ? settlement.availableAt.toISOString() : null,
          ...perProReason(reasonBase, pro, { routeReady, connectReady: proReadiness.has(pro.easerId) ? proReadiness.get(pro.easerId) : null, holds: routeHolds.get(b.id) }),
          evidenceUnchecked: Boolean(evidence.get(b.id)?.error),
          waitingSince: null,
        });
      }
      continue;
    }
    rows.push({
      bookingId: b.id,
      ref: b.ref,
      easerName: b.assembler_name || null,
      dueCents: easerPayoutDueCents(b),
      settlesAt: settlement.availableAt ? settlement.availableAt.toISOString() : null,
      ...owedReasonWithRoute(reasonBase, routeHolds.get(b.id)),
      evidenceUnchecked: Boolean(evidence.get(b.id)?.error),
      waitingSince: b.connect_transfer_waiting_since || null,
    });
  }
  const owedCents = rows.reduce((total, r) => total + r.dueCents, 0);
  return { ok: true, rows, owedCents, error: null };
}

// ── 4. The platform floor ───────────────────────────────────────────────────

/** Pure: the minimum balance to keep in Stripe. */
export function computeHeldPayFloor({ owedCents, baseCents, maxCents }) {
  const owed = Math.max(0, Math.round(Number(owedCents) || 0));
  const base = Math.max(0, Math.round(Number(baseCents) || 0));
  const max = Math.max(0, Math.round(Number(maxCents) || 0));
  const wanted = owed + base;
  return { floorCents: Math.min(wanted, max), capped: wanted > max };
}

// Stripe's answer to the write, then a fresh read. A replayed idempotency key
// returns the FIRST answer, which may no longer be the account's value, so the
// fresh read is what is recorded.
async function confirmFloor(stripe, resp) {
  const answered = readFloorFromSettings(resp);
  const fresh = readFloorFromSettings(await stripe.balanceSettings.retrieve());
  return { answered, fresh };
}

function readFloorFromSettings(settings) {
  const value = settings?.payments?.payouts?.minimum_balance_by_currency?.usd;
  return value == null || value === '' ? null : Number(value);
}

async function latestFloorRow(sb, statuses, { sinceIso } = {}) {
  let q = sb.from('platform_held_pay_floor')
    .select('id, created_at, status, floor_cents, previous_floor_cents, stripe_confirmed_floor_cents')
    .in('status', statuses);
  if (sinceIso) q = q.gte('created_at', sinceIso);
  const { data, error } = await q.order('created_at', { ascending: false }).limit(1);
  if (error) throw Object.assign(new Error(error.message || 'floor history unreadable'), { cause: error });
  return (data || [])[0] || null;
}

async function insertFloorRow(sb, row) {
  const { error } = await sb.from('platform_held_pay_floor').insert(row);
  if (error) throw Object.assign(new Error(error.message || 'floor history write failed'), { cause: error });
}

/**
 * Keep owed Easer pay in Stripe by setting the platform's own minimum balance.
 * Returns { ok, status, floorCents, currentCents, owedCents, rows, error }.
 * The ONLY call site of balanceSettings.update in api/.
 */
export async function applyHeldPayFloor(sb, stripe, { enabled, now, config } = {}) {
  const nowMs = toMs(now);
  const cfg = { ...heldPayFloorConfig(), ...(config || {}) };
  const isEnabled = enabled == null ? cfg.enabled : Boolean(enabled);

  let settings;
  try {
    settings = await stripe.balanceSettings.retrieve();
  } catch (err) {
    return { ok: false, status: 'error', error: `Stripe balance settings unreadable: ${err?.message || err}` };
  }
  const currentRaw = readFloorFromSettings(settings);
  const current = currentRaw ?? 0;
  const interval = settings?.payments?.payouts?.schedule?.interval || null;

  let baseline;
  try {
    baseline = await latestFloorRow(sb, ['baseline']);
    if (!baseline) {
      // The rollback value: what Stripe had before this module ever wrote.
      const row = {
        status: 'baseline',
        floor_cents: currentRaw,
        previous_floor_cents: currentRaw,
        stripe_confirmed_floor_cents: currentRaw,
        base_cents: cfg.baseCents,
        owed_cents: 0,
        owed_booking_ids: [],
        payout_interval: interval,
      };
      await insertFloorRow(sb, row);
      baseline = row;
    }
  } catch (err) {
    // No baseline means no rollback value: never write to Stripe without one.
    const missing = isSchemaMissingError(err.cause);
    return { ok: false, status: 'error', error: missing ? 'Migration 141 is not applied' : err.message, currentCents: currentRaw };
  }
  const baselineCents = baseline.previous_floor_cents ?? null;

  const owed = await loadEaserPayInStripe(sb, stripe, { now: nowMs, lookaheadHours: cfg.lookaheadHours });
  let balance = null;
  try { balance = await readPlatformBalance(stripe); } catch { balance = null; }
  const common = {
    base_cents: cfg.baseCents,
    owed_cents: owed.ok ? owed.owedCents : 0,
    owed_booking_ids: owed.ok ? owed.rows.map(r => r.bookingId) : [],
    available_cents: balance ? balance.availableCents : null,
    pending_cents: balance ? balance.pendingCents : null,
    payout_interval: interval,
    previous_floor_cents: currentRaw,
  };
  const computed = computeHeldPayFloor({ owedCents: common.owed_cents, baseCents: cfg.baseCents, maxCents: cfg.maxCents });
  const result = (status, extra = {}) => ({
    ok: !['refused', 'skipped_read_error', 'capped'].includes(status),
    status,
    floorCents: computed.floorCents,
    currentCents: currentRaw,
    owedCents: common.owed_cents,
    rows: owed.ok ? owed.rows : [],
    availableCents: common.available_cents,
    pendingCents: common.pending_cents,
    enabled: isEnabled,
    ...extra,
  });

  try {
    if (!isEnabled) {
      const lastState = await latestFloorRow(sb, ['applied', 'capped', 'unchanged', 'restored']);
      if (lastState && ['applied', 'capped', 'unchanged'].includes(lastState.status) && currentRaw !== baselineCents) {
        // Rollback: write the saved baseline back, once.
        try {
          const resp = await stripe.balanceSettings.update(
            { payments: { payouts: { minimum_balance_by_currency: { usd: baselineCents == null ? '' : baselineCents } } } },
            { idempotencyKey: `held-pay-floor-restore-${baselineCents ?? 'null'}-from-${currentRaw ?? 'null'}-${utcHourKey(nowMs)}` },
          );
          const { answered, fresh: confirmed } = await confirmFloor(stripe, resp);
          if (answered !== baselineCents || confirmed !== baselineCents) throw new Error(`Stripe shows ${confirmed} after a restore to ${baselineCents}`);
          await insertFloorRow(sb, { ...common, status: 'restored', floor_cents: baselineCents, stripe_confirmed_floor_cents: confirmed });
          return result('restored', { floorCents: baselineCents });
        } catch (err) {
          await insertFloorRow(sb, { ...common, status: 'refused', floor_cents: baselineCents, error: String(err?.message || err).slice(0, 500) });
          return result('refused', { error: err?.message || String(err) });
        }
      }
      const recent = await latestFloorRow(sb, ['computed_only'], { sinceIso: isoAt(nowMs - HOUR_MS + 60000) });
      if (!recent) {
        await insertFloorRow(sb, { ...common, status: 'computed_only', floor_cents: computed.floorCents, error: owed.ok ? null : owed.error });
      }
      return result('computed_only');
    }

    if (!owed.ok) {
      await insertFloorRow(sb, { ...common, status: 'skipped_read_error', floor_cents: currentRaw, error: String(owed.error || 'read failed').slice(0, 500) });
      return result('skipped_read_error', { floorCents: currentRaw, error: owed.error });
    }

    if (computed.floorCents === current) {
      const recent = await latestFloorRow(sb, ['unchanged'], { sinceIso: isoAt(nowMs - DAY_MS) });
      // After a refusal or a skipped run, record that the floor is right again
      // (the owner may have set it by hand), so the alert clears at once.
      const latest = recent ? await latestFloorRow(sb, FLOOR_DECISION_STATUSES) : null;
      if (!recent || ['refused', 'skipped_read_error'].includes(latest?.status)) {
        await insertFloorRow(sb, { ...common, status: 'unchanged', floor_cents: computed.floorCents, stripe_confirmed_floor_cents: currentRaw });
      }
      return result(computed.capped ? 'capped' : 'unchanged');
    }

    const appliedStatus = computed.capped ? 'capped' : 'applied';
    try {
      const resp = await stripe.balanceSettings.update(
        { payments: { payouts: { minimum_balance_by_currency: { usd: computed.floorCents } } } },
        { idempotencyKey: `held-pay-floor-${computed.floorCents}-${utcHourKey(nowMs)}` },
      );
      const { answered, fresh: confirmed } = await confirmFloor(stripe, resp);
      if (answered !== computed.floorCents || confirmed !== computed.floorCents) {
        const shown = answered !== computed.floorCents ? answered : confirmed;
        const error = `Stripe shows ${shown == null ? 'no minimum balance' : shown} after a write of ${computed.floorCents}`;
        await insertFloorRow(sb, { ...common, status: 'refused', floor_cents: computed.floorCents, stripe_confirmed_floor_cents: shown, error });
        return result('refused', { error });
      }
      await insertFloorRow(sb, { ...common, status: appliedStatus, floor_cents: computed.floorCents, stripe_confirmed_floor_cents: confirmed });
      return result(appliedStatus, { currentCents: confirmed });
    } catch (err) {
      const error = String(err?.message || err).slice(0, 500);
      await insertFloorRow(sb, { ...common, status: 'refused', floor_cents: computed.floorCents, error });
      return result('refused', { error });
    }
  } catch (err) {
    return { ok: false, status: 'error', error: err?.message || String(err), currentCents: currentRaw };
  }
}

// A floor decision that means Stripe is keeping owed Easer pay back now.
const FLOOR_ACTIVE_STATUSES = Object.freeze(['applied', 'unchanged', 'capped']);

/**
 * Whether Stripe is keeping owed Easer pay out of bank deposits right now: the
 * floor flag is on and its latest decision was written and confirmed. Money
 * moved from the bank without it can go straight back in the next automatic
 * payout, so no top-up is made without it.
 */
export async function heldPayFloorActive(sb) {
  if (!heldPayFloorEnabled()) return false;
  try {
    const last = await latestFloorRow(sb, FLOOR_DECISION_STATUSES);
    return Boolean(last && FLOOR_ACTIVE_STATUSES.includes(last.status));
  } catch {
    return false;
  }
}

// ── 5. Automatic top-ups ────────────────────────────────────────────────────

async function openFundingByBooking(sb, bookingIds) {
  const out = new Map();
  if (!bookingIds.length) return out;
  const { data, error } = await sb.from('easer_pay_funding')
    .select(FUNDING_HISTORY_SELECT)
    .in('booking_id', bookingIds);
  if (error) throw Object.assign(new Error(error.message || 'funding rows unreadable'), { cause: error });
  for (const row of data || []) {
    const list = out.get(row.booking_id) || [];
    list.push(row);
    out.set(row.booking_id, list);
  }
  return out;
}

// A refusal for reusing a key with other parameters: the first request under
// that key may have made a top-up, and a new key could pull the money twice.
// Never repeated automatically.
function refusalMayHaveMoved(row) {
  return /idempoten/i.test(`${row?.failure_code || ''} ${row?.failure_message || ''}`);
}

/**
 * Whether money may have moved for a row that shows none: Stripe never
 * answered it (marked failed after 23 hours, no top-up id), or it was refused
 * for a reused key. Only a check of Stripe's own list can tell.
 */
export function topupOutcomeUnknown(row) {
  if (!row) return false;
  if (row.status === 'failed' && !row.stripe_topup_id) return true;
  return row.status === 'refused' && refusalMayHaveMoved(row);
}

/**
 * The platform's own top-ups from the last 30 days, newest first, read from
 * Stripe (Rule 5: Stripe is the truth), up to 300. Read once per run, before
 * any new top-up key is used. ok is true only when the list is complete: a
 * read that stops at its bound while Stripe says more follow, or an empty
 * page that says more follow, is not, so every caller fails closed.
 * Returns { ok, topups, error }; never throws.
 */
export async function listRecentStripeTopups(stripe, { now, days = STRIPE_TOPUP_LOOKBACK_DAYS, max = STRIPE_TOPUP_READ_MAX } = {}) {
  const gte = Math.floor((toMs(now) - days * DAY_MS) / 1000);
  const topups = [];
  try {
    let startingAfter = null;
    for (;;) {
      if (topups.length >= max) {
        return { ok: false, topups: [], error: `Stripe has more than ${max} top-ups in the last ${days} days; the list was not read to the end` };
      }
      // The balance transaction says whether a top-up's money is available yet
      // (topupOnItsWay).
      const params = { created: { gte }, limit: Math.min(100, max - topups.length), expand: ['data.balance_transaction'] };
      if (startingAfter) params.starting_after = startingAfter;
      const page = await stripe.topups.list(params);
      const data = Array.isArray(page?.data) ? page.data : [];
      topups.push(...data);
      if (!page?.has_more) return { ok: true, topups, error: null };
      if (!data.length) return { ok: false, topups: [], error: 'Stripe answered an empty page of top-ups and said more follow' };
      startingAfter = data[data.length - 1].id;
    }
  } catch (err) {
    return { ok: false, topups: [], error: err?.message || String(err) };
  }
}

/** Stripe's top-ups that have moved, or are moving, money. */
function liveStripeTopups(stripeTopups) {
  return (stripeTopups || []).filter(t => t?.id && STRIPE_TOPUP_MONEY_STATUSES.includes(t.status));
}

/**
 * Pure: whether a Stripe top-up's money is on its way, that is, not yet in
 * the AVAILABLE balance. Stripe documents the balance transaction as the
 * truth for that ("The transaction's net funds status in the Stripe balance,
 * which are either available or pending", with available_on); it does not
 * document that a top-up's own status 'succeeded' means available, and a
 * succeeded top-up can still be reversed (balance transaction type
 * topup_reversal). So:
 *   pending                              on its way;
 *   succeeded, balance transaction read  on its way until it reads available
 *                                        (or, with no status, until available_on);
 *   succeeded, none read                 on its way until expected_availability_date;
 *   succeeded, neither known             null: not established, and every
 *                                        caller fails closed (no new top-up,
 *                                        no promise), so money already coming
 *                                        is never asked for twice;
 *   failed, canceled, reversed           moved nothing that is still coming.
 * A top-up whose balance transaction names another balance than payments
 * (balance_type, for example the Dashboard's Refunds and disputes balance)
 * never pays a transfer, so it is never on its way here.
 * Money on its way is not in the available balance, and money available is
 * not on its way: each top-up is counted once (topupCoverage).
 */
export function topupOnItsWay(topup, { now } = {}) {
  if (!topup?.id) return false;
  if (String(topup.currency || 'usd').toLowerCase() !== 'usd') return false;
  const bt = topup.balance_transaction;
  if (bt && typeof bt === 'object' && bt.balance_type && bt.balance_type !== 'payments') return false;
  if (topup.status === 'pending') return true;
  if (topup.status !== 'succeeded') return false;
  const nowMs = toMs(now);
  if (bt && typeof bt === 'object') {
    if (bt.status === 'available') return false;
    if (bt.status === 'pending') return true;
    const on = Number(bt.available_on);
    return bt.available_on != null && Number.isFinite(on) ? on * 1000 > nowMs : null;
  }
  const expected = Number(topup.expected_availability_date);
  return topup.expected_availability_date != null && Number.isFinite(expected) ? expected * 1000 > nowMs : null;
}

/**
 * Pure (Article 3): the one coverage formula, read by the planner, Approve,
 * Try again now and every owner sentence about to promise a bank transfer.
 * Stripe's AVAILABLE USD balance plus every top-up Stripe lists whose money is
 * still on its way (ours, recorded or not, and the owner's Dashboard Add
 * funds). Nothing from the funding table is added: a top-up that arrived is
 * already in the available balance. Returns { availableCents, onItsWayCents,
 * unknownIds }: unknownIds are succeeded top-ups Stripe did not say were in
 * the balance or still coming (topupOnItsWay null); with any, the caller
 * treats Stripe as unread (topupCoverageGap).
 */
export function topupCoverage(stripeTopups, { availableCents = 0, now } = {}) {
  let onItsWayCents = 0;
  const unknownIds = [];
  for (const t of stripeTopups || []) {
    const way = topupOnItsWay(t, { now });
    if (way === true) onItsWayCents += Number(t.amount) || 0;
    else if (way == null && t?.id) unknownIds.push(t.id);
  }
  return { availableCents: Number(availableCents) || 0, onItsWayCents, unknownIds };
}

/**
 * Pure: when Stripe says each top-up whose money is on its way (topupOnItsWay)
 * reaches the balance: Map top-up id -> ISO time (its balance transaction's
 * available_on, else its expected_availability_date), or null when Stripe
 * gave neither. The planner and readTopupCoverage read this one rule.
 */
export function topupsOnItsWay(stripeTopups, { now } = {}) {
  return new Map((stripeTopups || []).filter(t => topupOnItsWay(t, { now }) === true).map(t => {
    const bt = t.balance_transaction && typeof t.balance_transaction === 'object' ? t.balance_transaction : null;
    const at = Number(bt?.available_on ?? t.expected_availability_date);
    return [t.id, Number.isFinite(at) && at > 0 ? isoAt(at * 1000) : null];
  }));
}

/** The reason a coverage cannot be trusted, or null (fail closed: no top-up, no promise). */
export function topupCoverageGap(coverage) {
  const ids = coverage?.unknownIds || [];
  return ids.length ? `Stripe did not say whether top-up ${ids[0]} has reached the balance` : null;
}

/** Which of these Stripe top-up ids a bank-transfer row already holds. Throws when unreadable. */
async function readRecordedTopupIds(sb, ids) {
  const recorded = new Set();
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await sb.from('easer_pay_funding')
      .select('stripe_topup_id')
      .in('stripe_topup_id', ids.slice(i, i + 100));
    if (error) throw Object.assign(new Error(error.message || 'funding rows unreadable'), { cause: error });
    for (const r of data || []) recorded.add(r.stripe_topup_id);
  }
  return recorded;
}

const CLOSED_TOPUP_STATUSES = Object.freeze(['failed', 'canceled', 'reversed']);

/**
 * Put a top-up Stripe made for this booking, whose answer we never recorded,
 * on the row it belongs to: the row with its seq, else the booking's latest.
 * The row takes Stripe's own status, date and reason. The write is conditional
 * on that row having no top-up yet, and the top-up id is unique (migration
 * 141), so two runs can never adopt it twice. Returns { adopted, why, row }.
 */
async function adoptStripeTopup(sb, topup, history, { ref, nowMs, eventSource }) {
  const seq = Number(topup?.metadata?.seq);
  const row = (history || []).find(r => Number(r.seq) === seq) || latestFundingRow(history);
  if (!row) return { adopted: false, why: 'no_row', row: null };
  if (row.stripe_topup_id) return { adopted: false, why: 'row_has_topup', row };
  const fields = topupFields(topup);
  const amount = Math.round(Number(topup?.amount));
  const patch = {
    stripe_topup_id: topup.id,
    status: fields.status,
    expected_available_at: fields.expected_available_at,
    failure_code: fields.failure_code,
    failure_message: fields.failure_message,
    resolved_at: CLOSED_TOPUP_STATUSES.includes(fields.status) ? isoAt(nowMs) : null,
    updated_at: isoAt(nowMs),
    ...(Number.isFinite(amount) && amount > 0 ? { amount_cents: amount } : {}),
  };
  const { data, error } = await sb.from('easer_pay_funding').update(patch)
    .eq('id', row.id)
    .is('stripe_topup_id', null)
    .select('id');
  if (error && !isUniqueViolation(error)) throw Object.assign(new Error(error.message || 'top-up adoption failed'), { cause: error });
  // Someone else recorded it first (or the booking already has an open row).
  if (error || !data?.length) return { adopted: false, why: 'raced', row };
  const previousStatus = row.status;
  Object.assign(row, patch);
  await writeFinancialAudit(sb, {
    eventType: 'easer_pay_topup_adopted', eventSource,
    bookingId: row.booking_id,
    idempotencyKey: `${row.idempotency_key || `easer-pay-topup-${row.booking_id}-${row.seq}`}-adopted`,
    status: 'processed',
    metadata: { ref, seq: row.seq, topupId: topup.id, amount: row.amount_cents, stripeStatus: fields.status, previousStatus },
  });
  return { adopted: true, why: 'adopted', row };
}

/**
 * What Stripe's own list says before a new top-up is asked for (Rule 5).
 * rows: the waiting bookings being planned; funding: their history (updated in
 * place when a top-up is adopted). Returns
 *   held: Map bookingId -> { adopted, topup, row } for every planned booking
 *         Stripe already has a top-up for that the table did not hold: no new
 *         top-up is made for it.
 * What that money covers is topupCoverage's alone, read from the same list.
 */
async function reconcileStripeTopups(sb, stripeTopups, { rows, funding, nowMs, eventSource }) {
  const held = new Map();
  const live = liveStripeTopups(stripeTopups);
  if (!live.length) return { held };
  const recorded = await readRecordedTopupIds(sb, live.map(t => t.id));
  const refs = new Map((rows || []).map(b => [b.id, b.ref]));
  for (const topup of live) {
    if (recorded.has(topup.id)) continue;
    const bookingId = String(topup.metadata?.bookingId || '');
    if (!bookingId || !refs.has(bookingId)) continue;
    const outcome = await adoptStripeTopup(sb, topup, funding.get(bookingId) || [], { ref: refs.get(bookingId), nowMs, eventSource });
    if (outcome.adopted) recorded.add(topup.id);
    if (!held.has(bookingId) || outcome.adopted) held.set(bookingId, { ...outcome, topup });
  }
  return { held };
}

const CAP_WINDOW_MS = 7 * DAY_MS;

/**
 * When a bank transfer's key first went to Stripe: the owner's approval of a
 * row that waited for it, else the row itself. The one clock for the 7-day cap
 * and for Stripe's same-key window (unansweredRequestPlan). A row that waited
 * a week for the owner's OK counts from the OK, not from when it was written.
 */
function firstSentAt(row) {
  return row?.approved_at || row?.created_at || null;
}

/**
 * Pure: whether a bank-transfer row counts toward the rolling 7-day cap: its
 * money moved or may be moving (CAP_COUNTED_FUNDING_STATUSES, or not_needed
 * with a top-up id), and its key first went to Stripe inside the window. An
 * undated row counts (fail closed).
 */
function capCounts(row, sinceMs) {
  const moved = CAP_COUNTED_FUNDING_STATUSES.includes(row?.status) || (row?.status === 'not_needed' && Boolean(row.stripe_topup_id));
  if (!moved) return false;
  const at = Date.parse(firstSentAt(row) || '');
  return !Number.isFinite(at) || at >= sinceMs;
}

/**
 * The rolling 7-day total counted toward the cap. including: a row just
 * written, added when the read does not return it yet. Throws when
 * unreadable. approved_at is never before created_at, so the or-filter
 * returns every row firstSentAt can place in the window; capCounts decides.
 */
async function readTopupWeekCents(sb, nowMs, { including = null } = {}) {
  const sinceMs = nowMs - CAP_WINDOW_MS;
  const since = isoAt(sinceMs);
  const { data, error } = await sb.from('easer_pay_funding')
    .select('id, amount_cents, status, stripe_topup_id, approved_at, created_at')
    .in('status', [...CAP_COUNTED_FUNDING_STATUSES, 'not_needed'])
    .or(`approved_at.gte.${since},created_at.gte.${since}`);
  if (error) throw Object.assign(new Error(error.message || 'funding rows unreadable'), { cause: error });
  const rows = (data || []).filter(r => capCounts(r, sinceMs));
  const total = rows.reduce((t, r) => t + (Number(r.amount_cents) || 0), 0);
  return total + (including && !rows.some(r => r.id === including.id) ? (Number(including.amount_cents) || 0) : 0);
}

/**
 * Pure (Article 3): what each waiting payout still needs from the bank, with
 * topupCoverage's money allocated in the order release-payouts pays them
 * (inReleaseOrder: oldest completion first). rows are in that order
 * and each one consumes coverage, funded or not: the available balance first,
 * then money on its way (which first makes up a balance below zero). A need is
 * never more than the payout's own due. Returns Map bookingId ->
 * { dueCents, needCents, fromAvailableCents, fromOnItsWayCents }: the two
 * sources are what covers the rest, so the owner is told which one does. A
 * top-up's weekly cap is separate: money the owner added in the Dashboard is
 * covered here and never counted toward the cap, which limits automatic pulls.
 */
export function fifoTopupNeeds(rows, { availableCents = 0, onItsWayCents = 0 } = {}) {
  const out = new Map();
  const available = Number(availableCents) || 0;
  const total = available + (Number(onItsWayCents) || 0);
  const clamp = (n, max) => Math.min(max, Math.max(0, n));
  let before = 0;
  for (const b of rows || []) {
    const due = easerPayoutDueCents(b);
    const covered = clamp(total - before, due);
    const fromAvailableCents = clamp(available - before, covered);
    out.set(b.id, { dueCents: due, needCents: due - covered, fromAvailableCents, fromOnItsWayCents: covered - fromAvailableCents });
    before += due;
  }
  return out;
}

/**
 * Pure: whether a top-up of this amount needs the owner's OK. true over the
 * per-top-up or the rolling 7-day cap, false within both, null when the 7-day
 * total is unknown (and the amount is within the per-top-up cap). The planner
 * and the owner's words read this one rule.
 */
export function topupOverCap(amountCents, weekCents, { maxCents, weeklyMaxCents } = {}) {
  const cfg = autoTopupConfig();
  const max = maxCents == null ? cfg.maxCents : Number(maxCents);
  const weeklyMax = weeklyMaxCents == null ? cfg.weeklyMaxCents : Number(weeklyMaxCents);
  const amount = Math.max(0, Math.round(Number(amountCents) || 0));
  if (amount > max) return true;
  if (weekCents == null || !Number.isFinite(Number(weekCents))) return null;
  return Number(weekCents) + amount > weeklyMax;
}

/**
 * After a new row is written and before Stripe is asked: the rolling 7-day
 * total read again, this row and any written at the same moment by another run
 * or another press included, so two of them can never pass the weekly cap
 * together. false when over the cap or unreadable (the row then waits for the
 * owner's OK).
 */
async function weeklyCapStillHolds(sb, row, { nowMs, weeklyMaxCents }) {
  try {
    return (await readTopupWeekCents(sb, nowMs, { including: row })) <= Number(weeklyMaxCents);
  } catch {
    return false;
  }
}

/** A booking's latest bank transfer: the highest seq. */
function latestFundingRow(rows) {
  return (rows || []).reduce((m, r) => (!m || Number(r.seq) > Number(m.seq) ? r : m), null);
}

/**
 * An earlier top-up the bank returned (reversed) after the latest was asked,
 * or null. Since a payout still short after a top-up arrived is asked for the
 * rest (H2), the returned one need not be the latest; it still waits for the
 * owner, like a latest one that was returned. When the return cannot be
 * dated against the latest request, it counts (fail closed).
 */
function returnedSinceLatest(rows, latest) {
  if (!latest) return null;
  const askedMs = Date.parse(latest.created_at || '');
  return (rows || []).find(r => r !== latest && r.status === 'reversed' && !(
    Number.isFinite(askedMs) && Date.parse(r.resolved_at || r.updated_at || '') < askedMs
  )) || null;
}

/**
 * When a refused top-up is asked again: the first hourly floor run (:30 UTC)
 * at least retryHours after Stripe refused it. On the run grid, so the time
 * the owner is told is the run that asks. ISO string; null without a time.
 */
export function topupRetryRunAt(row, { retryHours } = {}) {
  const at = new Date(row?.resolved_at || row?.updated_at || row?.created_at || '').getTime();
  if (!Number.isFinite(at)) return null;
  const n = retryHours == null ? autoTopupConfig().retryHours : Number(retryHours);
  const hours = Math.max(1, Math.round(Number.isFinite(n) ? n : autoTopupConfig().retryHours));
  return nextFloorRunAt(at + hours * HOUR_MS);
}

/**
 * The owner-action reason (BANK_PULL_REASONS) Stripe gave for refusing this
 * top-up, or null: a refusal Stripe gives again until the owner allows bank
 * pulls (api/_topup-bank-mandate.js classifyTopupRefusal, the one rule).
 */
export function topupBankReason(row) {
  if (row?.status !== 'refused') return null;
  return classifyTopupRefusal({ code: row.failure_code, message: row.failure_message });
}

/**
 * Whether the owner allowed bank pulls since this refusal: the source is
 * usable and the refusal was not given to it (the refused key named no
 * PaymentMethod or another one, or the OK came after the refusal). Then the
 * refusal no longer stands and the payout is asked again at once.
 */
function refusalClearedBySource(row, source) {
  if (!sourceUsable(source)) return false;
  const keyPm = topupKeyPaymentMethod(row?.idempotency_key);
  if (!keyPm || keyPm !== source.paymentMethodId) return true;
  const refusedMs = Date.parse(row?.resolved_at || row?.updated_at || row?.created_at || '');
  const okMs = Date.parse(source.activatedAt || '');
  return Number.isFinite(okMs) && Number.isFinite(refusedMs) && okMs > refusedMs;
}

/**
 * Whether a booking may get a new top-up without the owner, read from its
 * bank-transfer history. The latest row (highest seq) decides:
 *   open   one is in flight (requested, needs_owner_ok, pending). One that
 *          arrived (succeeded) is not: a payout still short after it is asked
 *          for the rest, under the next seq (migration 142)
 *   owner  the latest failed, was canceled or was returned: only the owner's
 *          Try again now asks again. So too when the bank returned an earlier
 *          one after the latest was asked (returnedSinceLatest): latest is then
 *          that returned row, and a bank return is never answered by a new
 *          pull the owner did not ask for
 *   wait   Stripe refused the latest; asked again at retryAt
 *   due    Stripe refused the latest and retryAt has come, or the owner
 *          allowed bank pulls since a refusal only they could fix
 *   bank   Stripe refused the latest for a reason only the owner fixes
 *          (topupBankReason): nothing is asked again until they allow bank
 *          pulls (Allow bank pulls), whatever the clock says
 *   new    nothing stops a top-up
 * source: readTopupFundingSource's answer, when read; without it a bank
 * refusal stays 'bank'.
 * Returns { state, latest, retryAt, reason? }.
 */
export function topupRetryState(history, { now, retryHours, source = null } = {}) {
  const rows = history || [];
  const latest = latestFundingRow(rows);
  if (rows.some(r => IN_FLIGHT_FUNDING_STATUSES.includes(r.status))) return { state: 'open', latest, retryAt: null };
  const returned = returnedSinceLatest(rows, latest);
  if (returned) return { state: 'owner', latest: returned, retryAt: null };
  if (latest && NO_AUTO_RETRY_FUNDING_STATUSES.includes(latest.status)) return { state: 'owner', latest, retryAt: null };
  if (latest && AUTO_RETRY_FUNDING_STATUSES.includes(latest.status) && refusalMayHaveMoved(latest)) return { state: 'owner', latest, retryAt: null };
  const bankReason = topupBankReason(latest);
  if (bankReason) {
    if (!refusalClearedBySource(latest, source)) return { state: 'bank', latest, retryAt: null, reason: bankReason };
    return { state: 'due', latest, retryAt: source.activatedAt || isoAt(toMs(now)), reason: bankReason };
  }
  if (latest && AUTO_RETRY_FUNDING_STATUSES.includes(latest.status)) {
    const retryAt = topupRetryRunAt(latest, { retryHours });
    const due = retryAt != null && toMs(now) >= Date.parse(retryAt);
    return { state: due ? 'due' : 'wait', latest, retryAt };
  }
  return { state: 'new', latest, retryAt: null };
}

// A row written this recently is still being sent by the run or press that
// wrote it (Approve's claim and its raise, Try again now, the hourly run's cap
// re-check). The sync leaves it to that writer, so one key never goes to
// Stripe with two amounts, and a row is never resent or closed under it.
const SEND_SETTLE_MS = 5 * 60 * 1000;

/**
 * A request Stripe has not answered (no top-up id): what the next sync does
 * with it. 'wait' while its writer may still be sending it (SEND_SETTLE_MS
 * since the row was last written): nothing this run. 'expire' past the
 * 23-hour same-key window (marked failed, outcome unknown); 'resend' under its
 * own key while the payout still qualifies; 'check' Stripe's own list
 * otherwise. The window starts when the key was first sent: the owner's
 * approval of a row that waited for it, else the row.
 */
function unansweredRequestPlan(row, { nowMs, qualifies }) {
  const lastWriteMs = Date.parse(row?.updated_at || row?.created_at || '');
  if (Number.isFinite(lastWriteMs) && nowMs - lastWriteMs < SEND_SETTLE_MS) return 'wait';
  const firstSentMs = new Date(firstSentAt(row) || '').getTime();
  if (!(nowMs - firstSentMs < SAME_KEY_WINDOW_MS)) return 'expire';
  return qualifies ? 'resend' : 'check';
}

/** The first floor run at which syncTopups acts on a row last written at lastWriteMs, from now on. */
function syncRunFor(lastWriteMs, now) {
  const from = Number.isFinite(lastWriteMs) ? Math.max(toMs(now), lastWriteMs + SEND_SETTLE_MS - 1) : toMs(now);
  return nextFloorRunAt(from);
}

function topupFields(topup) {
  const status = ['pending', 'succeeded', 'failed', 'canceled', 'reversed'].includes(topup?.status) ? topup.status : 'pending';
  return {
    stripe_topup_id: topup?.id || null,
    status,
    expected_available_at: topup?.expected_availability_date ? new Date(topup.expected_availability_date * 1000).toISOString() : null,
    failure_code: topup?.failure_code || null,
    failure_message: topup?.failure_message || null,
  };
}

/**
 * Ask Stripe for one row's top-up, under the row's own key. The key fixes the
 * bank it pulls from (topupIdempotencyKey): a key naming a PaymentMethod is
 * sent with it, at the API version that accepts it; a key written before bank
 * pulls (none) is sent exactly as it was first sent. So a key that reached
 * Stripe never changes its parameters. A refusal only the owner can fix
 * (classifyTopupRefusal) marks the bank as needing them again; Stripe's own
 * words stay in the row and the audit metadata, never in the audit's error.
 */
async function createTopupForRow(sb, stripe, row, { ref, nowMs, eventSource = 'cron_held_pay_floor' }) {
  const paymentMethod = topupKeyPaymentMethod(row.idempotency_key);
  const params = {
    amount: row.amount_cents,
    currency: 'usd',
    description: `Easer pay ${ref}`,
    statement_descriptor: TOPUP_STATEMENT_DESCRIPTOR,
    metadata: { type: 'easer_pay_funding', bookingId: row.booking_id, bookingRef: ref, seq: String(row.seq) },
  };
  const options = { idempotencyKey: row.idempotency_key };
  if (paymentMethod) {
    params.payment_method = paymentMethod;
    options.apiVersion = TOPUP_PAYMENT_METHOD_API_VERSION;
  }
  try {
    const topup = await stripe.topups.create(params, options);
    const fields = topupFields(topup);
    const patch = { ...fields, updated_at: isoAt(nowMs) };
    if (CLOSED_TOPUP_STATUSES.includes(fields.status)) patch.resolved_at = isoAt(nowMs);
    await sb.from('easer_pay_funding').update(patch).eq('id', row.id);
    return { ok: true, status: fields.status, topupId: topup?.id || null, onItsWay: topupOnItsWay(topup, { now: nowMs }) };
  } catch (err) {
    if (isDefinitiveStripeRefusal(err)) {
      const stripeMessage = String(err?.message || err).slice(0, 500);
      const bankReason = classifyTopupRefusal({ code: err?.code || err?.raw?.code, message: stripeMessage });
      await sb.from('easer_pay_funding').update({
        status: 'refused',
        failure_code: stripeErrorCode(err),
        failure_message: stripeMessage,
        updated_at: isoAt(nowMs),
        resolved_at: isoAt(nowMs),
      }).eq('id', row.id);
      // Refused with the bank the owner allowed, for a reason only they fix:
      // it needs their OK again, and nothing is asked until then.
      if (bankReason && paymentMethod) {
        await recordTopupSourceRefusal(sb, { reason: bankReason, paymentMethodId: paymentMethod, stripeMessage, now: nowMs });
      }
      await writeFinancialAudit(sb, {
        eventType: 'easer_pay_topup_refused', eventSource,
        bookingId: row.booking_id, idempotencyKey: row.idempotency_key, status: 'failed',
        metadata: { ref, amount: row.amount_cents, code: stripeErrorCode(err), bankReason, paymentMethod, stripeMessage },
        error: `Stripe did not move ${money(row.amount_cents)} from your bank for ${ref}.`,
      });
      return { ok: false, status: 'refused', error: err?.message || String(err), code: stripeErrorCode(err), bankReason };
    }
    // No answer from Stripe: the row stays 'requested' with its key, and the
    // next run asks again with the SAME key, so at most one top-up exists.
    await sb.from('easer_pay_funding').update({
      failure_code: stripeErrorCode(err),
      failure_message: String(err?.message || err).slice(0, 500),
      updated_at: isoAt(nowMs),
    }).eq('id', row.id);
    return { ok: false, status: 'requested', error: err?.message || String(err), ambiguous: true };
  }
}

/**
 * Close a bank-transfer row Stripe never made (no top-up id) as not needed,
 * conditional on the state it was read in, and audit it. true when this call
 * closed it.
 */
async function closeUnsentRow(sb, row, { fromStatus, nowMs, ref, why, eventSource }) {
  const { data, error } = await sb.from('easer_pay_funding')
    .update({ status: 'not_needed', updated_at: isoAt(nowMs), resolved_at: isoAt(nowMs) })
    .eq('id', row.id)
    .eq('status', fromStatus)
    .is('stripe_topup_id', null)
    .select('id');
  if (error) throw Object.assign(new Error(error.message || 'funding row write failed'), { cause: error });
  if (!data?.length) return false;
  await writeFinancialAudit(sb, {
    eventType: 'easer_pay_topup_not_needed', eventSource,
    bookingId: row.booking_id,
    idempotencyKey: `${row.idempotency_key || `easer-pay-topup-${row.booking_id}-${row.seq}`}-not-needed`,
    status: 'processed',
    metadata: { ref, seq: row.seq, amount: row.amount_cents, previousStatus: fromStatus, why },
  });
  return true;
}

/**
 * The amount of a row waiting for the owner's OK, set to what the payout needs
 * before its first send (lowered at the claim; raised only right after it,
 * within the caps, by raiseApprovedRow, whose writes the database holds to the
 * untouched claim). Its key has never reached Stripe (a needs_owner_ok row is
 * written, or turned back, before Stripe is asked), so its parameters may
 * still change. Any other row keeps the amount its key was sent with: Stripe
 * refuses a key reused with new parameters, and a new key could pull the
 * money twice.
 */
function setUnsentAmount(row, cents) {
  if (row?.status !== 'needs_owner_ok' || row?.stripe_topup_id) {
    throw new Error('Only a bank transfer that waits for the owner\'s OK and was never sent to Stripe can change its amount.');
  }
  return { amount_cents: cents };
}

/**
 * The key of a row waiting for the owner's OK, set to name the bank allowed
 * now before its first send. The same rule as setUnsentAmount: its key has
 * never reached Stripe, so its parameters may still change; any other row
 * keeps the key, and so the bank, it was sent with.
 */
function setUnsentKey(row, key) {
  if (row?.status !== 'needs_owner_ok' || row?.stripe_topup_id) {
    throw new Error('Only a bank transfer that waits for the owner\'s OK and was never sent to Stripe can change its key.');
  }
  return { idempotency_key: key };
}

// The owedReason answers that mean something other than money keeps a payout:
// release-payouts will not send it, so no bank transfer is made for it. A
// financial-operation lock (payoutOperationLocked) is one: while release-payouts
// holds its payout_connect lock the transfer may already exist.
const PAYOUT_HOLD_REASONS = Object.freeze(['paused', 'reconciliation', 'transfer_in_flight', 'operation_in_progress', 'dispute', 'damage', 'review', 'evidence']);
// Holds that end by themselves within the hour: a row waiting for the owner's
// OK is kept through them, never closed.
const PASSING_HOLD_REASONS = Object.freeze(['transfer_in_flight', 'operation_in_progress']);

/**
 * The hold, other than Stripe funds or the Easer's account, that keeps this
 * payout: one of PAYOUT_HOLD_REASONS, or null. Read off owedReason, so the
 * owner's label and the top-up planner can never disagree (Article 3).
 * evidence: evidenceHoldActive's verdict for the booking.
 */
function payoutHoldReason(b, evidence) {
  const reason = owedReason(b, { connectReady: null, evidence });
  return PAYOUT_HOLD_REASONS.includes(reason) ? reason : null;
}

/** Owed, unsent, paid for by the customer, and nothing else holds it. */
function waitingRowEligible(b, evidence) {
  return Boolean(b)
    && b.payout_status === 'pending'
    && !b.stripe_transfer_id
    && connectPaymentReleasable(b)
    && payoutHoldReason(b, evidence) == null
    && easerPayoutDueCents(b) > 0;
}

/** A hold in the owner's words. A photo check that failed says so. */
function holdLabel(reason, evidence) {
  if (reason === 'evidence' && evidence?.error) return EVIDENCE_UNREADABLE_LABEL;
  return OWED_REASON_LABELS[reason] || reason;
}

function heldRefusal(label) {
  return `Nothing was moved. This payout is on hold: ${label}.`;
}

function heldSentence(label) {
  return `Nothing is asked again while this hold lasts: ${label}.`;
}

/** Why a payout that is not waiting for funds is not, when Stripe said. */
function notWaitingLabel(b) {
  const err = b?.connect_transfer_last_error;
  return err && !isFundsReason(err) ? `Stripe refused the last transfer: ${stripeReasonForOwner(err)}` : null;
}

/**
 * Who may ask Stripe for a bank transfer for this payout (Article 3: the
 * planner, Approve, Try again now, the Resume preview and the owner's words
 * read this one rule).
 *   auto   the hourly run: owed, nothing else holds it, waiting for Stripe funds;
 *   owner  Approve or Try again now: the same, or an Easer whose Stripe account
 *          is not ready (accountNotReady: a top-up is allowed; its money joins
 *          Stripe's balance, which pays the other waiting payouts first);
 *   hold   the hold that stops it (PAYOUT_HOLD_REASONS, release-payouts' own
 *          transfer lock among them), or null;
 *   label  when the hourly run does not reach it, why, in the owner's words.
 * evidence: evidenceHoldActive's verdict for the booking. afterReleaseRun: the
 * Resume preview, read before the :00 run that marks a settled, short payout
 * waiting; an eligible payout then counts as reached by the hourly run.
 * connectReady: the Easer's account as the profile says, when read.
 */
function topupReach(b, evidence, { afterReleaseRun = false, connectReady = null } = {}) {
  const none = { auto: false, owner: false, owed: false, hold: null, label: null, accountNotReady: false };
  if (!stillOwed(b)) return none;
  const hold = payoutHoldReason(b, evidence);
  if (hold) return { ...none, owed: true, hold, label: holdLabel(hold, evidence) };
  if (!waitingRowEligible(b, evidence)) return none;
  const reached = { auto: true, owner: true, owed: true, hold: null, label: null, accountNotReady: false };
  if (connectReady !== false && b.connect_transfer_waiting_since) return reached;
  if (connectReady === false || b.connect_transfer_last_error === CONNECT_NOT_READY_TEXT) {
    return { ...reached, auto: false, label: OWED_REASON_LABELS.connect_not_ready, accountNotReady: true };
  }
  if (afterReleaseRun) return reached;
  return { ...none, owed: true, label: notWaitingLabel(b) };
}

/**
 * The one clause saying when the Easer is paid (Article 3), read by the
 * owner's toasts (a new or adopted bank transfer), the booking line and the
 * Live Ops alerts. reach: topupReach. stage (paidStage): 'now' Stripe's
 * available balance covers the payout; 'arrives' it is covered once money on
 * its way arrives; 'short' Stripe does not have the full amount yet. An Easer
 * whose account is not ready is paid only once it is, whatever the money, and
 * until then the money in Stripe is not kept for them: release-payouts pays
 * the other waiting payouts from it, and the planner counts it for them
 * (topupCoverage pools it). null under a hold (the hold says itself) or
 * without a stage.
 */
function easerPaidClause(b, reach, stage) {
  const who = b?.assembler_name || 'The Easer';
  if (!reach || reach.hold || !reach.owed) return null;
  if (reach.accountNotReady) return `${who}'s payout waits until their payout account is ready. Until then, money in Stripe pays other waiting payouts first.`;
  if (!reach.auto) return null;
  if (stage === 'now') return `${who} is paid at the start of the next hour.`;
  if (stage === 'arrives') return `${who} is paid when the money on its way arrives.`;
  if (stage === 'short') return `${who} is paid when Stripe has the full amount.`;
  return null;
}

/** The paid stage of one payout's coverage need (fifoTopupNeeds), or null. */
function paidStage(need) {
  if (!need) return null;
  if (need.needCents > 0) return 'short';
  return need.fromOnItsWayCents > 0 ? 'arrives' : 'now';
}

/**
 * A row waiting for the owner's OK that no longer has a payout to fund: the
 * booking is gone, paid, no longer owed, or its customer money was cancelled
 * or refunded. The :30 run closes it as not needed (syncTopups), so the
 * Finance card's count is the length of the list it shows. null while the
 * payout is still owed (a hold keeps the row; the owner sees the hold).
 */
export function waitingOkNoLongerNeeded(b) {
  if (!b) return 'booking_missing';
  if (b.stripe_transfer_id || ['paid', 'transferred'].includes(b.payout_status)) return 'paid';
  if (b.payout_status !== 'pending') return 'not_pending';
  if (easerPayoutDueCents(b) <= 0) return 'not_owed';
  if (!connectPaymentReceived(b)) return b.status === 'cancelled' ? 'cancelled' : 'refunded';
  return null;
}

// Every column the hold rule, topupReach, evidenceHoldActive and the release
// order read (scripts/test-easer-pay-select-parity.mjs).
const TOPUP_BOOKING_SELECT = 'id, ref, status, assembler_id, assembler_name, assembler_due, cancellation_easer_due_cents, easer_bonus_cents, easer_reimbursement_cents, payment_status, payout_status, payout_review_status, stripe_dispute_id, stripe_dispute_status, damage_review_status, evidence_requested_at, job_started_at, completed_at, financial_operation_key, financial_operation_type, financial_operation_started_at, financial_reconciliation_required_at, payout_paused_at, stripe_transfer_id, connect_transfer_waiting_since, connect_transfer_last_error';

/**
 * The order api/cron/release-payouts.js pays owed Connect payouts in, and so
 * the order they draw on Stripe's available balance: oldest completion first
 * (a cancellation, which has none, before them), then id. The planner's FIFO,
 * every "paid at the start of the next hour" and release-payouts read this one
 * order (Article 3).
 */
export function inReleaseOrder(query) {
  return query.order('completed_at', { ascending: true, nullsFirst: true }).order('id', { ascending: true });
}

/** Pure: inReleaseOrder for rows already read. */
export function compareReleaseOrder(a, b) {
  const at = Date.parse(a?.completed_at || '');
  const bt = Date.parse(b?.completed_at || '');
  if (Number.isFinite(at) !== Number.isFinite(bt)) return Number.isFinite(at) ? 1 : -1;
  if (Number.isFinite(at) && at !== bt) return at - bt;
  const ai = String(a?.id || '');
  const bi = String(b?.id || '');
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}

/**
 * The payouts the hourly run looks at, in the order release-payouts pays them
 * (inReleaseOrder): waiting for Stripe funds, owed, and nothing else holds
 * them (the photo rule included). Returns { rows, evidence }; throws when
 * unreadable.
 */
async function loadPlannerPayouts(sb) {
  const { data, error } = await inReleaseOrder(sb.from('bookings')
    .select(TOPUP_BOOKING_SELECT)
    .not('connect_transfer_waiting_since', 'is', null)
    .is('payout_paused_at', null)
    .eq('payout_status', 'pending')
    .is('stripe_transfer_id', null))
    .limit(100);
  if (error) throw Object.assign(new Error(error.message || 'waiting rows unreadable'), { cause: error });
  const evidence = await loadEvidenceVerdicts(sb, data || []);
  return { rows: (data || []).filter(b => waitingRowEligible(b, evidence.get(b.id))), evidence };
}

/**
 * The FIFO that coverage is allocated over: the waiting payouts in release
 * order (loadPlannerPayouts), with `ordered` merged in that order (a payout
 * release-payouts will try at its next run, such as one just resumed) and
 * `last` after them all (a payout release-payouts does not pay yet, such as
 * one whose Easer's account is not ready: it takes nothing from the others).
 * Throws when unreadable.
 */
async function payoutQueue(sb, { ordered = [], last = [] } = {}) {
  const { rows } = await loadPlannerPayouts(sb);
  const ids = new Set(rows.map(b => b.id));
  const queue = [...rows];
  for (const b of ordered) {
    if (b?.id && !ids.has(b.id)) { ids.add(b.id); queue.push(b); }
  }
  queue.sort(compareReleaseOrder);
  for (const b of last) {
    if (b?.id && !ids.has(b.id)) { ids.add(b.id); queue.push(b); }
  }
  return queue;
}

/**
 * Read-only, for an owner screen about to promise a bank transfer (a time,
 * Try again now, Approve, or the Resume preview): the planner's own coverage
 * (topupCoverage) and FIFO need (fifoTopupNeeds), with Stripe's top-up list
 * and balance read once. Nothing is adopted or written. ordered and last: the
 * bookings being shown that the hourly run does not look at (payoutQueue:
 * merged in release order when release-payouts will try them, after all the
 * others when it does not pay them yet). Returns { ok, needs, availableCents,
 * onItsWayCents, onItsWay, tagged, failed, error }: tagged maps a booking to a
 * top-up Stripe made for it that no row holds; onItsWay maps each top-up id
 * whose money is not in the balance yet (topupOnItsWay) to when Stripe says it
 * will be (ISO, or null when Stripe gave no date); onItsWayDue maps the same
 * ids to when each is due ({ at, dated }, lateOnItsWay). failed is
 * 'stripe' when Stripe could not be read and 'other' when our own read or code
 * failed (logged; the owner is told neutrally).
 */
async function readTopupCoverage(sb, stripe, { nowMs, ordered = [], last = [], balance = null } = {}) {
  if (!stripe) return { ok: false, failed: 'stripe', error: 'No Stripe client' };
  const listed = await listRecentStripeTopups(stripe, { now: nowMs });
  if (!listed.ok) return { ok: false, failed: 'stripe', error: listed.error };
  let availableCents;
  try {
    availableCents = balance?.availableCents != null ? balance.availableCents : (await readPlatformBalance(stripe)).availableCents;
  } catch (err) {
    return { ok: false, failed: 'stripe', error: err?.message || String(err) };
  }
  try {
    const fifo = await payoutQueue(sb, { ordered, last });
    // Each top-up whose money is not in the balance yet, and when Stripe says
    // it will be (its balance transaction, else its expected date).
    const onItsWay = topupsOnItsWay(listed.topups, { now: nowMs });
    // When each is due (lateOnItsWay): Stripe's time, else its creation plus
    // ON_ITS_WAY_UNDATED_DAYS for a top-up Stripe gave no time for.
    const onItsWayDue = new Map([...onItsWay].map(([id, at]) => {
      if (at) return [id, { at, dated: true }];
      const created = Number(listed.topups.find(t => t.id === id)?.created);
      return [id, Number.isFinite(created) && created > 0 ? { at: isoAt(created * 1000 + ON_ITS_WAY_UNDATED_DAYS * DAY_MS), dated: false } : null];
    }));
    const live = liveStripeTopups(listed.topups);
    const recorded = await readRecordedTopupIds(sb, live.map(t => t.id));
    const tagged = new Map();
    for (const t of live) {
      if (recorded.has(t.id)) continue;
      const bookingId = String(t.metadata?.bookingId || '');
      if (bookingId && !tagged.has(bookingId)) tagged.set(bookingId, t);
    }
    const cover = topupCoverage(listed.topups, { availableCents, now: nowMs });
    const gap = topupCoverageGap(cover);
    if (gap) return { ok: false, failed: 'stripe', error: gap };
    return { ok: true, needs: fifoTopupNeeds(fifo, cover), ...cover, onItsWay, onItsWayDue, tagged, failed: null, error: null };
  } catch (err) {
    console.error('[easer-pay-in-stripe] bank-transfer coverage could not be worked out:', err?.message || err);
    return { ok: false, failed: 'other', error: err?.message || String(err) };
  }
}

/**
 * When Stripe expects the money on its way (topupsOnItsWay's times), in the
 * words fundingRowWords uses: ", expected Dec 29" when every top-up on its way
 * is expected that day, ", expected by Dec 30" (the last) when they differ,
 * and nothing when Stripe gave no date for one of them.
 */
function onItsWayWhen(onItsWayAt) {
  const times = [...(onItsWayAt || [])];
  if (!times.length || times.some(t => !t)) return '';
  const days = new Set(times.map(t => ownerDate(t)));
  if (days.has(null)) return '';
  const last = times.reduce((m, t) => (Date.parse(t) > Date.parse(m) ? t : m));
  return `, expected ${days.size === 1 ? '' : 'by '}${ownerDate(last)}`;
}

/**
 * What covers one payout, from the FIFO allocation (fifoTopupNeeds): the
 * balance, money on its way from the bank (and when Stripe expects it:
 * onItsWayAt, topupsOnItsWay's times), or both. Only what the allocation
 * established is named; a payout still short by less than the smallest bank
 * transfer is never called covered: the few cents are named.
 */
function coveredSentence(need, onItsWayAt = null) {
  const short = Number(need?.needCents) || 0;
  if (short > 0) return `Stripe is short ${money(short)}, less than the ${money(SMALLEST_TOPUP_CENTS)} smallest bank transfer we ask for.`;
  const fromAvailable = Number(need?.fromAvailableCents) || 0;
  const fromOnItsWay = Number(need?.fromOnItsWayCents) || 0;
  const when = fromOnItsWay > 0 ? onItsWayWhen(onItsWayAt) : '';
  if (fromOnItsWay > 0 && fromAvailable > 0) {
    return `Stripe has ${money(fromAvailable)} of it, and ${money(fromOnItsWay)} on its way from your bank covers the rest${when}.`;
  }
  if (fromOnItsWay > 0) return `${money(fromOnItsWay)} on its way to Stripe from your bank covers this${when}.`;
  return 'Stripe already has enough to pay this.';
}

/** The owner's line when the coverage could not be read: Stripe's failure, or ours. */
function coverageUncheckedSentence(coverage) {
  return coverage?.failed === 'stripe' ? STRIPE_UNCHECKED_SENTENCE : NEXT_STEP_UNCHECKED_SENTENCE;
}

/**
 * What the owner is told instead of a promise, from readTopupCoverage: null
 * when nothing covers this payout (promise as usual), { covered: true } with
 * the sentence and the need when Stripe already has, or is receiving, enough,
 * or { covered: false } when the coverage could not be read (no time, no
 * button): "Stripe could not be checked" only when Stripe could not be read.
 */
function coverageWords(coverage, b, { now } = {}) {
  if (!coverage || !b) return null;
  if (!coverage.ok) return { covered: false, sentence: coverageUncheckedSentence(coverage) };
  const tagged = coverage.tagged?.get(b.id);
  if (tagged) {
    return { covered: true, sentence: `Stripe already has a ${money(tagged.amount)} bank transfer for this booking. It is recorded before anything new is asked.` };
  }
  const need = coverage.needs?.get(b.id);
  if (!need || need.needCents >= SMALLEST_TOPUP_CENTS) return null;
  // Money on its way that is late covers nothing the owner can count on
  // (lateOnItsWay): said as late, never as covered. Read only where the
  // caller gives the time (the Live Ops alert and the booking line).
  const late = now != null && Number(need.fromOnItsWayCents) > 0 ? lateOnItsWay(coverage, { now }) : null;
  if (late) {
    const fromAvailable = Number(need.fromAvailableCents) || 0;
    const has = fromAvailable > 0 ? `Stripe has ${money(fromAvailable)} of it. ` : '';
    return { covered: false, late: true, need, sentence: `${has}${lateOnItsWayWords(need, late)}` };
  }
  return { covered: true, need, sentence: `${coveredSentence(need, coverage.onItsWay?.values())} Nothing else is asked.` };
}

// How long money on its way from the bank may run past the time Stripe
// expects it before it stops counting as covering a payout in Live Ops.
export const ON_ITS_WAY_LATE_HOURS = 48;
// A top-up Stripe gave no time for is due this long after it was created.
export const ON_ITS_WAY_UNDATED_DAYS = 10;

/**
 * Pure: whether the money on its way that a coverage counts is late: a
 * top-up Stripe still lists as coming ON_ITS_WAY_LATE_HOURS after it was due
 * (coverage.onItsWayDue: Stripe's time, else its creation plus
 * ON_ITS_WAY_UNDATED_DAYS; without that map, the times in coverage.onItsWay).
 * A top-up with no time at all is not judged. Returns null when none is late,
 * else { at, dated }: the earliest late due time (ISO), and whether Stripe
 * gave it. The pool is shared (the planner's FIFO), so one late top-up makes
 * every payout it covers late.
 */
export function lateOnItsWay(coverage, { now } = {}) {
  const nowMs = toMs(now);
  const due = coverage?.onItsWayDue instanceof Map
    ? [...coverage.onItsWayDue.values()]
    : [...(coverage?.onItsWay?.values?.() || [])].map(at => (at ? { at, dated: true } : null));
  let late = null;
  for (const d of due) {
    const t = d?.at ? Date.parse(d.at) : NaN;
    if (!Number.isFinite(t)) continue;
    if (t + ON_ITS_WAY_LATE_HOURS * HOUR_MS < nowMs && (!late || t < Date.parse(late.at))) late = { at: d.at, dated: d.dated !== false };
  }
  return late;
}

/** The owner's sentence for late money on its way (lateOnItsWay), for one payout's need. */
function lateOnItsWayWords(need, late) {
  const amount = money(Number(need?.fromOnItsWayCents) || 0);
  const short = Number(need?.needCents) || 0;
  const day = ownerDate(late?.at);
  const when = late?.dated !== false && day
    ? `${amount} from your bank was expected ${day} and has not reached Stripe.`
    : `${amount} on its way from your bank has no date from Stripe and has not reached Stripe after ${ON_ITS_WAY_UNDATED_DAYS} days.`;
  return `${when}${short > 0 ? ` Stripe is short ${money(short)} more.` : ''} Check the top-up in your Stripe Dashboard.`;
}

/**
 * Pure (Article 3): the one rule for a payout that waits only for money
 * already on its way from the bank. Stripe's coverage (readTopupCoverage, the
 * planner's own FIFO) leaves it short by nothing, part of it comes from money
 * on its way, and nothing but money holds it (topupReach auto: owed, no other
 * hold, the Easer's Stripe account ready). Returns the payout's need, or null:
 * the coverage was not read or failed, the payout is still short, or the
 * available balance alone pays it (the next :00 run sends it).
 * Live Ops lists such a payout under Waiting on the bank, never in Needs you
 * now: nothing is asked of the owner and it does not escalate with age. Once
 * that money fails, is returned or no longer covers the payout, Stripe's list
 * says so on the next read and the payout's own alert comes back; so it does
 * once that money is late (lateOnItsWay: ON_ITS_WAY_LATE_HOURS past the time
 * Stripe expected it, or past ON_ITS_WAY_UNDATED_DAYS when Stripe gave none).
 */
export function waitingOnBankNeed(coverage, b, evidence, { now } = {}) {
  if (!coverage?.ok || !b) return null;
  const need = coverage.needs?.get(b.id);
  if (!need || Number(need.needCents) !== 0 || !(Number(need.fromOnItsWayCents) > 0)) return null;
  // Late money (lateOnItsWay) is not an expected wait: the payout's own
  // alert comes back, escalating by age.
  if (lateOnItsWay(coverage, { now })) return null;
  return topupReach(b, evidence).auto ? need : null;
}

/**
 * The owner's line for a payout waitingOnBankNeed holds: who is paid, how
 * much, which money covers it and when Stripe expects it, and when the Easer
 * is paid. A bank transfer of its own that moved no money is history (the
 * booking's timeline keeps it), never the lead.
 */
function waitingOnBankWords(b, need, coverage, evidence) {
  const who = b?.assembler_name || 'The Easer';
  const paid = easerPaidClause(b, topupReach(b, evidence), paidStage(need));
  return [
    `${who}'s ${money(easerPayoutDueCents(b))} for ${b.ref} is approved.`,
    coveredSentence(need, coverage?.onItsWay?.values()),
    paid,
  ].filter(Boolean).join(' ');
}

const MIGRATION_142_MISSING = 'Migration 142 is not applied';

/**
 * Why a new row for this booking was refused as a duplicate: 'raced' when a
 * request is in flight (another run or press wrote it first), and
 * 'needs_migration_142' when only an arrived one exists, which migration 141's
 * index still counts as open. Nothing is asked either way.
 */
async function insertConflictWhy(sb, bookingId) {
  try {
    const { data, error } = await sb.from('easer_pay_funding').select('status').eq('booking_id', bookingId);
    if (error) return 'raced';
    const statuses = (data || []).map(r => r.status);
    if (statuses.some(st => IN_FLIGHT_FUNDING_STATUSES.includes(st))) return 'raced';
    return statuses.includes('succeeded') ? 'needs_migration_142' : 'raced';
  } catch {
    return 'raced';
  }
}

/**
 * Pull a short Easer payout's shortfall back from the bank. Runs only when
 * EASER_PAY_AUTO_TOPUP_ENABLED is true. A booking whose latest top-up Stripe
 * refused is asked again once topupRetryState says it is due; one whose latest
 * top-up failed, was canceled or was returned waits for the owner.
 * Before any new key, Stripe's own top-up list is read: a top-up Stripe made
 * for a booking that the table never recorded is adopted, never asked for
 * again; if the list cannot be read, no new top-up is made this run.
 * Returns { ok, created, needsOk, refused, adopted, skipped, weekCents, error }.
 */
export async function planAndCreateTopups(sb, stripe, { enabled, now, config, balance, floorActive, source, eventSource = 'cron_held_pay_floor' } = {}) {
  const nowMs = toMs(now);
  const cfg = { ...autoTopupConfig(), ...(config || {}) };
  const isEnabled = enabled == null ? cfg.enabled : Boolean(enabled);
  if (!isEnabled) return { ok: true, enabled: false, floorActive: null, bankPulls: null, created: [], needsOk: [], refused: [], adopted: [], skipped: [], weekCents: null, error: null };
  return runTopupPlanner(sb, stripe, { nowMs, cfg, balance, floorActive, source, eventSource });
}

/**
 * The one top-up planner (Article 3): which waiting payouts get a top-up and
 * for how much (Stripe's list first, FIFO coverage, caps). target
 * { bookingId, actor, mode, booking } plans that booking alone, after the
 * caller checked who may ask (topupReach):
 *   'retry'    Try again now: the history gate is "the latest top-up did not
 *              move money" instead of the automatic retry rule;
 *   'approve'  Approve bank transfer: the row waiting for the owner's OK is
 *              sent, for the need worked out now (lowered before its first
 *              send when less is needed; closed as not needed when nothing is).
 * Every waiting payout still consumes coverage in order. eventSource is what
 * the financial audit records as the caller. source: the bank Stripe pulls
 * from (readTopupFundingSource), read here once when not given. Stripe's list,
 * the balance and the coverage are read before the bank decides anything: a
 * payout the available balance and the money on its way cover is 'covered'
 * (with its need and onItsWayAt), whatever the bank. Until the owner allows
 * bank pulls nothing is written and Stripe is not asked, and only a payout
 * that still needs a pull is 'bank_pulls_needed' ('bank_pulls_unchecked'
 * when the bank could not be read). A balance Stripe did not give is
 * 'balance_unreadable' for every planned payout, whatever the bank: nothing
 * is asked, and none is called covered or held by the bank.
 */
async function runTopupPlanner(sb, stripe, { nowMs, cfg, balance, floorActive, target = null, eventSource = 'cron_held_pay_floor', source }) {
  const out = { ok: true, enabled: true, floorActive: null, bankPulls: null, created: [], needsOk: [], refused: [], adopted: [], skipped: [], weekCents: null, error: null };
  try {
    let { rows } = await loadPlannerPayouts(sb);
    // The owner may act on a payout the hourly run does not look at (an Easer
    // account not ready); it comes last, so waiting payouts keep their
    // coverage. Never the copy the caller read before: release-payouts may
    // have paid it or taken its transfer lock since, so it is read again.
    if (target && !rows.some(b => b.id === target.bookingId)) {
      const fresh = await freshTopupReach(sb, target.bookingId, { auto: false });
      if (fresh.stop) {
        out.skipped.push({ ref: fresh.booking?.ref || target.booking?.ref || null, bookingId: target.bookingId, why: 'not_fundable_now', hold: fresh.stop.why, error: fresh.stop.error, close: fresh.stop.close });
        return out;
      }
      rows = [...rows, fresh.booking];
    }
    if (!rows.length) return out;

    // Only while Stripe keeps owed Easer pay back from bank deposits.
    const planned = rows.filter(b => !target || b.id === target.bookingId);
    out.floorActive = floorActive == null ? await heldPayFloorActive(sb) : Boolean(floorActive);
    if (!out.floorActive) {
      out.skipped = planned.map(b => ({ ref: b.ref, bookingId: b.id, why: 'floor_not_active' }));
      return out;
    }

    // The bank Stripe pulls from, read once per run. What it allows is
    // decided below, after the coverage: it holds only a payout that still
    // needs a pull.
    const bank = source === undefined ? await readTopupFundingSource(sb, stripe, { now: nowMs }) : source;
    out.bankPulls = bank ? { state: bank.state, reason: bank.reason || null, needsMigration: Boolean(bank.needsMigration), source: bank } : null;

    // Stripe's own list first (Rule 5). Unreadable or incomplete: no new key
    // this run; a row already asked keeps its own key in syncTopups.
    const listed = await listRecentStripeTopups(stripe, { now: nowMs });
    if (!listed.ok) {
      out.skipped = planned.map(b => ({ ref: b.ref, bookingId: b.id, why: 'stripe_unreadable', error: listed.error }));
      return out;
    }
    // A top-up Stripe made for a booking that no row holds is recorded before
    // anything else, while Stripe may pull from the bank (until then nothing
    // is written).
    const usable = sourceUsable(bank);
    let funding = new Map();
    let held = new Map();
    if (usable) {
      funding = await openFundingByBooking(sb, rows.map(r => r.id));
      ({ held } = await reconcileStripeTopups(sb, listed.topups, { rows, funding, nowMs, eventSource }));
      for (const [bookingId, found] of held) {
        if (!found.adopted) continue;
        out.adopted.push({
          ref: rows.find(r => r.id === bookingId)?.ref || null, bookingId, seq: found.row.seq,
          topupId: found.topup.id, status: found.row.status, amountCents: found.row.amount_cents,
        });
      }
    }
    // Unread, whether a payout still needs a pull is not known: nothing is
    // asked this run, and no payout is called covered or held by the bank.
    let platform = balance;
    if (!platform) {
      try {
        platform = await readPlatformBalance(stripe);
      } catch (err) {
        const error = err?.message || String(err);
        out.skipped = planned.map(b => ({ ref: b.ref, bookingId: b.id, why: 'balance_unreadable', error }));
        return out;
      }
    }

    // One coverage formula (topupCoverage): the available balance plus the
    // top-ups Stripe lists whose money is still on its way, each once; every
    // waiting payout consumes it in FIFO order (fifoTopupNeeds).
    const coverage = topupCoverage(listed.topups, { availableCents: platform.availableCents, now: nowMs });
    const gap = topupCoverageGap(coverage);
    if (gap) {
      out.skipped = planned.map(b => ({ ref: b.ref, bookingId: b.id, why: 'stripe_unreadable', error: gap }));
      return out;
    }
    const needs = fifoTopupNeeds(rows, coverage);
    // When Stripe expects the money on its way (coveredSentence names it).
    const onItsWayAt = [...topupsOnItsWay(listed.topups, { now: nowMs }).values()];

    // Without the owner's OK (Allow bank pulls) Stripe would refuse every
    // top-up: nothing is written and Stripe is not asked. A payout Stripe's
    // money already covers needs no pull and is reported covered; only one
    // that still needs a pull waits for the OK, and the owner's screens say
    // what to press.
    if (!usable) {
      const why = bank?.state === 'unchecked' ? 'bank_pulls_unchecked' : 'bank_pulls_needed';
      out.skipped = planned.map((b) => {
        const need = needs.get(b.id);
        if (need && need.needCents < SMALLEST_TOPUP_CENTS) return { ref: b.ref, bookingId: b.id, why: 'covered', need, onItsWayAt };
        return { ref: b.ref, bookingId: b.id, why, ...(why === 'bank_pulls_unchecked' ? { error: bank?.error || null } : {}) };
      });
      return out;
    }

    let weekCents = await readTopupWeekCents(sb, nowMs);

    for (const b of rows) {
      if (target && b.id !== target.bookingId) continue;
      const need = needs.get(b.id);
      const { dueCents: due, needCents: amount } = need;
      const history = funding.get(b.id) || [];
      const found = held.get(b.id);

      if (target?.mode === 'approve') {
        weekCents += await sendApprovedRow(sb, stripe, { b, history, found, need, out, target, nowMs, eventSource, weekCents, cfg, bank, onItsWayAt });
        continue;
      }

      // Stripe already has a top-up for it that the table did not hold.
      if (found) {
        out.skipped.push({
          ref: b.ref, bookingId: b.id, why: found.adopted ? 'adopted' : 'stripe_topup_found',
          topupId: found.topup.id, status: found.adopted ? found.row.status : found.topup.status,
          amountCents: found.adopted ? found.row.amount_cents : (Number(found.topup.amount) || 0),
          need,
        });
        continue;
      }
      // A row waiting for the owner's OK whose payout Stripe's money now
      // covers is closed, so no screen asks for an OK nothing needs. The next
      // run asks again if the need returns.
      const coveredOk = !target && amount < SMALLEST_TOPUP_CENTS
        ? history.find(r => r.status === 'needs_owner_ok' && !r.stripe_topup_id)
        : null;
      if (coveredOk) {
        const closed = await closeUnsentRow(sb, coveredOk, { fromStatus: 'needs_owner_ok', nowMs, ref: b.ref, why: 'covered', eventSource });
        out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'covered', closed, need, onItsWayAt });
        continue;
      }
      // Only a request still in flight blocks a new one: after one arrived, a
      // payout still short is asked for the rest under the next seq (H2).
      const retry = topupRetryState(history, { now: nowMs, retryHours: cfg.retryHours, source: bank });
      // Every entry names its booking, so a caller can tell which payouts this
      // pass reached (fundAfterBankPulls asks only for the others).
      if (retry.state === 'open') { out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'open', waitsForOk: history.some(r => r.status === 'needs_owner_ok') }); continue; }
      // Refused with this bank for a reason only the owner fixes, after they
      // allowed it: nothing is asked until they allow it again. A payout
      // Stripe's money already covers needs no pull, so it is covered.
      if (retry.state === 'bank') {
        out.skipped.push(amount < SMALLEST_TOPUP_CENTS
          ? { ref: b.ref, bookingId: b.id, why: 'covered', need, onItsWayAt }
          : { ref: b.ref, bookingId: b.id, why: 'bank_pulls_needed', reason: retry.reason });
        continue;
      }
      if (target) {
        if (!retry.latest || !ASK_AGAIN_AFTER_STATUSES.includes(retry.latest.status)) { out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'not_retriable' }); continue; }
      } else if (retry.state === 'owner') {
        out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'not_retried' }); continue;
      } else if (retry.state === 'wait') {
        out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'retry_later', retryAt: retry.retryAt }); continue;
      }
      // A payout the owner acts on while its Easer's account is not ready has
      // no wait to measure.
      if (b.connect_transfer_waiting_since || !target) {
        const waitedMs = nowMs - new Date(b.connect_transfer_waiting_since).getTime();
        if (!(waitedMs >= cfg.afterHours * HOUR_MS)) { out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'too_soon' }); continue; }
      }
      if (amount < SMALLEST_TOPUP_CENTS) { out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'covered', need, onItsWayAt }); continue; }
      // The booking as it is now, right before anything is written or asked.
      const last = await freshTopupReach(sb, b.id, { auto: !target });
      if (last.stop) { out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'not_fundable_now', hold: last.stop.why, error: last.stop.error }); continue; }

      const seq = history.reduce((m, r) => Math.max(m, Number(r.seq) || 0), 0) + 1;
      const overCap = topupOverCap(amount, weekCents, cfg) === true;
      const row = {
        booking_id: b.id,
        seq,
        due_cents: due,
        amount_cents: amount,
        available_cents_at_request: platform.availableCents,
        status: overCap ? 'needs_owner_ok' : 'requested',
        // The key names the bank it pulls from (topupIdempotencyKey).
        idempotency_key: topupIdempotencyKey(b.id, seq, bank.paymentMethodId),
      };
      // The owner's Try again now is their OK for a transfer within the caps.
      // Over a cap it still waits for Approve bank transfer, which records it.
      if (target && !overCap) {
        row.approved_by = String(target.actor || 'owner').slice(0, 200);
        row.approved_at = isoAt(nowMs);
      }
      const { data: inserted, error: insertErr } = await sb.from('easer_pay_funding').insert(row).select('id, booking_id, seq, amount_cents, idempotency_key').single();
      if (insertErr) {
        if (isUniqueViolation(insertErr)) {
          const why = await insertConflictWhy(sb, b.id);
          out.skipped.push({ ref: b.ref, bookingId: b.id, why, ...(why === 'needs_migration_142' ? { error: MIGRATION_142_MISSING } : {}) });
          continue;
        }
        throw Object.assign(new Error(insertErr.message), { cause: insertErr });
      }
      const entry = { ref: b.ref, bookingId: b.id, amountCents: amount, needCents: amount, remainingCents: 0, need, seq, idempotencyKey: row.idempotency_key };
      if (overCap) { out.needsOk.push(entry); continue; }
      // Another run, or another press, may have written a row in the same
      // moment from the same 7-day total. Read it again with both rows in it;
      // over the cap, this one waits for the owner and Stripe is not asked.
      if (!(await weeklyCapStillHolds(sb, { ...row, ...inserted }, { nowMs, weeklyMaxCents: cfg.weeklyMaxCents }))) {
        const { data: turned, error: turnErr } = await sb.from('easer_pay_funding')
          .update({ status: 'needs_owner_ok', approved_by: null, approved_at: null, updated_at: isoAt(nowMs) })
          .eq('id', inserted.id)
          .eq('status', 'requested')
          .is('stripe_topup_id', null)
          .select('id');
        if (turnErr) throw Object.assign(new Error(turnErr.message || 'funding row write failed'), { cause: turnErr });
        if (turned?.length) out.needsOk.push({ ...entry, weeklyCapRecheck: true });
        else out.skipped.push({ ...entry, why: 'raced' });
        continue;
      }
      const created = await createTopupForRow(sb, stripe, { ...row, ...inserted }, { ref: b.ref, nowMs, eventSource });
      if (created.status === 'refused') out.refused.push({ ...entry, error: created.error, code: created.code, bankReason: created.bankReason || null });
      else if (created.ok) { out.created.push({ ...entry, topupId: created.topupId, status: created.status, onItsWay: created.onItsWay }); weekCents += amount; }
      else {
        // Stripe may have made it under this key: it counts toward the cap.
        out.skipped.push({ ...entry, why: 'stripe_no_answer', error: created.error });
        weekCents += amount;
      }
    }
    out.weekCents = weekCents;
    return out;
  } catch (err) {
    return { ...out, ok: false, error: isSchemaMissingError(err.cause) ? 'Migration 141 is not applied' : (err?.message || String(err)) };
  }
}

/**
 * Pure (H3): what Approve sends. need: what the payout needs now; stored: the
 * amount the owner approved; weekCents: the 7-day total without this row. At
 * or below the approved amount, the need. Grown past it, the full need when it
 * is within the per-top-up and weekly caps (topupOverCap), else the approved
 * amount, and the planner asks for the rest once it arrives under the usual
 * rules. Approve decides the raise with a total read after its claim
 * (raiseApprovedRow); the owner's words name what it would send now.
 */
export function approvedSendCents(needCents, storedCents, weekCents, cfg = {}) {
  const need = Math.max(0, Math.round(Number(needCents) || 0));
  const stored = Math.max(0, Math.round(Number(storedCents) || 0));
  if (need <= stored) return need;
  return topupOverCap(need, weekCents, cfg) === false ? need : stored;
}

/**
 * Approve's raise past the approved amount (H3), decided only after the claim
 * is written, and checked the way the planner checks its own rows: the row is
 * set to the need first, then the 7-day total is read again with it and with
 * every claim and row written in the same moment (by another press or the
 * hourly run). Over a cap, or unreadable, it goes back to the approved amount
 * before Stripe is asked. Both writes are conditional on the claim being
 * untouched (requested, no top-up id, no failure, this approval's time), so a
 * key that reached Stripe never changes its amount. row: the claimed row at
 * the approved amount. Returns { cents, weekCents }: what to send, and the
 * 7-day total with it when it was read.
 */
async function raiseApprovedRow(sb, row, needCents, { nowMs, cfg }) {
  const stored = Number(row.amount_cents) || 0;
  // Over the per-top-up cap whatever the week holds: the approved amount.
  if (approvedSendCents(needCents, stored, 0, cfg) !== needCents) return { cents: stored, weekCents: null };
  const untouched = (patch) => sb.from('easer_pay_funding').update({ ...patch, updated_at: isoAt(nowMs) })
    .eq('id', row.id).eq('status', 'requested').is('stripe_topup_id', null).is('failure_message', null)
    .eq('approved_at', row.approved_at)
    .select('id');
  const { data: raised, error } = await untouched({ amount_cents: needCents });
  if (error) throw Object.assign(new Error(error.message || 'funding row write failed'), { cause: error });
  if (!raised?.length) return { cents: stored, weekCents: null };
  let total = null;
  try { total = await readTopupWeekCents(sb, nowMs, { including: { ...row, amount_cents: needCents } }); } catch { total = null; }
  if (total != null && approvedSendCents(needCents, stored, total - needCents, cfg) === needCents) return { cents: needCents, weekCents: total };
  const { data: lowered, error: lowerErr } = await untouched({ amount_cents: stored });
  if (lowerErr) throw Object.assign(new Error(lowerErr.message || 'funding row write failed'), { cause: lowerErr });
  // Changed since the raise: the row keeps the raised amount, and so does the
  // request, so the key and its amount still match.
  if (!lowered?.length) return { cents: needCents, weekCents: total };
  return { cents: stored, weekCents: total == null ? null : total - needCents + stored };
}

/**
 * Approve bank transfer, inside the planner run: the row waiting for the
 * owner's OK is claimed for what the owner approved (less when the payout
 * needs less), and raised to the full need only within the caps, after the
 * claim (raiseApprovedRow). Nothing needed: the row is closed as not needed.
 * Over a cap the approval is the owner's OK for the approved amount. Returns
 * the cents counted toward the weekly cap.
 */
async function sendApprovedRow(sb, stripe, { b, history, found, need, out, target, nowMs, eventSource, weekCents, cfg, bank, onItsWayAt }) {
  const amount = need.needCents;
  // Stripe already had a top-up for this booking, now recorded on its row
  // (the waiting row itself, when it was the latest): nothing new is asked.
  if (found?.adopted) {
    out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'adopted', topupId: found.topup.id, status: found.row.status, amountCents: found.row.amount_cents, need });
    return 0;
  }
  const waitingOk = history.find(r => r.status === 'needs_owner_ok' && !r.stripe_topup_id);
  if (!waitingOk) {
    out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'no_waiting_row' });
    return 0;
  }
  if (amount < SMALLEST_TOPUP_CENTS) {
    const closed = await closeUnsentRow(sb, waitingOk, { fromStatus: 'needs_owner_ok', nowMs, ref: b.ref, why: 'covered', eventSource });
    out.skipped.push({ ref: b.ref, bookingId: b.id, why: closed ? 'covered' : 'already_approved', closed, amountCents: waitingOk.amount_cents, need, onItsWayAt });
    return 0;
  }
  // The booking as it is now, right before anything is written or asked.
  const last = await freshTopupReach(sb, b.id, { auto: false });
  if (last.stop) {
    out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'not_fundable_now', hold: last.stop.why, error: last.stop.error, close: last.stop.close });
    return 0;
  }
  const stored = Number(waitingOk.amount_cents) || 0;
  // The claim is the owner's OK for at most the amount approved.
  const claimCents = Math.min(amount, stored);
  // Its key has never reached Stripe, so it names the bank allowed now
  // (written before bank pulls, or for another bank: setUnsentKey).
  const key = topupIdempotencyKey(waitingOk.booking_id, waitingOk.seq, bank.paymentMethodId);
  const patch = {
    status: 'requested',
    approved_by: String(target.actor || 'owner').slice(0, 200),
    approved_at: isoAt(nowMs),
    updated_at: isoAt(nowMs),
    ...(claimCents !== stored ? setUnsentAmount(waitingOk, claimCents) : {}),
    ...(key !== waitingOk.idempotency_key ? setUnsentKey(waitingOk, key) : {}),
  };
  const { data: claimed, error } = await sb.from('easer_pay_funding')
    .update(patch)
    .eq('id', waitingOk.id)
    .eq('status', 'needs_owner_ok')
    .is('stripe_topup_id', null)
    .select('id');
  if (error) throw Object.assign(new Error(error.message || 'funding row write failed'), { cause: error });
  if (!claimed?.length) { out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'already_approved' }); return 0; }
  const claimedRow = { ...waitingOk, ...patch, amount_cents: claimCents };
  const sent = amount > stored
    ? await raiseApprovedRow(sb, claimedRow, amount, { nowMs, cfg })
    : { cents: claimCents, weekCents: null };
  const send = sent.cents;
  const remainingCents = Math.max(0, amount - send);
  const entry = {
    ref: b.ref, bookingId: b.id, amountCents: send, storedCents: stored, needCents: amount, need, remainingCents,
    // Whether the rest, asked once this arrives, is within the caps.
    remainderOverCap: remainingCents > 0 ? topupOverCap(remainingCents, sent.weekCents ?? ((Number(weekCents) || 0) + send), cfg) : null,
    seq: waitingOk.seq, idempotencyKey: claimedRow.idempotency_key,
  };
  const created = await createTopupForRow(sb, stripe, { ...claimedRow, amount_cents: send }, { ref: b.ref, nowMs, eventSource });
  if (created.status === 'refused') { out.refused.push({ ...entry, error: created.error, code: created.code, bankReason: created.bankReason || null }); return 0; }
  if (created.ok) { out.created.push({ ...entry, topupId: created.topupId, status: created.status, onItsWay: created.onItsWay }); return send; }
  out.skipped.push({ ...entry, why: 'stripe_no_answer', error: created.error });
  return send;
}

/**
 * Mirror every open top-up from Stripe (Rule 5: Stripe is the truth), retry a
 * request Stripe never answered (same key), and close rows whose booking no
 * longer needs them. A request Stripe never answered is sent again under its
 * own key only while bank transfers are on, the floor is active and the payout
 * still qualifies (topupReach, the photo rule included). Otherwise Stripe's
 * own list says what happened: a top-up made under its key is recorded with
 * Stripe's status; none (the list read in full) closes the row as not needed;
 * an unreadable list leaves it for the next run, in `unchecked`. A row waiting
 * for the owner's OK whose payout no longer needs it (waitingOkNoLongerNeeded)
 * is closed as not needed, with an audit row. A top-up whose money already
 * arrived (used, or closed as not needed after it moved: it holds a top-up id)
 * is read again for 30 days, so a bank return is recorded as reversed, with
 * an audit row, and the planner does not ask again by itself.
 * Returns { ok, updated, reversed, unchecked, error }.
 */
export async function syncTopups(sb, stripe, { now, enabled, floorActive } = {}) {
  const nowMs = toMs(now);
  const out = { ok: true, updated: [], reversed: [], unchecked: [], error: null };
  try {
    const { data, error } = await sb.from('easer_pay_funding')
      .select(FUNDING_HISTORY_SELECT)
      .in('status', OPEN_FUNDING_STATUSES)
      .order('created_at', { ascending: true })
      .limit(200);
    if (error) throw Object.assign(new Error(error.message), { cause: error });
    // Resolved, but its money moved (it holds a top-up id): read again for 30
    // days, so a bank return is recorded whatever the row says. One that paid
    // the Easer (used), and one closed as not needed after it arrived (its
    // payout was paused, refunded or paid another way).
    const { data: moved, error: movedErr } = await sb.from('easer_pay_funding')
      .select(FUNDING_HISTORY_SELECT)
      .in('status', ['used', 'not_needed'])
      .not('stripe_topup_id', 'is', null)
      .gte('updated_at', isoAt(nowMs - 30 * DAY_MS))
      .order('created_at', { ascending: false })
      .limit(200);
    if (movedErr) throw Object.assign(new Error(movedErr.message), { cause: movedErr });
    const rows = [...(data || []), ...(moved || [])];
    if (!rows.length) return out;

    const ids = [...new Set(rows.map(r => r.booking_id))];
    const { data: bookings, error: bErr } = await sb.from('bookings')
      .select(TOPUP_BOOKING_SELECT)
      .in('id', ids);
    if (bErr) throw Object.assign(new Error(bErr.message), { cause: bErr });
    const byId = new Map((bookings || []).map(b => [b.id, b]));

    // Read only when a request Stripe never answered needs them.
    let gate = null;
    const resendGate = async () => {
      if (!gate) {
        const on = enabled == null ? autoTopupEnabled() : Boolean(enabled);
        gate = { enabled: on, floorActive: on && (floorActive == null ? await heldPayFloorActive(sb) : Boolean(floorActive)) };
      }
      return gate;
    };
    let evidence = null;
    const reachOf = async (b) => {
      if (!evidence) {
        evidence = await loadEvidenceVerdicts(sb, rows
          .filter(r => r.status === 'requested' && !r.stripe_topup_id)
          .map(r => byId.get(r.booking_id))
          .filter(Boolean));
      }
      return topupReach(b, evidence.get(b?.id));
    };
    let listed = null;

    for (const row of rows) {
      const booking = byId.get(row.booking_id) || null;
      const ref = booking?.ref || row.booking_id;
      if (row.status === 'needs_owner_ok') {
        // Never sent (its key has not reached Stripe): closed once its payout
        // is paid, no longer owed, or its customer money is gone.
        const why = row.stripe_topup_id ? null : waitingOkNoLongerNeeded(booking);
        if (why && await closeUnsentRow(sb, row, { fromStatus: 'needs_owner_ok', nowMs, ref, why, eventSource: 'cron_held_pay_floor' })) {
          out.updated.push({ ref, from: 'needs_owner_ok', status: 'not_needed', why });
        }
        continue;
      }
      if (!row.stripe_topup_id) {
        if (row.status !== 'requested') continue;
        const g = await resendGate();
        const reach = booking ? await reachOf(booking) : null;
        const plan = unansweredRequestPlan(row, { nowMs, qualifies: g.enabled && g.floorActive && Boolean(reach?.owner) });
        // Its writer may still be sending it: the next run reads it.
        if (plan === 'wait') continue;
        if (plan === 'resend') {
          // Within Stripe's 24h key window: the same key returns the same
          // top-up if one was made.
          const retried = await createTopupForRow(sb, stripe, row, { ref, nowMs });
          out.updated.push({ ref, from: 'requested', status: retried.status, resent: true, ...(retried.ok ? {} : { error: retried.error }) });
          continue;
        }
        if (plan === 'expire') {
          // Whether Stripe made it is not known: the next run, or Try again
          // now, reads Stripe's list and adopts it before any new key.
          await sb.from('easer_pay_funding').update({
            status: 'failed', failure_message: 'Stripe did not answer the request within 23 hours', updated_at: isoAt(nowMs), resolved_at: isoAt(nowMs),
          }).eq('id', row.id).eq('status', 'requested');
          out.updated.push({ ref, from: 'requested', status: 'failed', error: 'Stripe did not answer the request within 23 hours' });
          continue;
        }
        // Not sent again: Stripe's own list says whether the key made one.
        if (!listed) listed = await listRecentStripeTopups(stripe, { now: nowMs });
        if (!listed.ok) {
          out.unchecked.push({ ref, bookingId: row.booking_id, seq: row.seq, error: listed.error });
          continue;
        }
        const made = listed.topups.find(t => String(t?.metadata?.bookingId || '') === String(row.booking_id)
          && String(t?.metadata?.seq ?? '') === String(row.seq));
        if (made) {
          const adopted = await adoptStripeTopup(sb, made, [row], { ref, nowMs, eventSource: 'cron_held_pay_floor' });
          out.updated.push({ ref, from: 'requested', status: adopted.adopted ? adopted.row.status : 'requested', adopted: adopted.adopted, topupId: made.id });
          continue;
        }
        const why = !g.enabled ? 'topups_off'
          : !g.floorActive ? 'floor_not_active'
            : !booking ? 'booking_missing'
              : (reach?.hold || (reach?.owed ? 'not_waiting' : 'not_owed'));
        if (await closeUnsentRow(sb, row, { fromStatus: 'requested', nowMs, ref, why, eventSource: 'cron_held_pay_floor' })) {
          out.updated.push({ ref, from: 'requested', status: 'not_needed', why });
        }
        continue;
      }

      let topup;
      try {
        topup = await stripe.topups.retrieve(row.stripe_topup_id);
      } catch (err) {
        out.ok = false;
        out.error = err?.message || String(err);
        continue;
      }
      const fields = topupFields(topup);
      let next = fields.status;
      const transferred = Boolean(booking?.stripe_transfer_id);
      if (row.status === 'used' || row.status === 'not_needed') {
        // Resolved: only a bank return changes it.
        if (next !== 'reversed') continue;
      } else if (next === 'succeeded' && transferred) {
        next = 'used';
      } else if (next === 'succeeded') {
        // Closed only once Stripe says the money arrived. A pending top-up
        // stays pending (Stripe's state), stays open so the booking is never
        // funded twice, and keeps counting as covered and toward the cap.
        const noLongerNeeded = !booking
          || isPayoutPaused(booking)
          || booking.payout_status !== 'pending'
          || !connectPaymentReleasable(booking);
        if (noLongerNeeded) next = 'not_needed';
      }
      if (next === row.status && fields.expected_available_at == null) continue;
      const patch = {
        status: next,
        expected_available_at: fields.expected_available_at,
        failure_code: fields.failure_code,
        failure_message: fields.failure_message,
        updated_at: isoAt(nowMs),
      };
      if (['used', 'failed', 'canceled', 'reversed', 'not_needed'].includes(next)) patch.resolved_at = isoAt(nowMs);
      if (next !== row.status || fields.expected_available_at) {
        await sb.from('easer_pay_funding').update(patch).eq('id', row.id);
        if (next !== row.status) out.updated.push({ ref, from: row.status, status: next, ...(next === 'failed' ? { error: fields.failure_message || fields.failure_code || null } : {}) });
      }
      if (next === 'reversed') {
        out.reversed.push({ ref, bookingId: row.booking_id, amountCents: row.amount_cents, afterUse: row.status === 'used' });
        await writeFinancialAudit(sb, {
          eventType: 'easer_pay_topup_reversed', eventSource: 'cron_held_pay_floor',
          bookingId: row.booking_id, idempotencyKey: `${row.idempotency_key}-reversed`, status: 'failed',
          metadata: { ref, amount: row.amount_cents, topupId: row.stripe_topup_id, afterUse: row.status === 'used', previousStatus: row.status },
          error: `Top-up ${row.stripe_topup_id} for ${ref} was reversed by the bank.`,
        });
      } else if (next === 'failed' && row.status !== 'failed') {
        await writeFinancialAudit(sb, {
          eventType: 'easer_pay_topup_failed', eventSource: 'cron_held_pay_floor',
          bookingId: row.booking_id, idempotencyKey: `${row.idempotency_key}-failed`, status: 'failed',
          metadata: { ref, amount: row.amount_cents, topupId: row.stripe_topup_id, code: fields.failure_code },
          error: fields.failure_message || 'Stripe reported the top-up failed',
        });
      }
    }
    return out;
  } catch (err) {
    return { ...out, ok: false, error: isSchemaMissingError(err.cause) ? 'Migration 141 is not applied' : (err?.message || String(err)) };
  }
}

const NOTHING_TO_TRY_AGAIN = 'There is no refused, failed or arrived bank transfer to try again on this booking.';
const FLOOR_NOT_ACTIVE_REFUSAL = 'Nothing was moved. Stripe is not keeping Easer pay back from your bank deposits yet: HELD_PAY_FLOOR_ENABLED is off, or the last minimum balance write did not go through. Live Ops shows which.';
const NO_LONGER_NEEDED = 'This payout no longer needs a bank transfer.';

/**
 * Why the owner's Approve or Try again now cannot move money for this payout,
 * or null when it can (topupReach). close: the row waiting for the owner's OK
 * is closed as not needed (the payout is paid, or another hold keeps it). Not
 * closed: a photo check that failed, and a hold that passes by itself within
 * the hour (PASSING_HOLD_REASONS: release-payouts' transfer lock).
 */
function ownerTopupRefusal(b, evidence) {
  const reach = topupReach(b, evidence);
  if (reach.owner) return null;
  if (reach.hold) {
    const keep = (reach.hold === 'evidence' && evidence?.error) || PASSING_HOLD_REASONS.includes(reach.hold);
    return { error: heldRefusal(reach.label), close: !keep, why: reach.hold };
  }
  if (reach.owed && reach.label) return { error: heldRefusal(reach.label), close: false, why: 'not_waiting' };
  return { error: NO_LONGER_NEEDED, close: true, why: reach.owed ? 'not_waiting' : 'not_owed' };
}

const BOOKING_RECHECK_FAILED = 'Nothing was moved. The booking could not be checked again just now. Try again in a minute.';

/** One booking as the planner reads it, with its photo verdict. Throws when unreadable. */
async function readTopupBooking(sb, bookingId) {
  const { data, error } = await sb.from('bookings').select(TOPUP_BOOKING_SELECT).eq('id', bookingId).maybeSingle();
  if (error) throw Object.assign(new Error(error.message || 'booking unreadable'), { cause: error });
  const evidence = data && data.status !== 'cancelled' && data.evidence_requested_at ? await evidenceHoldActive(sb, data) : null;
  return { booking: data || null, evidence };
}

/**
 * The booking read again right before a bank transfer is written or asked
 * for, and whether it may still be funded: auto, the hourly run's reach;
 * otherwise the owner's (topupReach). release-payouts may have paid it, taken
 * its transfer lock or found the Easer's account not ready since it was read,
 * and the owner's Approve and Try again now take no booking lock. Returns
 * { booking, evidence, stop }: stop is null, or ownerTopupRefusal's answer
 * ({ error, close, why }). A booking that cannot be read is never funded.
 */
async function freshTopupReach(sb, bookingId, { auto }) {
  let read;
  try {
    read = await readTopupBooking(sb, bookingId);
  } catch (err) {
    console.error('[easer-pay-in-stripe] booking could not be read again before a bank transfer:', bookingId, err?.message || err);
    return { booking: null, evidence: null, stop: { error: BOOKING_RECHECK_FAILED, close: false, why: 'unchecked' } };
  }
  const reach = topupReach(read.booking, read.evidence);
  if (auto ? reach.auto : reach.owner) return { ...read, stop: null };
  const stop = ownerTopupRefusal(read.booking, read.evidence)
    || { error: heldRefusal(reach.label || OWED_REASON_LABELS.connect_not_ready), close: false, why: 'connect_not_ready' };
  return { ...read, stop };
}

/**
 * The owner's OK for a top-up over a cap. It runs the planner's own pre-pass
 * first: Stripe's top-up list is read (unreadable: nothing is moved), a top-up
 * Stripe already made for the booking is adopted, and the need is worked out
 * again with the same FIFO coverage. Nothing needed: the row is closed and
 * nothing moves. Otherwise it sends what the payout needs now
 * (approvedSendCents); the answer says what was sent and what is still
 * needed. Refused, with the reason, while automatic bank transfers are off or
 * the floor is not active. Returns { ok, status, message, topupId } or
 * { ok: false, status?, error, message? }.
 */
export async function approveTopup(sb, stripe, bookingId, actor, { now, floorActive, enabled, balance, config, source } = {}) {
  const nowMs = toMs(now);
  const cfg = { ...autoTopupConfig(), ...(config || {}) };
  if (!(enabled == null ? cfg.enabled : Boolean(enabled))) return { ok: false, error: TOPUPS_OFF_REFUSAL };
  const floorOk = floorActive == null ? await heldPayFloorActive(sb) : Boolean(floorActive);
  if (!floorOk) {
    return { ok: false, error: FLOOR_NOT_ACTIVE_REFUSAL };
  }
  const { data: row, error } = await sb.from('easer_pay_funding')
    .select(FUNDING_HISTORY_SELECT)
    .eq('booking_id', bookingId)
    .eq('status', 'needs_owner_ok')
    .maybeSingle();
  if (error) return { ok: false, error: isSchemaMissingError(error) ? 'Migration 141 is not applied' : (error.message || String(error)) };
  if (!row) return { ok: false, error: 'There is no bank transfer waiting for your OK on this booking.' };

  const { data: booking, error: bErr } = await sb.from('bookings')
    .select(TOPUP_BOOKING_SELECT)
    .eq('id', bookingId)
    .maybeSingle();
  if (bErr || !booking) return { ok: false, error: bErr?.message || 'Booking not found' };
  const evidence = await evidenceHoldActive(sb, booking);
  // A payout that cannot be funded: the owner reads why, and a row it no
  // longer needs is closed (a hold that passes by itself keeps it).
  const refuse = async ({ error: reason, close, why }) => {
    if (close) {
      try {
        await closeUnsentRow(sb, row, { fromStatus: 'needs_owner_ok', nowMs, ref: booking.ref, why, eventSource: 'owner_dashboard' });
      } catch (err) {
        console.error('[easer-pay-in-stripe] approve: could not close the row', booking.ref, err?.message || err);
      }
    }
    return { ok: false, error: reason };
  };
  const refusal = ownerTopupRefusal(booking, evidence);
  if (refusal) return refuse(refusal);

  const plan = await runTopupPlanner(sb, stripe, {
    nowMs, cfg, balance, floorActive: true, eventSource: 'owner_dashboard', source,
    target: { bookingId, actor, mode: 'approve', booking },
  });
  if (!plan.ok) return { ok: false, error: plan.error };
  const who = booking.assembler_name || 'The Easer';
  const reach = topupReach(booking, evidence);
  const created = plan.created[0];
  if (created) {
    const said = createdTopupWords(created, booking, reach);
    return said.ok
      ? { ok: true, status: created.status, topupId: created.topupId, sentCents: created.amountCents, remainingCents: created.remainingCents, message: said.message }
      : { ok: false, status: created.status, topupId: created.topupId, error: said.message };
  }
  const refused = plan.refused[0];
  if (refused) {
    return { ok: false, status: 'refused', error: refusedTopupWords(refused, { nowMs, cfg, weekCents: plan.weekCents }) };
  }
  const skipped = plan.skipped[0];
  if (!skipped) return { ok: false, error: NO_LONGER_NEEDED };
  if (skipped.why === 'not_fundable_now') return refuse({ error: skipped.error, close: skipped.close, why: skipped.hold });
  if (skipped.why === 'stripe_no_answer') {
    return { ok: false, status: 'requested', error: skipped.error, ambiguous: true, message: requestNotAnsweredWords(skipped.amountCents, nowMs) };
  }
  // Stripe's money covers it: the row is closed, or, while Stripe may not
  // pull from the bank, left for the next run (nothing is written then).
  if (skipped.why === 'covered') {
    const clause = easerPaidClause(booking, reach, paidStage(skipped.need));
    const message = `Nothing was moved. ${coveredSentence(skipped.need, skipped.onItsWayAt)}${clause ? ` ${clause}` : ''}`;
    return { ok: true, status: skipped.closed ? 'not_needed' : 'covered', message };
  }
  if (skipped.why === 'adopted') return adoptedTopupResult(skipped, booking, reach);
  if (skipped.why === 'bank_pulls_needed' || skipped.why === 'bank_pulls_unchecked') {
    return { ok: false, status: 'skipped', bankPulls: true, error: bankPullsRefusal(plan.bankPulls?.source || { state: skipped.why === 'bank_pulls_unchecked' ? 'unchecked' : 'none' }) };
  }
  const SKIPPED = {
    already_approved: 'This transfer was already approved.',
    no_waiting_row: 'There is no bank transfer waiting for your OK on this booking.',
    floor_not_active: FLOOR_NOT_ACTIVE_REFUSAL,
    stripe_unreadable: STRIPE_UNREADABLE_REFUSAL,
    balance_unreadable: BALANCE_UNREADABLE_REFUSAL,
  };
  return { ok: false, status: 'skipped', error: SKIPPED[skipped.why] || `Nothing was moved: ${String(skipped.why).replace(/_/g, ' ')}.` };
}

/**
 * What happens to the rest of a payout a bank transfer did not cover, read
 * with the planner's rules: asked once this one arrives (no request is in
 * flight then), within the caps by itself and over a cap with the owner's OK.
 * An Easer whose account is not ready is not looked at by the hourly run until
 * it is ready.
 */
function restWords(b, reach, overCap) {
  const who = b?.assembler_name || 'the Easer';
  if (reach?.accountNotReady) return `The rest is asked for once ${who}'s payout account is ready.`;
  if (overCap === false) return 'Once this arrives, we ask your bank for the rest.';
  return 'Once this arrives, the rest comes to Live Ops for your OK.';
}

/**
 * " (first asked as $X)" when a bank transfer waiting for the owner's OK
 * moves, or would move, another amount than it was first asked for (the
 * payout's need changed since: approvedSendCents). One wording for the alert,
 * the booking line and Approve's answer.
 */
function firstAskedNote(sendCents, storedCents) {
  const stored = Number(storedCents);
  return Number.isFinite(stored) && stored > 0 && stored !== Number(sendCents) ? ` (first asked as ${money(stored)})` : '';
}

/**
 * What the owner is told when Stripe answered a new top-up (Approve, Try again
 * now): exactly what was asked, what is still needed, and when the Easer is
 * paid (easerPaidClause). Stripe can answer failed or canceled at once: then
 * no money moved (Article 16). entry: the planner's { status, amountCents,
 * storedCents?, needCents, need, remainingCents, remainderOverCap, onItsWay }.
 */
function createdTopupWords(entry, b, reach) {
  const amt = money(entry.amountCents);
  if (!['pending', 'succeeded'].includes(entry.status)) {
    return { ok: false, message: `Stripe did not move ${amt} from your bank. Stripe's answer: ${FUNDING_STATUS_LABELS[entry.status] || entry.status}. Live Ops shows it.` };
  }
  const asked = firstAskedNote(entry.amountCents, entry.storedCents);
  const what = entry.status === 'succeeded' ? `Stripe received ${amt} from your bank${asked}.` : `Stripe is moving ${amt} from your bank${asked}.`;
  const remaining = Math.max(0, Number(entry.remainingCents) || 0);
  const rest = remaining > 0 ? ` That leaves ${money(remaining)} still needed. ${restWords(b, reach, entry.remainderOverCap)}` : '';
  const stage = remaining > 0 ? 'short' : (entry.onItsWay || Number(entry.need?.fromOnItsWayCents) > 0 ? 'arrives' : 'now');
  const clause = easerPaidClause(b, reach, stage);
  return { ok: true, message: `${what}${rest}${clause ? ` ${clause}` : ''}` };
}

/** A top-up Stripe already had for the booking, recorded now. */
function adoptedTopupResult(skipped, b, reach) {
  const amt = money(skipped.amountCents);
  const what = skipped.status === 'succeeded'
    ? `Stripe had already received ${amt} from your bank for this payout.`
    : `Stripe is already moving ${amt} from your bank for this payout.`;
  const clause = easerPaidClause(b, reach, paidStage(skipped.need));
  return { ok: true, status: skipped.status, adopted: true, message: `${what} It is recorded now and nothing new was asked.${clause ? ` ${clause}` : ''}` };
}

/**
 * The owner's sentence for a top-up Stripe just refused (Try again now,
 * Approve): the cause in the owner's words, the step and when we ask again.
 * A reused-key refusal is worded as unknown: the first request may have moved
 * money. refused: the planner's entry { amountCents, needCents, error, code }.
 */
function refusedTopupWords(refused, { nowMs, cfg, weekCents, ref = null }) {
  const row = { status: 'refused', amount_cents: refused.amountCents, failure_message: refused.error, failure_code: refused.code || null, resolved_at: isoAt(nowMs) };
  // A refusal only the owner fixes: the bank needs their OK again, whatever
  // the stored state says until the next read.
  const bankReason = refused.bankReason || topupBankReason(row);
  const bankPulls = bankReason ? { state: 'needs_owner', reason: bankReason } : null;
  // The next run asks for what the payout needs, as the planner worked it out.
  const next = topupNextSentence(row, {
    now: nowMs, topupEnabled: true, floorActive: true, retryHours: cfg.retryHours,
    maxCents: cfg.maxCents, weeklyMaxCents: cfg.weeklyMaxCents, weekCents,
    needCents: refused.needCents ?? refused.amountCents, bankPulls,
  });
  const reason = bankPulls ? null : topupFailureReason(row.failure_message, row.failure_code);
  const what = topupOutcomeUnknown(row)
    ? unknownOutcomeWords(row, money(row.amount_cents), ref)
    : `Stripe did not move ${money(row.amount_cents)} from your bank${ref ? ` for ${ref}` : ''}${reason ? `: ${reason}` : ''}.`;
  return `${what}${next ? ` ${next}` : ''}`;
}

/**
 * The owner's Try again now, for a booking whose latest bank transfer moved no
 * money (Stripe refused it, or it failed, was canceled or was returned), or
 * arrived while the payout is still short (the same rule as the hourly run,
 * ASK_AGAIN_AFTER_STATUSES). The
 * planner reads Stripe's own top-up list first: one Stripe already made for
 * this booking is adopted and nothing new is asked. Otherwise it works out the
 * amount exactly as the hourly run would and makes a new row under a new key;
 * over a cap that row waits for Approve bank transfer. Like every top-up it
 * needs bank transfers on and the floor active. When Stripe's money already
 * pays the payout nothing is asked, and that is an answer (ok, status
 * 'covered', which money covers it), as Approve gives it.
 * Returns { ok, status, message } or { ok: false, status?, error, message? }.
 */
export async function retryTopup(sb, stripe, bookingId, actor, { now, floorActive, balance, enabled, config, source } = {}) {
  const nowMs = toMs(now);
  const cfg = { ...autoTopupConfig(), ...(config || {}) };
  if (!(enabled == null ? cfg.enabled : Boolean(enabled))) return { ok: false, error: TOPUPS_OFF_REFUSAL };
  const floorOk = floorActive == null ? await heldPayFloorActive(sb) : Boolean(floorActive);
  if (!floorOk) return { ok: false, error: FLOOR_NOT_ACTIVE_REFUSAL };

  const unreadable = (err) => ({ ok: false, error: isSchemaMissingError(err) ? 'Migration 141 is not applied' : (err.message || String(err)) });
  const { data: booking, error: bErr } = await sb.from('bookings').select(TOPUP_BOOKING_SELECT).eq('id', bookingId).maybeSingle();
  if (bErr) return unreadable(bErr);
  if (!booking) return { ok: false, error: 'Booking not found' };
  if (isPayoutPaused(booking)) return { ok: false, error: 'Nothing was moved. This payout is paused; resume it from the booking first.' };
  const evidence = await evidenceHoldActive(sb, booking);
  const refusal = ownerTopupRefusal(booking, evidence);
  if (refusal) return { ok: false, error: refusal.error };

  const { data: history, error: hErr } = await sb.from('easer_pay_funding')
    .select(FUNDING_HISTORY_SELECT)
    .eq('booking_id', bookingId);
  if (hErr) return unreadable(hErr);
  const before = topupRetryState(history, { now: nowMs, retryHours: cfg.retryHours });
  if (before.state === 'open') {
    const open = (history || []).find(r => IN_FLIGHT_FUNDING_STATUSES.includes(r.status));
    return { ok: false, error: open?.status === 'needs_owner_ok'
      ? 'A bank transfer for this payout already waits for your OK. Press Approve bank transfer in Live Ops.'
      : `A bank transfer for this payout is already open (${FUNDING_STATUS_LABELS[open?.status] || 'open'}). Nothing else was moved.` };
  }
  // The same rule as the hourly run (H2): after one that moved no money, or
  // after one that arrived while the payout is still short.
  if (!before.latest || !ASK_AGAIN_AFTER_STATUSES.includes(before.latest.status)) {
    return { ok: false, error: NOTHING_TO_TRY_AGAIN };
  }

  const plan = await runTopupPlanner(sb, stripe, {
    nowMs, cfg, balance, floorActive: true, eventSource: 'owner_dashboard', source,
    target: { bookingId, actor, mode: 'retry', booking },
  });
  if (!plan.ok) return { ok: false, error: plan.error };
  const reach = topupReach(booking, evidence);
  // A new row exists: record who asked, what it replaced and what Stripe said.
  // The audit status is the outcome: failed when nothing moved or Stripe did
  // not answer, processed otherwise.
  const record = (entry, outcome) => writeFinancialAudit(sb, {
    eventType: 'easer_pay_topup_retry_requested', eventSource: 'owner_dashboard',
    bookingId, idempotencyKey: `${entry.idempotencyKey}-retry-requested`,
    status: ['refused', 'no_answer', 'failed', 'canceled', 'reversed'].includes(outcome) ? 'failed' : 'processed',
    metadata: {
      ref: booking.ref, seq: entry.seq, amount: entry.amountCents, outcome,
      previousSeq: before.latest.seq, previousStatus: before.latest.status, actor: String(actor || 'owner').slice(0, 200),
    },
  });

  const created = plan.created[0];
  if (created) {
    await record(created, created.status);
    const said = createdTopupWords(created, booking, reach);
    return said.ok
      ? { ok: true, status: created.status, message: said.message }
      : { ok: false, status: created.status, error: said.message };
  }
  const waiting = plan.needsOk[0];
  if (waiting) {
    await record(waiting, 'needs_owner_ok');
    return { ok: true, status: 'needs_owner_ok', message: `${money(waiting.amountCents)} is over the bank-transfer limit, so it now waits for your OK. Press Approve bank transfer in Live Ops.` };
  }
  const refused = plan.refused[0];
  if (refused) {
    await record(refused, 'refused');
    return { ok: false, status: 'refused', error: refusedTopupWords(refused, { nowMs, cfg, weekCents: plan.weekCents }) };
  }
  const skipped = plan.skipped[0];
  if (!skipped) return { ok: false, error: NO_LONGER_NEEDED };
  // Paid, locked or held since the owner's check: nothing was written or asked.
  if (skipped.why === 'not_fundable_now') return { ok: false, error: skipped.error };
  if (skipped.why === 'stripe_no_answer') {
    await record(skipped, 'no_answer');
    return { ok: false, status: 'requested', error: skipped.error, ambiguous: true, message: requestNotAnsweredWords(skipped.amountCents, nowMs) };
  }
  // Stripe already had a top-up for this booking that was never recorded.
  if (skipped.why === 'adopted') return adoptedTopupResult(skipped, booking, reach);
  // Stripe may not pull from the bank: nothing was written or asked.
  if (skipped.why === 'bank_pulls_needed' || skipped.why === 'bank_pulls_unchecked') {
    return { ok: false, status: 'skipped', bankPulls: true, error: bankPullsRefusal(plan.bankPulls?.source || { state: skipped.why === 'bank_pulls_unchecked' ? 'unchecked' : 'none' }) };
  }
  // Stripe's money already pays it: an answer, not a refusal (as Approve says it).
  if (skipped.why === 'covered') {
    const clause = easerPaidClause(booking, reach, paidStage(skipped.need));
    return { ok: true, status: 'covered', message: `Nothing was moved. ${coveredSentence(skipped.need, skipped.onItsWayAt)}${clause ? ` ${clause}` : ''}` };
  }
  const SKIPPED = {
    raced: 'Another bank transfer for this payout was just requested. Nothing else was moved.',
    needs_migration_142: `Nothing was moved. Asking for the rest of a payout after a bank transfer arrived needs migration 142 (api/migrations/142_easer_pay_funding_in_flight_unique.sql).`,
    too_soon: `Nothing was moved. A bank transfer starts once a payout has waited ${cfg.afterHours} hours.`,
    open: 'A bank transfer for this payout is already open. Nothing else was moved.',
    not_retriable: NOTHING_TO_TRY_AGAIN,
    floor_not_active: FLOOR_NOT_ACTIVE_REFUSAL,
    stripe_unreadable: STRIPE_UNREADABLE_REFUSAL,
    balance_unreadable: BALANCE_UNREADABLE_REFUSAL,
    stripe_topup_found: `Nothing new was asked. Stripe already has a bank transfer for this booking${skipped.topupId ? ` (${skipped.topupId})` : ''}.`,
  };
  return { ok: false, status: 'skipped', error: SKIPPED[skipped.why] || `Nothing was moved: ${String(skipped.why).replace(/_/g, ' ')}.` };
}

// ── 5b. Allow bank pulls (the owner's press) ──────────────────────────────

const TOPUPS_OFF_BANK_REFUSAL = 'Nothing was changed. Automatic bank transfers are off (EASER_PAY_AUTO_TOPUP_ENABLED).';

/** "A", "A and B", "A, B and C". */
function listOfRefs(refs) {
  const list = [...new Set((refs || []).filter(Boolean))];
  return list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : (list[0] || '');
}

/**
 * The bookings waiting on a bank pull that the planner's pass did not answer
 * for: an Easer account not ready (loadPlannerPayouts leaves it out), whose
 * latest bank transfer Stripe refused for a reason only the owner fixes, or
 * that has a transfer waiting for the owner's OK (Approve bank transfer).
 * Read-only. reached: the booking ids the planner's pass answered for.
 * Returns [{ bookingId, rows, waitsForOk }] (rows: the booking's whole
 * history). Throws when the rows cannot be read.
 */
async function waitingOutsidePlanner(sb, reached) {
  const { data, error } = await sb.from('easer_pay_funding')
    .select(FUNDING_HISTORY_SELECT)
    .in('status', ['refused', 'needs_owner_ok'])
    .order('created_at', { ascending: false })
    .limit(100);
  if (error) throw Object.assign(new Error(error.message || 'funding rows unreadable'), { cause: error });
  const ids = [...new Set((data || []).filter(r => r.status === 'needs_owner_ok' || topupBankReason(r)).map(r => r.booking_id))]
    .filter(id => !reached.has(id));
  const out = [];
  for (const bookingId of ids) {
    const { data: rows, error: rErr } = await sb.from('easer_pay_funding').select(FUNDING_HISTORY_SELECT).eq('booking_id', bookingId);
    if (rErr) throw Object.assign(new Error(rErr.message || 'funding rows unreadable'), { cause: rErr });
    const latest = latestFundingRow(rows || []);
    if ((rows || []).some(r => r.status === 'needs_owner_ok')) out.push({ bookingId, rows: rows || [], waitsForOk: true });
    else if (latest && topupBankReason(latest)) out.push({ bookingId, rows: rows || [], waitsForOk: false });
  }
  return out;
}

/**
 * Right after Stripe may pull from the bank: the payouts waiting for it are
 * asked for at once, the way the hourly run and Try again now ask (the same
 * planner, caps, coverage, holds and floor). Nothing is asked while the floor
 * is not active (heldPayFloorActive, read once here and handed to both): money
 * moved from the bank then could go straight back in Stripe's next deposit.
 * First the hourly run's own pass, then Try again now for a payout it does
 * not reach (an Easer account not ready) whose latest bank transfer was
 * refused for a reason the owner's OK just cleared (topupRetryState 'due').
 * A payout the hourly run would not ask for by itself (topupRetryState
 * 'owner': a bank return, a failure) is never pulled here; it is named with
 * its own button, as is one waiting for Approve bank transfer (inside the
 * hourly run's list or outside it: waitingOutsidePlanner).
 * source: the usable bank. Returns { ok, lines, created, needsOk, refused,
 * unanswered, covered }: lines are the owner's sentences; covered counts the
 * payouts Stripe's money already pays (nothing moved, never created).
 */
async function fundAfterBankPulls(sb, stripe, { nowMs, cfg, source, actor }) {
  const out = { ok: true, lines: [], created: 0, needsOk: 0, refused: 0, unanswered: 0, covered: 0 };
  // The pass asked nothing: the hourly run asks next.
  const notAskedLine = at => `Waiting Easer pay could not be asked for just now; we ask at ${ownerRunTime(nextFloorRunAt(at))}.`;
  const floorActive = await heldPayFloorActive(sb);
  const plan = await runTopupPlanner(sb, stripe, { nowMs, cfg, source, floorActive, eventSource: 'owner_dashboard' });
  if (!plan.ok) {
    console.error('[easer-pay-in-stripe] allow bank pulls: the waiting payouts could not be asked for:', plan.error);
    out.ok = false;
    out.lines.push(notAskedLine(nowMs));
    return out;
  }
  const reached = new Set([...plan.created, ...plan.needsOk, ...plan.refused, ...plan.skipped].map(e => e.bookingId).filter(Boolean));
  let outside = [];
  try {
    outside = await waitingOutsidePlanner(sb, reached);
  } catch (err) {
    console.error('[easer-pay-in-stripe] allow bank pulls: payouts outside the hourly run could not be read:', err?.message || err);
  }
  if (!floorActive) {
    // Said only when a payout waits for it.
    if (plan.skipped.length || outside.length) out.lines.push(FLOOR_WAIT_SENTENCE);
    return out;
  }
  // Stripe's top-up list or balance could not be read: the pass asked nothing.
  if (plan.skipped.some(k => k.why === 'stripe_unreadable' || k.why === 'balance_unreadable')) {
    out.ok = false;
    out.lines.push(notAskedLine(nowMs));
  }
  // The owner's own buttons for payouts this press does not ask for.
  const approveRefs = plan.skipped.filter(k => k.why === 'open' && k.waitsForOk).map(k => k.ref);
  const retryRefs = plan.skipped.filter(k => k.why === 'not_retried').map(k => k.ref);
  for (const c of plan.created) {
    out.created += 1;
    out.lines.push(c.status === 'succeeded'
      ? `Stripe received ${money(c.amountCents)} from your bank for ${c.ref}.`
      : `Stripe is moving ${money(c.amountCents)} from your bank for ${c.ref}.`);
  }
  for (const w of plan.needsOk) {
    out.needsOk += 1;
    out.lines.push(`${money(w.amountCents)} for ${w.ref} is over the bank-transfer limit and waits for your OK in Live Ops.`);
  }
  for (const r of plan.refused) {
    out.refused += 1;
    out.lines.push(refusedTopupWords(r, { nowMs, cfg, weekCents: plan.weekCents, ref: r.ref }));
  }
  for (const k of plan.skipped.filter(x => x.why === 'stripe_no_answer')) {
    out.unanswered += 1;
    out.lines.push(`Stripe has not answered the request to move ${money(k.amountCents)} for ${k.ref} yet. We send the same request again at ${ownerRunTime(syncRunFor(nowMs, nowMs))}.`);
  }
  // Payouts the hourly run does not reach (an Easer account not ready) whose
  // latest bank transfer the owner's OK just cleared: Try again now's path.
  // Only 'due': a return or a failure is never answered by a pull here, and a
  // transfer waiting for the owner's OK keeps waiting for Approve.
  for (const { bookingId, rows, waitsForOk } of outside) {
    try {
      if (waitsForOk) {
        // Its own button; named only while the owner could press it.
        const fresh = await freshTopupReach(sb, bookingId, { auto: false });
        if (!fresh.stop && fresh.booking?.ref) approveRefs.push(fresh.booking.ref);
        continue;
      }
      const state = topupRetryState(rows, { now: nowMs, retryHours: cfg.retryHours, source }).state;
      if (state === 'owner') {
        // Its own button; named only while the owner could press it.
        const fresh = await freshTopupReach(sb, bookingId, { auto: false });
        if (!fresh.stop && fresh.booking?.ref) retryRefs.push(fresh.booking.ref);
        continue;
      }
      if (state !== 'due') continue;
      const tried = await retryTopup(sb, stripe, bookingId, actor, { now: nowMs, floorActive, enabled: true, config: cfg, source });
      // Not reachable even by the owner now (paid, held, no longer owed): the
      // payout's own screen says why; nothing to add here.
      if (!tried.ok && !tried.status) continue;
      if (tried.status === 'refused') out.refused += 1;
      else if (tried.status === 'requested') out.unanswered += 1;
      else if (tried.status === 'needs_owner_ok') out.needsOk += 1;
      // Stripe's money already pays it: nothing was moved, so nothing is counted as created.
      else if (tried.status === 'covered' || tried.status === 'not_needed') out.covered += 1;
      else if (tried.ok) out.created += 1;
      const said = tried.message || tried.error;
      if (said && tried.status !== 'skipped') out.lines.push(said);
    } catch (err) {
      console.error('[easer-pay-in-stripe] allow bank pulls: a refused payout could not be asked again:', bookingId, err?.message || err);
    }
  }
  if (approveRefs.length) out.lines.push(`Press Approve bank transfer in Live Ops for ${listOfRefs(approveRefs)}.`);
  if (retryRefs.length) out.lines.push(`Press Try again now in Live Ops for ${listOfRefs(retryRefs)}.`);
  return out;
}

/**
 * Allow bank pulls: the owner's OK for Stripe to pull money from the
 * platform's bank into its balance for Easer pay (Stripe's mandate,
 * api/_topup-bank-mandate.js requestTopupMandate). Only this press creates
 * one; never a deploy or a cron. Once Stripe may pull, the waiting payouts
 * are asked for at once (fundAfterBankPulls). consent: { ip, userAgent }, kept
 * with the terms in the financial audit as the record of the OK.
 * Returns { ok, status, message } or { ok: false, status?, error }.
 */
export async function allowBankPulls(sb, stripe, { actor = 'owner', now, consent = {}, config } = {}) {
  const nowMs = toMs(now);
  const cfg = { ...autoTopupConfig(), ...(config || {}) };
  if (!cfg.enabled) return { ok: false, error: TOPUPS_OFF_BANK_REFUSAL };
  const terms = bankPullsVerdict({ state: 'none' }, cfg).consent;
  const asked = await requestTopupMandate(sb, stripe, {
    now: nowMs,
    consent: { actor, ip: consent.ip || null, userAgent: consent.userAgent || null, terms: { text: terms, maxCents: cfg.maxCents, weeklyMaxCents: cfg.weeklyMaxCents } },
  });
  const verdict = bankPullsVerdict(asked.source, cfg);
  if (asked.outcome === 'active') {
    const funded = await fundAfterBankPulls(sb, stripe, { nowMs, cfg, source: asked.source, actor });
    const lead = asked.created ? 'Bank pulls are allowed.' : 'Bank pulls were already allowed.';
    return { ok: true, status: 'active', message: [lead, ...funded.lines].join(' ') };
  }
  if (asked.outcome === 'requires_action') return { ok: true, status: 'requires_action', message: bankPullsLine({ sentence: verdict.sentence, stepLine: verdict.step }) };
  // Only what Stripe is doing: the hourly run asks for what it reaches once
  // Stripe is done, and Live Ops names any payout that needs a press then.
  if (asked.outcome === 'confirming') return { ok: true, status: 'confirming', message: verdict.sentence };
  if (asked.outcome === 'accepted_unread') return { ok: true, status: 'confirming', message: BANK_PULLS_ACCEPTED_UNREAD };
  if (asked.outcome === 'needs_owner') return { ok: false, status: 'needs_owner', error: bankPullsLine({ sentence: verdict.sentence, stepLine: verdict.step }) };
  if (asked.outcome === 'no_bank') return { ok: false, status: 'no_bank', error: 'Nothing was changed. No bank account to pull from was found in Stripe.' };
  if (asked.outcome === 'unanswered') return { ok: false, status: 'unanswered', error: 'Stripe did not answer. Press Allow bank pulls again in a minute.' };
  return { ok: false, status: 'unchecked', error: 'Nothing was changed. Whether Stripe may pull from your bank could not be checked just now. Press Allow bank pulls again in a minute.' };
}

// Stripe accepted the OK (or the deposits) and its answer could not be read back.
const BANK_PULLS_ACCEPTED_UNREAD = 'Stripe accepted your OK. Whether it may pull from your bank yet could not be checked just now. Refresh Live Ops in a minute.';

/**
 * Enter deposits: the small deposits (or the SM code) Stripe sent to check
 * the bank, typed by the owner. Once Stripe accepts them and may pull, the
 * waiting payouts are asked for at once (fundAfterBankPulls).
 * Returns { ok, status, message } or { ok: false, status?, error }.
 */
export async function verifyBankPulls(sb, stripe, { actor = 'owner', now, amounts, code, config } = {}) {
  const nowMs = toMs(now);
  const cfg = { ...autoTopupConfig(), ...(config || {}) };
  if (!cfg.enabled) return { ok: false, error: TOPUPS_OFF_BANK_REFUSAL };
  const checked = await verifyTopupMandateDeposits(sb, stripe, { now: nowMs, actor, amounts, code });
  const verdict = bankPullsVerdict(checked.source, cfg);
  if (checked.outcome === 'active') {
    const funded = await fundAfterBankPulls(sb, stripe, { nowMs, cfg, source: checked.source, actor });
    return { ok: true, status: 'active', message: ['Your bank is verified and bank pulls are allowed.', ...funded.lines].join(' ') };
  }
  if (checked.outcome === 'invalid') return { ok: false, status: 'invalid', error: checked.error };
  if (checked.outcome === 'mismatch') {
    return { ok: false, status: 'mismatch', error: checked.source?.microdepositType === 'descriptor_code'
      ? 'That code does not match the deposit Stripe sent. Check your bank statement and press Enter deposits again.'
      : 'Those amounts do not match the deposits Stripe sent. Check your bank statement and press Enter deposits again.' };
  }
  if (checked.outcome === 'requires_action') return { ok: false, status: 'requires_action', error: bankPullsLine({ sentence: verdict.sentence, stepLine: verdict.step }) };
  if (checked.outcome === 'confirming') return { ok: true, status: 'confirming', message: verdict.sentence };
  if (checked.outcome === 'accepted_unread') return { ok: true, status: 'confirming', message: 'Stripe accepted the deposits. Whether it may pull from your bank yet could not be checked just now. Refresh Live Ops in a minute.' };
  if (checked.outcome === 'needs_owner') return { ok: false, status: 'needs_owner', error: bankPullsLine({ sentence: verdict.sentence, stepLine: verdict.step }) };
  if (checked.outcome === 'not_waiting') return { ok: false, status: 'not_waiting', error: 'No bank check is waiting for deposits. Live Ops shows what Stripe needs.' };
  if (checked.outcome === 'unanswered') return { ok: false, status: 'unanswered', error: 'Stripe did not answer. Press Enter deposits again in a minute.' };
  return { ok: false, status: 'unchecked', error: 'Nothing was changed. Whether Stripe may pull from your bank could not be checked just now. Press Enter deposits again in a minute.' };
}

// ── 6. Owner reads ──────────────────────────────────────────────────────────

/**
 * Read-only: can this booking's payout be sent at the next hourly run?
 * state: pending_charge | covered | short | unknown. covered only when the
 * available balance pays it after the waiting payouts release-payouts pays
 * first (payoutQueue, inReleaseOrder): one balance is never promised to two
 * payouts. aheadCents: what those older payouts take from the balance first.
 * When short: topup is the planner's route (previewTopupRoute), with
 * topupRetryAt for 'retry_later' and topupNext, the owner sentence for the
 * routes that carry one.
 */
export async function previewReleaseFunding(sb, stripe, booking, { now } = {}) {
  const nowMs = toMs(now);
  const dueCents = easerPayoutDueCents(booking);
  const base = { dueCents, availableCents: null, aheadCents: 0, topupEnabled: autoTopupEnabled(), floorEnabled: heldPayFloorEnabled(), floorActive: false, topup: 'off', topupRetryAt: null, topupNext: null };
  try {
    const settlement = await resolveChargeSettlement(sb, stripe, booking, { now: nowMs, cache: false });
    if (settlement.settled === false) return { ...base, state: 'pending_charge' };
    if (settlement.settled == null) return { ...base, state: 'unknown' };
    const balance = await readPlatformBalance(stripe);
    let aheadCents = 0;
    if (balance.availableCents >= dueCents) {
      // The same FIFO as the planner, over the available balance alone.
      const queue = await payoutQueue(sb, { ordered: [booking] });
      const mine = fifoTopupNeeds(queue, { availableCents: balance.availableCents }).get(booking.id);
      if (mine && mine.needCents === 0) return { ...base, availableCents: balance.availableCents, state: 'covered' };
      aheadCents = Math.max(0, balance.availableCents - (mine?.fromAvailableCents || 0));
    }
    const floorActive = await heldPayFloorActive(sb);
    const route = base.topupEnabled && floorActive
      ? await previewTopupRoute(sb, stripe, booking, { nowMs, balance })
      : { route: 'off' };
    return {
      ...base, availableCents: balance.availableCents, aheadCents, state: 'short', floorActive,
      topup: route.route, topupRetryAt: route.retryAt || null, topupNext: route.next || null,
    };
  } catch {
    return { ...base, state: 'unknown' };
  }
}

// What planAndCreateTopups will do with this shortfall, read with the same
// rules: who it reaches (topupReach, as after the next :00 release run), the
// history (topupRetryState), the caps (topupOverCap) and the coverage need
// (readTopupCoverage, Stripe's own list first). Never promises a step the
// planner will not take. Returns { route, retryAt?, next? }:
//   auto         moved from the bank by itself at the next run;
//   retry_later  Stripe refused the latest bank transfer and the planner asks
//                again at retryAt (next: the step, if known, and when);
//   try_again    the latest failed, was canceled or returned, or its outcome is
//                not known: only the owner's Try again now asks (next says so);
//   needs_ok     waits for the owner's OK: over a cap, or a transfer already
//                waiting for it;
//   in_flight    a request is already in flight (next: what it is);
//   covered      Stripe already has, or is receiving, enough (next says what);
//   held         another hold keeps the payout (next names it);
//   not_ready    the Easer's Stripe account is not ready (next: the real step);
//   none         the payout no longer needs a bank transfer;
//   bank         Stripe may not pull from the bank yet (bankPullsVerdict):
//                nothing moves until the owner allows it (next: the fact and
//                the step);
//   unchecked    something could not be read: no step is promised (next says
//                whether it was Stripe).
async function previewTopupRoute(sb, stripe, booking, { nowMs, balance }) {
  const cfg = autoTopupConfig();
  const who = booking?.assembler_name || 'The Easer';
  const uncheckedRoute = (coverage) => ({ route: 'unchecked', next: `${coverageUncheckedSentence(coverage)} Live Ops shows what happens next within the hour.` });
  try {
    const evidence = booking?.evidence_requested_at && booking.status !== 'cancelled' ? await evidenceHoldActive(sb, booking) : null;
    const readiness = booking?.assembler_id ? await loadConnectReadiness(sb, [booking.assembler_id]) : new Map();
    const connectReady = readiness.has(booking?.assembler_id) ? readiness.get(booking.assembler_id) : null;
    const reach = topupReach(booking, evidence, { afterReleaseRun: true, connectReady });
    if (reach.hold) return { route: 'held', next: `No bank transfer is asked while this hold lasts: ${reach.label}.` };
    if (!reach.owner) return { route: 'none', next: null };

    const { data: history, error } = await sb.from('easer_pay_funding')
      .select(FUNDING_HISTORY_SELECT).eq('booking_id', booking.id);
    if (error) throw Object.assign(new Error(error.message || 'funding rows unreadable'), { cause: error });
    // The bank the planner pulls from, read as the planner reads it.
    const bankPulls = await readTopupFundingSource(sb, stripe, { now: nowMs });
    const retry = topupRetryState(history, { now: nowMs, retryHours: cfg.retryHours, source: bankPulls });
    const weekCents = await readTopupWeekCents(sb, nowMs);
    const ctx = {
      now: nowMs, topupEnabled: true, floorActive: true, retryHours: cfg.retryHours,
      maxCents: cfg.maxCents, weeklyMaxCents: cfg.weeklyMaxCents, weekCents, bankPulls,
    };
    // About to name a step: Stripe's own list first, with the planner's
    // coverage (one formula). release-payouts does not pay an Easer whose
    // account is not ready, so that payout takes its share after the others.
    const coverage = await readTopupCoverage(sb, stripe, {
      nowMs, balance,
      ordered: reach.accountNotReady ? [] : [booking],
      last: reach.accountNotReady ? [booking] : [],
    });
    if (!coverage.ok) return uncheckedRoute(coverage);
    const cover = coverageWords(coverage, booking);
    if (cover?.covered) {
      const clause = easerPaidClause(booking, reach, paidStage(cover.need));
      return { route: 'covered', next: `${cover.sentence}${clause ? ` ${clause}` : ''}` };
    }
    const need = coverage.needs.get(booking.id);
    const paid = easerPaidClause(booking, reach, 'short');

    // Nothing is moved from the bank until Stripe may pull from it; a request
    // already sent goes on under its own key.
    const gate = bankPullsGate(ctx);
    if (gate && !(history || []).some(r => ['requested', 'pending'].includes(r.status))) {
      return { route: 'bank', next: [bankPullsLine(gate), paid].filter(Boolean).join(' ') };
    }

    if ((history || []).some(r => r.status === 'needs_owner_ok')) {
      return { route: 'needs_ok', next: reach.accountNotReady ? paid : null };
    }
    if (retry.state === 'open') {
      const inFlight = (history || []).filter(r => IN_FLIGHT_FUNDING_STATUSES.includes(r.status))
        .reduce((m, r) => (!m || Number(r.seq) > Number(m.seq) ? r : m), null);
      const said = fundingRowWords(inFlight, booking, { ...ctx, evidence })?.text;
      return { route: 'in_flight', next: said || null };
    }
    // The planner asks for the need then, and reads the whole history.
    const nextCtx = { ...ctx, history: history || [], needCents: need ? need.needCents : null };
    if (reach.accountNotReady) {
      // The hourly run does not look at it until the account is ready. Live
      // Ops offers Try again now only after one that moved no money
      // (retriableWords); after one that arrived, the rest waits for the
      // account (arrivedWords).
      if (need && retry.latest && RETRIABLE_FUNDING_STATUSES.includes(retry.latest.status)) {
        return { route: 'not_ready', next: `Nothing is asked again by itself while ${who}'s Stripe account is not ready; Try again now in Live Ops asks Stripe for ${money(need.needCents)}. ${paid}` };
      }
      if (retry.latest?.status === 'succeeded') return { route: 'not_ready', next: `${restWords(booking, reach, null)} ${paid}` };
      return { route: 'not_ready', next: `Nothing is moved from your bank until ${who}'s Stripe account is ready.` };
    }
    if (retry.state === 'owner') {
      // retry.latest is the earlier one the bank returned when there is one;
      // the booking's latest is named as what it is (arrivedWords and
      // retriableWords say the same).
      const latest = latestFundingRow(history || []);
      if (latest && retry.latest && Number(latest.seq) !== Number(retry.latest.seq)) {
        if (latest.status === 'succeeded') {
          return { route: 'try_again', next: `${bankReturnedWords(retry.latest)} Try again now in Live Ops asks Stripe for the rest.` };
        }
        return { route: 'try_again', next: [lastTransferWhat(latest), topupNextSentence(latest, nextCtx)].filter(Boolean).join(' ') };
      }
      return { route: 'try_again', next: [lastTransferWhat(retry.latest), topupNextSentence(retry.latest, nextCtx)].filter(Boolean).join(' ') };
    }
    if (retry.state === 'wait') {
      return { route: 'retry_later', retryAt: retry.retryAt, next: topupNextSentence(retry.latest, nextCtx) };
    }
    return { route: topupOverCap(need?.needCents, weekCents, cfg) === false ? 'auto' : 'needs_ok' };
  } catch (err) {
    console.error('[easer-pay-in-stripe] resume preview could not be worked out:', booking?.ref, err?.message || err);
    return uncheckedRoute({ failed: 'other' });
  }
}

/** The last bank transfer that moved no money, as far as we know. */
function lastTransferWhat(row) {
  return topupOutcomeUnknown(row)
    ? 'Whether the last bank transfer moved money is not known.'
    : 'The last bank transfer moved no money.';
}

/**
 * The one owner sentence about a payout waiting on Stripe funds, for the
 * booking's Easer Payout section. fundingRow is the booking's latest bank
 * transfer (highest seq). ctx: { availableCents, stripeReason, now,
 * topupEnabled, floorActive, retryHours, maxCents, weeklyMaxCents, weekCents,
 * evidence (evidenceHoldActive's verdict for the booking), coverage
 * (readTopupCoverage, read only when a promise is about to be made), history
 * (the booking's bank transfers) }.
 * Returns null when the payout is not waiting.
 */
export function fundingStatusForOwner(booking, fundingRow, ctx = {}) {
  if (!booking || booking.stripe_transfer_id || booking.payout_status !== 'pending') return null;
  const due = easerPayoutDueCents(booking);
  const parts = [];
  if (booking.connect_transfer_last_error === CONNECT_NOT_READY_TEXT) {
    parts.push(`${booking.assembler_name || 'The Easer'}'s Stripe account cannot receive transfers yet.`);
  } else if (waitingForStripeFunds(booking)) {
    // Only when money is the one thing holding it; another hold says itself.
    if (owedReason(booking, { connectReady: null, evidence: ctx.evidence }) === 'waiting_funds') {
      const since = ownerDateTime(booking.connect_transfer_waiting_since);
      const avail = Number.isFinite(Number(ctx.availableCents)) && ctx.availableCents != null
        ? `${signedMoney(ctx.availableCents)} of ${money(due)}`
        : money(due);
      parts.push(`Waiting for Stripe funds: ${avail}${since ? ` since ${since}` : ''}.`);
    }
  } else if (booking.connect_transfer_last_error && !isFundsReason(booking.connect_transfer_last_error)) {
    parts.push(`Stripe refused the last transfer: ${stripeReasonForOwner(ctx.stripeReason || booking.connect_transfer_last_error)}.`);
  }
  const said = fundingRow ? fundingRowWords(fundingRow, booking, { ...ctx, ref: null, tail: false }) : null;
  if (said?.text) parts.push(said.text);
  else {
    // No bank transfer to speak of, and Stripe is short: the bank pull it
    // needs waits for the owner's OK.
    const gate = bankPullsGate(ctx);
    const need = ctx.coverage?.ok ? ctx.coverage.needs?.get(booking.id) : null;
    if (gate && need && need.needCents >= SMALLEST_TOPUP_CENTS && topupReach(booking, ctx.evidence).owner) parts.push(bankPullsLine(gate));
  }
  return parts.length ? parts.join(' ') : null;
}

/** The booking line's sentence about its latest bank transfer. */
function fundingRowWords(row, b, ctx = {}) {
  const amt = money(row.amount_cents);
  if (row.status === 'needs_owner_ok') return needsOkWords(row, b, ctx);
  if (row.status === 'requested' && !row.stripe_topup_id) return { text: unansweredRequestWords(row, b, ctx), action: null };
  if (['requested', 'pending'].includes(row.status)) {
    const expected = ownerDate(row.expected_available_at);
    return { text: `${amt} is on its way from your bank${expected ? `, expected ${expected}` : ''}.`, action: null };
  }
  if (row.status === 'succeeded') return arrivedWords(row, b, ctx);
  if (RETRIABLE_FUNDING_STATUSES.includes(row.status)) return retriableWords(row, b, ctx);
  return null;
}

/**
 * A bank transfer Stripe received (succeeded), for the alert and the booking
 * line alike: what it and the balance cover, read from the coverage
 * (readTopupCoverage), and what happens to any rest under the planner's own
 * rules: a payout still short is asked for the rest at the next run, within
 * the caps by itself and over a cap with the owner's OK (H2), unless the bank
 * returned an earlier one since (topupRetryState 'owner': only Try again now
 * asks). Without the coverage nothing is promised. A top-up Stripe says
 * succeeded whose money is not in the balance yet (topupOnItsWay, read with
 * the coverage) is "accepted", not "received". ctx: { now, topupEnabled,
 * floorActive, maxCents, weeklyMaxCents, weekCents, evidence, coverage,
 * history (the booking's bank transfers) }. Returns { text, action,
 * returnedId }.
 */
function arrivedWords(row, b, ctx = {}) {
  const amt = money(row.amount_cents);
  const coming = ctx.coverage?.ok && ctx.coverage.onItsWay?.has(row.stripe_topup_id);
  const reaches = coming ? ownerDate(ctx.coverage.onItsWay.get(row.stripe_topup_id)) : null;
  const what = coming
    ? `Stripe accepted ${amt} from your bank; it is not in Stripe's balance yet${reaches ? `, expected ${reaches}` : ''}.`
    : `Stripe received ${amt} from your bank.`;
  const said = (text, action = null, returnedId = null) => ({ text, action, returnedId });
  const reach = topupReach(b, ctx.evidence);
  if (!reach.owner) return said(reach.label ? `${what} ${heldSentence(reach.label)}` : what);
  if (!ctx.topupEnabled) return said(what);
  if (!ctx.floorActive) return said(`${what} ${FLOOR_WAIT_SENTENCE}`);
  if (!ctx.coverage) return said(what);
  if (!ctx.coverage.ok) return said(`${what} ${coverageUncheckedSentence(ctx.coverage)}`);
  const need = ctx.coverage.needs?.get(b.id);
  if (!need) return said(what);
  if (need.needCents < SMALLEST_TOPUP_CENTS) {
    const clause = easerPaidClause(b, reach, paidStage(need));
    const short = need.needCents > 0 ? ` ${coveredSentence(need)}` : '';
    return said(`${what}${short}${clause ? ` ${clause}` : ''}`);
  }
  const lead = `${what} Stripe is still short ${money(need.needCents)}.`;
  const paid = easerPaidClause(b, reach, 'short');
  const returnedRow = returnedBefore(row, ctx.history, ctx.now);
  // The rest moves only once Stripe may pull from the bank.
  const gate = bankPullsGate(ctx);
  if (gate) {
    const text = [lead, returnedRow ? bankReturnedWords(returnedRow) : null, bankPullsLine(gate), paid].filter(Boolean).join(' ');
    return { ...said(text, gate.action, returnedRow?.id ?? null), bankPulls: gate };
  }
  if (returnedRow) {
    // The bank returned an earlier one: nothing is pulled again by itself.
    // The button lives on the waiting alert, so it is named only there.
    const returned = bankReturnedWords(returnedRow);
    return reach.auto
      ? said([lead, returned, 'Try again now in Live Ops asks Stripe for the rest.', paid].filter(Boolean).join(' '), 'retry_easer_pay_topup', returnedRow.id)
      : said([lead, returned, paid].filter(Boolean).join(' '), null, returnedRow.id);
  }
  const at = ownerRunTime(nextFloorRunAt(ctx.now));
  let next = null;
  if (reach.accountNotReady) next = restWords(b, reach, null);
  else {
    const overCap = topupOverCap(need.needCents, ctx.weekCents, { maxCents: ctx.maxCents, weeklyMaxCents: ctx.weeklyMaxCents });
    if (overCap === false) next = `We ask your bank for the rest at ${at}.`;
    else if (overCap === true) next = `${money(need.needCents)} is over the bank-transfer limit, so at ${at} it comes to Live Ops for your OK.`;
  }
  return said([lead, next, paid].filter(Boolean).join(' '));
}

/** A Stripe refusal in the owner's words: Stripe's own message, or its code as words. */
export function stripeReasonForOwner(reason) {
  const text = String(reason || '').trim();
  if (!text) return 'Stripe gave no reason';
  if (/^[a-z0-9_]+$/.test(text)) return text.replace(/_/g, ' ');
  return text.replace(/\.+$/, '').slice(0, 240);
}

// Stripe's top-up refusals we know: the short cause the owner reads in place
// of Stripe's text (which stays in the funding row, the audit metadata and the
// cron log), keyed by the owner-action reason (classifyTopupRefusal in
// api/_topup-bank-mandate.js, the one rule). Past tense: the refusal is about
// one request; what holds now is the bank-pull verdict (bankPullsVerdict).
// The step for each is Allow bank pulls (bankPullsVerdict says the rest).
const KNOWN_TOPUP_REFUSAL_CAUSES = Object.freeze({
  // 2026-12-20, AAE-JMVJPSQXFJ seq 1.
  bank_unverified: 'Stripe had not verified your bank for bank pulls',
  // 2026-12-21, AAE-JMVJPSQXFJ seq 2: the default bank needs a mandate.
  mandate_missing: 'Stripe did not have your OK to pull from your bank',
  payment_method_not_enabled: 'US bank account was turned off in your Stripe payment methods',
  invalid_payment_method: 'Stripe could not pull from the bank account on file',
});

/**
 * The step that fixes a refused top-up, read from Stripe's own message. An
 * unknown message gets no step. A reused-key refusal needs no step of the
 * owner's: Try again now reads Stripe's list and adopts a top-up already made.
 */
export function topupRefusalNextStep(failureMessage, failureCode = null) {
  const reason = classifyTopupRefusal({ code: failureCode, message: failureMessage });
  if (!reason) return null;
  return bankPullsVerdict({ state: 'needs_owner', reason })?.stepLine || null;
}

/** The short owner cause for a refusal we know, or null. */
export function topupRefusalCause(failureMessage, failureCode = null) {
  return KNOWN_TOPUP_REFUSAL_CAUSES[classifyTopupRefusal({ code: failureCode, message: failureMessage })] || null;
}

// Stripe's own sentences that may reach the owner: never one with a link, an
// object id, a parameter or API object name (Article 16, seat 15).
const STRIPE_TEXT_NOT_FOR_OWNER = [
  /https?:\/\/|www\./i,
  /\b(?:ba|pm|seti|setatt|tu|pi|ch|py|po|tr|txn|acct|src|card|btok|tok|req|cus|mandate|evt|price|prod|sub|in|ii|re)_[A-Za-z0-9]{3,}/,
  /\b[a-z0-9]+_[a-z0-9_]+\b/,
  /\b(?:SetupIntents?|PaymentIntents?|PaymentMethods?|BankAccounts?|Topups?|Mandates?)\b/,
  /\bparam(?:eter)?s?\b|\bAPI\b|\bendpoint\b|\bidempoten/i,
];

/**
 * Pure: the part of Stripe's refusal text that may be shown to the owner, or
 * null. Sentences naming a link, an id, a parameter or an API object are
 * dropped; the whole text stays in the funding row and the audit.
 */
export function ownerSafeStripeText(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;
  if (/^[a-z0-9_]+$/.test(raw)) return null;
  const kept = raw.split(/(?<=[.!?])\s+/)
    .map(t => t.trim())
    .filter(t => t && !STRIPE_TEXT_NOT_FOR_OWNER.some(re => re.test(t)));
  const out = kept.join(' ').replace(/\.+$/, '').slice(0, 240).trim();
  return out || null;
}

/** Why a top-up moved no money, in the owner's words, or null when Stripe's own words cannot be shown. */
function topupFailureReason(reason, code = null) {
  return topupRefusalCause(reason, code) || ownerSafeStripeText(reason);
}

// ── Bank pulls: the owner's OK for Stripe to pull from the bank ─────────────

/**
 * Pure: what the owner reads about bank pulls, from readTopupFundingSource's
 * answer (api/_topup-bank-mandate.js). null when it was not read. state:
 *   active      Stripe may pull from the bank: nothing to say or press;
 *   needed      Stripe needs the owner's OK (again): Allow bank pulls;
 *   enable      US bank account is off in Stripe's payment methods;
 *   verify      Stripe sent small deposits to check the bank: Enter deposits;
 *   confirming  Stripe is still confirming: nothing to press;
 *   unchecked   could not be read: no button and no promise.
 * sentence: the fact; step: the action (stepLine names where, for screens
 * other than Live Ops); action: the Live Ops button the server honours, or
 * null; consent: what the owner agrees to by pressing Allow bank pulls.
 */
export function bankPullsVerdict(source, { maxCents, weeklyMaxCents } = {}) {
  if (!source) return null;
  const cfg = autoTopupConfig();
  const consent = `Allow Stripe to pull money from your bank account into your Stripe balance to pay Easers? Up to ${money(maxCents ?? cfg.maxCents)} a transfer and ${money(weeklyMaxCents ?? cfg.weeklyMaxCents)} a week move without asking you; more waits for your OK in Live Ops.`;
  const verdict = (state, sentence, step, stepLine, action, extra = {}) => ({ state, sentence, step, stepLine, action, consent, ...extra });
  const allow = (sentence, step = 'Press Allow bank pulls.') => verdict('needed', sentence, step, step.replace(/press Allow bank pulls/i, m => `${m} in Live Ops`), 'allow_bank_pulls');
  if (source.state === 'active') return verdict('active', null, null, null, null);
  if (source.state === 'confirming') return verdict('confirming', 'Stripe is confirming your OK to pull from your bank.', null, null, null);
  if (source.state === 'unchecked') return verdict('unchecked', 'Whether Stripe may pull from your bank could not be checked just now.', null, null, null);
  if (source.state === 'requires_action') {
    const by = ownerDate(source.microdepositArrivalAt);
    const when = by ? `, expected by ${by}` : '';
    if (source.microdepositType === 'descriptor_code') {
      return verdict('verify', `Stripe sent a small deposit to your bank${when}.`,
        'When it arrives, press Enter deposits and type the 6-character code on it that starts with SM.',
        'When it arrives, press Enter deposits in Live Ops and type the 6-character code on it that starts with SM.',
        'verify_bank_pulls', { microdepositType: 'descriptor_code' });
    }
    return verdict('verify', `Stripe sent two small deposits to your bank${when}.`,
      'When they arrive, press Enter deposits and type both amounts.',
      'When they arrive, press Enter deposits in Live Ops and type both amounts.',
      'verify_bank_pulls', { microdepositType: 'amounts' });
  }
  if (source.state === 'needs_owner') {
    if (source.reason === 'payment_method_not_enabled') {
      return verdict('enable', 'US bank account is turned off in your Stripe payment methods.',
        'Turn it on in Stripe under Settings > Payments > Payment methods, then press Allow bank pulls.',
        'Turn it on in Stripe under Settings > Payments > Payment methods, then press Allow bank pulls in Live Ops.',
        'allow_bank_pulls');
    }
    if (source.reason === 'bank_unverified') return allow('Stripe has not verified your bank for bank pulls.');
    if (source.reason === 'invalid_payment_method') return allow('Stripe cannot pull from the bank account it has on file.');
    if (source.reason === 'verification_failed') return allow('Stripe could not verify your bank with the small deposits.', 'Press Allow bank pulls to start again.');
    if (source.reason === 'refused') {
      // A refusal we do not know: Stripe gives the same answer to the same
      // press, so the step is what changes it first. Stripe's own words when
      // they can be shown (ownerSafeStripeText); never invented.
      const stripeSaid = ownerSafeStripeText(source.lastError);
      return allow(`Stripe did not accept your OK to pull from your bank.${stripeSaid ? ` Stripe said: ${stripeSaid}.` : ''}`,
        'Ask Stripe support what it needs, then press Allow bank pulls.');
    }
  }
  // Never allowed, or Stripe needs the OK again (mandate_missing).
  return allow('Stripe does not have your OK to pull money from your bank.');
}

/**
 * The bank-pull verdict when it stops a bank transfer now (bank transfers on,
 * the floor active, and Stripe may not pull), else null. ctx.bankPulls:
 * readTopupFundingSource's answer, or null when not read (then nothing is
 * gated here; the planner still reads it before asking Stripe).
 */
function bankPullsGate(ctx = {}) {
  if (!ctx.topupEnabled || !ctx.floorActive || !ctx.bankPulls) return null;
  const v = bankPullsVerdict(ctx.bankPulls, ctx);
  return v && v.state !== 'active' ? v : null;
}

/** The verdict's fact and step for a screen other than Live Ops. */
function bankPullsLine(gate) {
  return [gate?.sentence, gate?.stepLine].filter(Boolean).join(' ');
}

/** The Finance card's one word for each bank-pull state. */
const BANK_PULLS_VALUE = Object.freeze({
  active: 'Allowed',
  needed: 'Needs your OK',
  enable: 'Turned off in Stripe',
  verify: 'Waiting for deposits',
  confirming: 'Stripe is confirming',
  unchecked: 'Unknown',
});

/** What Approve or Try again now says when the bank stops it: nothing was moved, the fact and the step. */
function bankPullsRefusal(source) {
  const v = bankPullsVerdict(source || { state: 'none' });
  return ['Nothing was moved.', v.sentence, v.stepLine].filter(Boolean).join(' ');
}

/**
 * A row whose outcome is not known (topupOutcomeUnknown): never "Stripe did
 * not move". Stripe never answered it, or refused a repeat of its key.
 */
function unknownOutcomeWords(row, amt, ref) {
  const forRef = ref ? ` for ${ref}` : '';
  if (row?.status === 'refused') {
    return `Stripe refused a repeat of the request to move ${amt} from your bank${forRef}, so whether the first one moved money is not known.`;
  }
  return `Stripe never answered the request to move ${amt} from your bank${forRef}, so whether money moved is not known.`;
}

/**
 * Right after a request Stripe did not answer: its own key goes again at the
 * first run that resends it (a row just written waits SEND_SETTLE_MS).
 * run: that run, when the caller worked it out.
 */
function requestNotAnsweredWords(amountCents, now, run = syncRunFor(toMs(now), now)) {
  return `Stripe has not answered the request to move ${money(amountCents)} from your bank yet. We send the same request again at ${ownerRunTime(run)}; nothing new is asked.`;
}

/**
 * A request Stripe has not answered yet (no top-up id), read with syncTopups'
 * own rule (unansweredRequestPlan) for the next run. Never "on its way":
 * nothing says money moved. ctx: { now, topupEnabled, floorActive, evidence }.
 */
function unansweredRequestWords(row, b, ctx = {}) {
  const run = syncRunFor(Date.parse(row?.updated_at || row?.created_at || ''), ctx.now);
  const qualifies = Boolean(ctx.topupEnabled && ctx.floorActive && topupReach(b, ctx.evidence).owner);
  if (unansweredRequestPlan(row, { nowMs: Date.parse(run), qualifies }) === 'resend') {
    return requestNotAnsweredWords(row.amount_cents, ctx.now, run);
  }
  return `Stripe has not answered the request to move ${money(row.amount_cents)} from your bank yet. Nothing new is asked until Stripe's own list is checked for it.`;
}

/** "7:30 PM CT on Dec 20": a floor run in the owner's time zone. */
function ownerRunTime(value) {
  const d = new Date(value || '');
  if (!Number.isFinite(d.getTime())) return null;
  const time = new Intl.DateTimeFormat('en-US', { timeZone: OWNER_TIME_ZONE, hour: 'numeric', minute: '2-digit' })
    .format(d).replace(/\u202f/g, ' ');
  return `${time} CT on ${ownerDate(d)}`;
}

/**
 * The one sentence about a bank transfer waiting for the owner's OK, for the
 * Live Ops alert (ctx.ref given) and the booking line alike, decided from
 * bank transfers on, the floor active, the hold (topupReach) and Stripe's
 * coverage. The amount offered is what Approve would send now, from the same
 * need and caps (approvedSendCents), with the first amount asked when it
 * differs. Without the need, or without the 7-day total when a raise depends
 * on it, no amount is named and no button is offered. action: the button the
 * server would honour, or null; covered: Stripe's money already pays it.
 */
function needsOkWords(row, b, ctx = {}) {
  const stored = Number(row.amount_cents) || 0;
  const who = b?.assembler_name || 'The Easer';
  const ref = ctx.ref || null;
  const forRef = ref ? ` for ${ref}` : '';
  const lead = `Moving ${money(stored)} from your bank to pay ${who}${forRef}`;
  if (!ctx.topupEnabled) {
    return { text: `${lead} needs your OK, and automatic bank transfers are off (EASER_PAY_AUTO_TOPUP_ENABLED), so nothing is moved.`, action: null };
  }
  if (!ctx.floorActive) return { text: `${lead} needs your OK. ${FLOOR_WAIT_SENTENCE}`, action: null };
  const reach = topupReach(b, ctx.evidence);
  if (!reach.owner) {
    return {
      text: reach.label
        ? `${lead} needs your OK once this hold ends: ${reach.label}.`
        : `${lead} is not needed while the payout is not waiting for Stripe funds.`,
      action: null,
    };
  }
  const cover = coverageWords(ctx.coverage, b, { now: ctx.now });
  if (cover?.covered) return { text: `${lead} is not needed now. ${cover.sentence}`, action: null, covered: true };
  // The money on its way that pays it is late: not covered, so not low.
  if (cover?.late) return { text: `${lead} is not needed now. ${cover.sentence}`, action: null };
  const unnamed = `A bank transfer to pay ${who}${forRef} needs your OK.`;
  // Not read: whether it still needs a pull is not known (the planner asks
  // nothing then), so the bank is not named as what holds it.
  if (cover) return { text: `${unnamed} ${cover.sentence}`, action: null };
  // Approve moves nothing until Stripe may pull from the bank.
  const gate = bankPullsGate(ctx);
  if (gate) return { text: `${lead} needs your OK. ${bankPullsLine(gate)}`, action: gate.action, bankPulls: gate };
  const need = ctx.coverage?.ok ? ctx.coverage.needs?.get(b.id) : null;
  const caps = { maxCents: ctx.maxCents, weeklyMaxCents: ctx.weeklyMaxCents };
  const raiseOpen = need && need.needCents > stored && approvedSendCents(need.needCents, stored, 0, caps) === need.needCents;
  if (!need || (raiseOpen && (ctx.weekCents == null || !Number.isFinite(Number(ctx.weekCents))))) {
    return { text: `${unnamed} ${NEXT_STEP_UNCHECKED_SENTENCE}`, action: null };
  }
  const send = approvedSendCents(need.needCents, stored, ctx.weekCents, caps);
  const amt = `${money(send)}${firstAskedNote(send, stored)}`;
  // When the Easer is paid once it arrives: said only for an account that is
  // not ready (easerPaidClause).
  const clause = reach.accountNotReady ? ` ${easerPaidClause(b, reach, 'arrives')}` : '';
  return {
    text: ref
      ? `Move ${amt} from your bank to pay ${who} for ${ref}?${clause}`
      : `Moving ${amt} from your bank to pay ${who} needs your OK: press Approve bank transfer in Live Ops.${clause}`,
    action: 'approve_easer_pay_topup',
  };
}

/**
 * The one sentence about a bank transfer that moved no money (refused,
 * failed, canceled or returned), for the Live Ops alert (ctx.ref given;
 * ctx.tail adds who is paid when) and the booking line alike. Read with the
 * planner's rules: a payout the hourly run does not reach names why and is
 * promised nothing; a time or Try again now appears only while bank transfers
 * are on, the floor is active and Stripe's coverage does not already pay it.
 * ctx.history: the booking's bank transfers (an earlier one the bank returned
 * since stops the automatic ask). action: the button the server would honour,
 * or null; returnedId: the earlier returned row the sentence names; covered:
 * Stripe's money already pays it.
 */
function retriableWords(row, b, ctx = {}) {
  const amt = money(row.amount_cents);
  const ref = ctx.ref || null;
  const forRef = ref ? ` for ${ref}` : '';
  const who = b?.assembler_name || 'The Easer';
  // Stripe's refusal, with its cause in the owner's words (dropBank: the bank
  // sentence that follows says it, so a cause only the owner fixes is not
  // said twice).
  const bankReason = topupBankReason(row);
  const didNotMove = (dropBank) => {
    const reason = dropBank && bankReason ? null : topupFailureReason(row.failure_message, row.failure_code);
    return `Stripe did not move ${amt} from your bank${forRef}${reason ? `: ${reason}` : ''}.`;
  };
  let what;
  if (topupOutcomeUnknown(row)) what = unknownOutcomeWords(row, amt, ref);
  else if (row.status === 'canceled') what = `The ${amt} transfer from your bank${forRef} was canceled.`;
  else if (row.status === 'reversed') {
    what = ref ? `Your bank returned the ${amt} moved for ${ref}. Stripe will take it from your bank account.` : `Your bank returned the ${amt}.`;
  } else what = didNotMove(false);

  const reach = topupReach(b, ctx.evidence);
  if (!reach.owner) return { text: reach.label ? `${what} ${heldSentence(reach.label)}` : what, action: null };
  const live = Boolean(ctx.topupEnabled && ctx.floorActive);
  const cover = live ? coverageWords(ctx.coverage, b, { now: ctx.now }) : null;
  // When the Easer is paid: one clause (easerPaidClause), from the coverage.
  const paid = (stage) => {
    const clause = ctx.tail ? easerPaidClause(b, reach, stage) : null;
    return clause ? ` ${clause}` : '';
  };
  // Covered: an alert (ctx.ref) names what happened and the money that pays
  // it. The booking line leads with the money that pays it: a transfer that
  // moved no money is history there (the booking's timeline keeps it), but a
  // return the bank made (Stripe takes it back from the bank account) and a
  // pull the bank failed (the account other pulls come from) are not.
  if (cover?.covered) {
    const lead = ctx.ref || ['reversed', 'failed'].includes(row.status) ? `${what} ` : '';
    return { text: `${lead}${cover.sentence}${paid(paidStage(cover.need))}`, action: null, covered: true };
  }
  // Not read, or the money on its way is late: 'short' is the stage that
  // holds whatever the money is.
  if (cover) return { text: `${what} ${cover.sentence}${paid('short')}`, action: null };
  // Nothing moves until Stripe may pull from the bank: no time, no Try again
  // now; the step that allows it. Stripe may not (bankPullsGate), or this
  // refusal is one only the owner fixes and they have not allowed bank pulls
  // since (topupRetryState 'bank', read here when the bank was not).
  const bank = bankPullsGate(ctx)
    || (live && bankReason && !refusalClearedBySource(row, ctx.bankPulls) ? bankPullsVerdict({ state: 'needs_owner', reason: bankReason }, ctx) : null);
  if (bank) {
    const lead = row.status === 'refused' && !topupOutcomeUnknown(row) ? didNotMove(true) : what;
    return { text: `${lead} ${bankPullsLine(bank)}${paid('short')}`, action: bank.action, bankPulls: bank };
  }
  if (reach.accountNotReady) {
    // The hourly run does not ask; the owner can, and the money then waits in
    // Stripe. The booking line already opens with the account.
    const account = ref ? `Nothing is asked again by itself while ${who}'s Stripe account is not ready.` : 'Nothing is asked again by itself.';
    return live
      ? { text: `${what} ${account} Try again now in Live Ops asks Stripe. ${easerPaidClause(b, reach, 'short')}`, action: 'retry_easer_pay_topup' }
      : { text: `${what} ${heldSentence(reach.label)}`, action: null };
  }
  const tail = paid('short');
  // The planner asks for the need then, so the cap is read on the need now.
  const need = ctx.coverage?.ok ? ctx.coverage.needs?.get(b.id) : null;
  const next = ctx.topupEnabled ? topupNextSentence(row, {
    now: ctx.now, topupEnabled: true, floorActive: ctx.floorActive, retryHours: ctx.retryHours,
    maxCents: ctx.maxCents, weeklyMaxCents: ctx.weeklyMaxCents, weekCents: ctx.weekCents,
    history: ctx.history, needCents: need ? need.needCents : null, bankPulls: ctx.bankPulls || null,
  }) : null;
  const returned = live ? returnedBefore(row, ctx.history, ctx.now) : null;
  return { text: `${what}${next ? ` ${next}` : ''}${tail}`, action: live ? 'retry_easer_pay_topup' : null, returnedId: returned?.id ?? null };
}

/**
 * An earlier bank transfer the bank returned after this one (the booking's
 * latest) was asked: the row topupRetryState names in its place, or null.
 */
function returnedBefore(row, history, now) {
  if (!history?.length || !row) return null;
  const { state, latest } = topupRetryState(history, { now });
  return state === 'owner' && latest && latest.status === 'reversed' && Number(latest.seq) !== Number(row.seq) ? latest : null;
}

/** An earlier bank transfer the bank returned: nothing is pulled again by itself. */
function bankReturnedWords(returned) {
  return `Your bank returned the ${money(returned.amount_cents)} moved earlier, so nothing is asked again by itself.`;
}

/**
 * What happens next after a bank transfer that moved no money, in the owner's
 * words, read with the planner's own rules (topupRetryState, topupOverCap).
 *   Bank transfers off: null (nothing is asked again).
 *   Floor not active: no time and no button; the transfer waits for the floor.
 *   Refused: the step that fixes a known cause, and when we ask Stripe again,
 *     or, over a cap, when it comes back for the owner's OK.
 *   Failed, canceled or returned: only Try again now asks again. When Stripe
 *     never answered (or refused a reused key), it checks Stripe first. So
 *     too when the bank returned an earlier one since (history), which is
 *     named.
 * The planner asks for what the payout needs then, not this row's amount, so
 * the caps are read on needCents (the coverage need now); without it, or
 * without a known 7-day total, no time is promised.
 * Stripe may not pull from the bank (bankPulls, bankPullsGate): no time and
 * no Try again now; the fact and the step that allows it. A refusal only the
 * owner fixes ('bank') says the same step when the bank was not read.
 * ctx: { now, topupEnabled, floorActive, retryHours, maxCents, weeklyMaxCents,
 * weekCents, history (the booking's bank transfers), needCents, bankPulls
 * (readTopupFundingSource's answer, or null when not read) }.
 */
export function topupNextSentence(row, {
  now, topupEnabled = false, floorActive = false, retryHours, maxCents, weeklyMaxCents, weekCents = null,
  history = null, needCents = null, bankPulls = null,
} = {}) {
  if (!topupEnabled || !row || !RETRIABLE_FUNDING_STATUSES.includes(row.status)) return null;
  if (!floorActive) return FLOOR_WAIT_SENTENCE;
  const gate = bankPullsGate({ topupEnabled, floorActive, bankPulls, maxCents, weeklyMaxCents });
  if (gate) return bankPullsLine(gate) || null;
  // The planner's own rule decides what is promised (Rule 2), read from the
  // booking's whole history as the planner reads it.
  const { state, retryAt, reason } = topupRetryState(history?.length ? history : [row], { now, retryHours, source: bankPulls });
  if (state === 'bank') return bankPullsLine(bankPullsVerdict({ state: 'needs_owner', reason }));
  // A refusal the owner's OK since cleared needs no step of theirs: the step
  // that fixes it is named only while it still stands (Allow bank pulls is
  // offered nowhere once Stripe may pull).
  const step = row.status === 'refused' && state === 'owner' && !refusalClearedBySource(row, bankPulls)
    ? topupRefusalNextStep(row.failure_message, row.failure_code) : null;
  const ask = needCents == null || !Number.isFinite(Number(needCents)) ? null : Math.max(0, Math.round(Number(needCents)));
  const amt = money(ask);
  const overCap = ask == null ? null : topupOverCap(ask, weekCents, { maxCents, weeklyMaxCents });
  if (state === 'owner') {
    const returned = returnedBefore(row, history, now);
    let press;
    if (returned) press = step ? null : 'Try again now in Live Ops asks Stripe again.';
    else if (topupOutcomeUnknown(row)) press = 'We check Stripe for an earlier bank transfer for this booking before asking again; press Try again now in Live Ops.';
    else press = 'We do not retry it automatically; press Try again now in Live Ops to ask Stripe again.';
    const cap = overCap === true ? `${amt} is over the bank-transfer limit, so it comes back for your OK before Stripe is asked.` : null;
    return [returned ? bankReturnedWords(returned) : null, step, press, cap].filter(Boolean).join(' ');
  }
  // Past its time (that run did not ask): the next run asks.
  const nextRun = nextFloorRunAt(now);
  const askAt = retryAt == null ? null : (Date.parse(retryAt) >= Date.parse(nextRun) ? retryAt : nextRun);
  let when = null;
  if (askAt && overCap === true) when = `${amt} is over the bank-transfer limit, so at ${ownerRunTime(askAt)} it comes back to Live Ops for your OK.`;
  else if (askAt && overCap === false) when = `We ask Stripe again at ${ownerRunTime(askAt)}.`;
  return [step, when].filter(Boolean).join(' ') || null;
}

// ── 7. Owner summary and Live Ops alerts ────────────────────────────────────

/** What each owed reason is called on the owner's screens. */
export const OWED_REASON_LABELS = Object.freeze({
  paused: 'Paused by you',
  waiting_funds: 'Waiting for Stripe funds',
  review: 'Refund review open',
  dispute: 'Customer dispute open',
  damage: 'Damage review open',
  evidence: 'Completion photo requested',
  reconciliation: 'Needs reconciliation',
  transfer_in_flight: 'Transfer sent, Stripe has not confirmed it yet',
  operation_in_progress: 'Another payment change is in progress',
  connect_not_ready: "Easer's Stripe account not ready",
  in_hold_window: 'Sends automatically',
  // Shown with the hold's own reason (api/booking/_payout-route-hold.js).
  route_hold: 'Held for you to pay',
});

/** What each bank transfer (top-up) state is called on the owner's screens. */
export const FUNDING_STATUS_LABELS = Object.freeze({
  requested: 'Asked Stripe',
  needs_owner_ok: 'Needs your OK',
  pending: 'On its way from your bank',
  succeeded: 'Received by Stripe',
  used: 'Paid the Easer',
  failed: 'Failed',
  canceled: 'Canceled',
  reversed: 'Returned by your bank',
  refused: 'Refused by Stripe',
  not_needed: 'Not needed',
});

/** A succeeded top-up whose money is not in Stripe's balance yet (topupOnItsWay). */
export const SUCCEEDED_NOT_IN_BALANCE_LABEL = 'Accepted by Stripe, not in the balance yet';

/** What each floor decision is called in the owner's history. */
export const FLOOR_STATUS_LABELS = Object.freeze({
  baseline: 'Starting value',
  applied: 'Set',
  unchanged: 'No change',
  computed_only: 'Worked out, not set',
  capped: 'Set at the limit',
  refused: 'Refused by Stripe',
  restored: 'Set back',
  skipped_read_error: 'Skipped: Easer pay could not be read',
});

const FLOOR_DECISION_STATUSES = ['applied', 'capped', 'unchanged', 'refused', 'restored', 'skipped_read_error'];

/** The next held-pay-floor run (hourly at :30 UTC). */
export function nextFloorRunAt(now) {
  const d = new Date(toMs(now));
  d.setUTCSeconds(0, 0);
  if (d.getUTCMinutes() >= 30) d.setUTCHours(d.getUTCHours() + 1);
  d.setUTCMinutes(30);
  return d.toISOString();
}

/**
 * Owed pay whose charge has settled (or whose settlement is unknown) draws on
 * the AVAILABLE balance. The shortfall is how much of it Stripe does not have.
 * Null when the balance is unknown.
 */
export function drawsOnAvailable(row, { now } = {}) {
  return !row?.settlesAt || new Date(row.settlesAt).getTime() <= toMs(now);
}

export function computeShortfallCents(rows, availableCents, { now } = {}) {
  if (availableCents == null || !Number.isFinite(Number(availableCents))) return null;
  const settledOwed = (rows || [])
    .filter(r => drawsOnAvailable(r, { now }))
    .reduce((total, r) => total + (Number(r.dueCents) || 0), 0);
  return Math.max(0, settledOwed - Number(availableCents));
}

function throwIfError(error, what) {
  if (error) throw Object.assign(new Error(`${what}: ${error.message || error}`), { cause: error });
}

/**
 * Everything the owner's "Easer pay kept in Stripe" card shows. Every amount
 * is the sum of rows it ships with. Returns
 * { ok, errors, availableCents, pendingCents, floor, owed, shortfallCents, topups, bankPulls, nextRunAt }.
 * bankPulls (while bank transfers are on): whether Stripe may pull from the
 * bank, in the owner's words (bankPullsVerdict), with the button it honours.
 */
export async function loadOwnerEaserPaySummary(sb, stripe, { now } = {}) {
  const nowMs = toMs(now);
  const floorCfg = heldPayFloorConfig();
  const topCfg = autoTopupConfig();
  const out = {
    ok: true,
    errors: [],
    availableCents: null,
    pendingCents: null,
    floor: {
      currentCents: null,
      enabled: floorCfg.enabled,
      baseCents: floorCfg.baseCents,
      maxCents: floorCfg.maxCents,
      lastRows: [],
      lastChangeAt: null,
    },
    owed: { ok: false, rows: [], count: 0, owedCents: 0 },
    shortfallCents: null,
    topups: { enabled: topCfg.enabled, open: [], count: 0 },
    bankPulls: null,
    nextRunAt: nextFloorRunAt(nowMs),
  };

  if (topCfg.enabled) {
    const source = await readTopupFundingSource(sb, stripe, { now: nowMs });
    const v = bankPullsVerdict(source, topCfg);
    out.bankPulls = {
      state: v.state,
      value: BANK_PULLS_VALUE[v.state] || 'Unknown',
      sentence: v.sentence,
      step: v.step,
      action: v.action,
      consent: v.action === 'allow_bank_pulls' ? v.consent : null,
      microdepositType: v.microdepositType || null,
      // Migration 146 is not applied: the OK is read from Stripe on each run.
      needsMigration: Boolean(source.needsMigration),
    };
  }

  try {
    const balance = await readPlatformBalance(stripe);
    out.availableCents = balance.availableCents;
    out.pendingCents = balance.pendingCents;
  } catch (err) {
    out.errors.push(`Stripe balance could not be read: ${err?.message || err}`);
  }
  try {
    out.floor.currentCents = readFloorFromSettings(await stripe.balanceSettings.retrieve());
  } catch (err) {
    out.errors.push(`Stripe minimum balance could not be read: ${err?.message || err}`);
  }

  const owed = await loadEaserPayInStripe(sb, stripe, { now: nowMs, lookaheadHours: floorCfg.lookaheadHours });
  if (owed.ok) {
    const rows = owed.rows.map(r => ({
      ...r,
      // A photo check that failed holds and says so.
      reasonLabel: r.reason === 'evidence' && r.evidenceUnchecked
        ? EVIDENCE_UNREADABLE_LABEL
        : (r.reason === 'route_hold' && r.routeHoldReason ? r.routeHoldReason : (OWED_REASON_LABELS[r.reason] || r.reason)),
      // The rows the shortfall is counted from: their money is (or may be)
      // settled, so the transfer draws on the available balance.
      drawsOnAvailable: drawsOnAvailable(r, { now: nowMs }),
    }));
    out.owed = { ok: true, rows, count: rows.length, owedCents: rows.reduce((t, r) => t + r.dueCents, 0) };
    // "Kept back" is true only while the floor is on and Stripe's minimum
    // balance covers it; otherwise it is simply owed.
    out.owed.keptBack = Boolean(floorCfg.enabled && out.floor.currentCents != null
      && out.floor.currentCents >= out.owed.owedCents);
    out.shortfallCents = computeShortfallCents(rows, out.availableCents, { now: nowMs });
  } else {
    out.errors.push(`Easer pay owed could not be read: ${owed.error}`);
  }

  try {
    const { data, error } = await sb.from('platform_held_pay_floor')
      .select('id, created_at, status, floor_cents, previous_floor_cents, stripe_confirmed_floor_cents, owed_cents, available_cents, error')
      .in('status', ['baseline', ...FLOOR_DECISION_STATUSES])
      .order('created_at', { ascending: false })
      .limit(14);
    throwIfError(error, 'Floor history could not be read');
    out.floor.lastRows = (data || []).map(r => ({
      at: r.created_at,
      status: r.status,
      statusLabel: FLOOR_STATUS_LABELS[r.status] || r.status,
      floorCents: r.floor_cents,
      previousCents: r.previous_floor_cents,
      confirmedCents: r.stripe_confirmed_floor_cents,
      owedCents: r.owed_cents,
      availableCents: r.available_cents,
      error: r.error || null,
    }));
    out.floor.lastChangeAt = out.floor.lastRows.find(r => ['applied', 'capped', 'restored'].includes(r.status))?.at || null;
  } catch (err) {
    out.errors.push(isSchemaMissingError(err.cause) ? 'Migration 141 is not applied' : err.message);
  }

  try {
    const { data, error } = await sb.from('easer_pay_funding')
      .select('id, booking_id, seq, status, amount_cents, due_cents, stripe_topup_id, expected_available_at, failure_message, created_at')
      .in('status', OPEN_FUNDING_STATUSES)
      .order('created_at', { ascending: true })
      .limit(100);
    throwIfError(error, 'Bank transfers could not be read');
    // A top-up Stripe accepted whose money is not in the balance yet
    // (topupOnItsWay) is not called received. Stripe's list is read only when
    // such a row is shown; unread, Stripe's own status stands.
    let onItsWay = null;
    if (stripe && (data || []).some(r => r.status === 'succeeded' && r.stripe_topup_id)) {
      const listed = await listRecentStripeTopups(stripe, { now: nowMs });
      if (listed.ok) onItsWay = new Set(listed.topups.filter(t => topupOnItsWay(t, { now: nowMs }) === true).map(t => t.id));
    }
    const ids = [...new Set((data || []).map(r => r.booking_id))];
    let refs = new Map();
    if (ids.length) {
      const { data: bookings, error: bErr } = await sb.from('bookings').select('id, ref, assembler_name').in('id', ids);
      throwIfError(bErr, 'Bank transfer bookings could not be read');
      refs = new Map((bookings || []).map(b => [b.id, b]));
    }
    out.topups.open = (data || []).map(r => ({
      bookingId: r.booking_id,
      ref: refs.get(r.booking_id)?.ref || null,
      easerName: refs.get(r.booking_id)?.assembler_name || null,
      amountCents: r.amount_cents,
      status: r.status,
      statusLabel: r.status === 'succeeded' && onItsWay?.has(r.stripe_topup_id)
        ? SUCCEEDED_NOT_IN_BALANCE_LABEL
        : (FUNDING_STATUS_LABELS[r.status] || r.status),
      expectedAvailableAt: r.expected_available_at || null,
      createdAt: r.created_at,
    }));
    out.topups.count = out.topups.open.length;
  } catch (err) {
    out.errors.push(isSchemaMissingError(err.cause) ? 'Migration 141 is not applied' : err.message);
  }

  out.errors = [...new Set(out.errors)];
  out.ok = out.errors.length === 0;
  return out;
}

const ALERT_BOOKING_SELECT = [
  'id', 'ref', 'status', 'assembler_name', 'assembler_due', 'cancellation_easer_due_cents',
  'easer_bonus_cents', 'easer_reimbursement_cents', 'payout_status', 'payout_mode_snapshot',
  'payout_paused_at', 'stripe_transfer_id', 'connect_transfer_waiting_since',
  'connect_transfer_last_error', 'connect_transfer_revision',
  // The holds owedReason reads: a waiting mark under another hold is not a wait.
  'payment_status', 'payout_review_status', 'stripe_dispute_id', 'stripe_dispute_status',
  'damage_review_status', 'financial_reconciliation_required_at', 'evidence_requested_at',
  // The lock release-payouts holds on a transfer it sent (payoutOperationLocked).
  'financial_operation_key', 'financial_operation_type', 'financial_operation_started_at',
  // What evidenceHoldActive reads (the one completion-photo rule).
  'assembler_id', 'job_started_at',
  // The release order (compareReleaseOrder): who the balance pays first.
  'completed_at',
].join(', ');

function stillOwed(b) {
  return Boolean(b) && b.payout_status === 'pending' && !b.stripe_transfer_id && easerPayoutDueCents(b) > 0;
}

/**
 * Pure: what Live Ops shows about Easer pay kept in Stripe, as
 * { alerts, waitingOnBank }. alerts are Needs you now: every alert names its
 * booking (ref, bookingId); an alert about several bookings carries them in
 * rows, and its amount is the sum of those rows. waitingOnBank lists each
 * payout that waits only for money already on its way from the bank
 * (waitingOnBankNeed, while bank transfers are on and the floor is active):
 * nothing is asked of the owner, so it is not an alert, has no severity and
 * never escalates; it names who is paid, how much, which money covers it and
 * when Stripe expects it. A return the bank made keeps its alert. evidence: bookingId ->
 * evidenceHoldActive verdict (none for a booking with a photo request holds).
 * coverage: readTopupCoverage, read only when an alert is about to promise a
 * bank transfer (a time, Try again now, or Approve). bankPulls:
 * readTopupFundingSource's answer (null when not read). While Stripe may not
 * pull from the bank, every payout whose next step is a bank pull is named in
 * ONE alert (easer_pay_bank_pulls) with the fact and the one button that
 * allows it (bankPullsVerdict), in place of its own alert.
 */
export function buildEaserPayLiveOps({
  now, bookings = [], funding = [], transferReasons = new Map(), availableCents = null,
  floorDecision = null, floorComputed = null, floorEnabled = false, floorMaxCents = 500000,
  topupEnabled = false, topupRetryHours = null, floorActive = false,
  topupMaxCents = null, topupWeeklyMaxCents = null, topupWeekCents = null,
  evidence = new Map(), coverage = null, bankPulls = null,
} = {}) {
  const nowMs = toMs(now);
  const alerts = [];
  const waitingOnBank = [];
  const byId = new Map(bookings.map(b => [b.id, b]));
  const who = b => b?.assembler_name || 'The Easer';
  const ctx = {
    now: nowMs, topupEnabled, floorActive, retryHours: topupRetryHours,
    maxCents: topupMaxCents, weeklyMaxCents: topupWeeklyMaxCents, weekCents: topupWeekCents, coverage, bankPulls,
  };
  // Payouts a bank pull would fund, while Stripe may not pull: one alert.
  // nextButton: the payout's own button once Stripe may pull, when it is not asked
  // for by itself ('approve': a transfer over a cap waits for Approve bank
  // transfer; 'retry': the bank returned one, or the last failed, so only Try
  // again now asks). The folded alert names it, so no step is lost.
  const bankGate = bankPullsGate(ctx);
  // Covered by money on its way (waitingOnBankNeed): listed, never an alert.
  // Read only where the planner acts (bank transfers on, the floor active),
  // as every covered sentence is: without the floor, Stripe's daily payout
  // may send that money on to the bank before the payout is paid. A capped
  // floor keeps back only up to its limit (held_pay_floor_capped names what
  // can still go to the bank), so nothing is listed as covered then.
  const coverageLive = Boolean(topupEnabled && floorActive && floorDecision?.status !== 'capped');
  const listedWaitingOnBank = (b) => {
    const need = coverageLive ? waitingOnBankNeed(coverage, b, evidence.get(b.id), { now: nowMs }) : null;
    if (!need) return false;
    waitingOnBank.push({
      type: 'easer_payout_waiting_on_bank', ref: b.ref, bookingId: b.id, dueCents: easerPayoutDueCents(b),
      message: waitingOnBankWords(b, need, coverage, evidence.get(b.id)),
      action: 'review_timeline',
    });
    return true;
  };
  // The money on its way that would cover a payout is late (lateOnItsWay):
  // the alert says so, in place of a promise.
  const lateWords = (b) => {
    if (!coverageLive || !coverage?.ok) return null;
    const need = coverage.needs?.get(b.id);
    if (!need || !(Number(need.fromOnItsWayCents) > 0)) return null;
    const late = lateOnItsWay(coverage, { now: nowMs });
    return late ? lateOnItsWayWords(need, late) : null;
  };
  const heldForBank = [];
  const foldedIntoBank = new Set();
  const holdForBank = (b, verdict, nextButton = null) => {
    if (!b || foldedIntoBank.has(b.id)) return;
    foldedIntoBank.add(b.id);
    heldForBank.push({ bookingId: b.id, ref: b.ref, easerName: b.assembler_name || null, dueCents: easerPayoutDueCents(b), verdict, nextButton });
  };

  // Bank transfers: the latest row per booking decides.
  const latestFunding = new Map();
  for (const row of funding) {
    const prev = latestFunding.get(row.booking_id);
    if (!prev || Number(row.seq) > Number(prev.seq)) latestFunding.set(row.booking_id, row);
  }
  const historyOf = id => funding.filter(r => r.booking_id === id);
  const ownedByFundingAlert = new Set();
  // Returned bank transfers a booking's own alert already names.
  const namedReturns = new Set();
  for (const row of latestFunding.values()) {
    const b = byId.get(row.booking_id);
    const ref = b?.ref || '';
    if (row.status === 'needs_owner_ok' && stillOwed(b) && !isPayoutPaused(b)) {
      ownedByFundingAlert.add(row.booking_id);
      // Money on its way pays it: no question for the owner (the :30 run
      // closes the row as not needed).
      if (listedWaitingOnBank(b)) continue;
      // One sentence for the alert and the booking line (needsOkWords); the
      // button only where approveTopup would move the money. Once Stripe's
      // money pays it, nothing needs the owner (the next run closes it).
      const said = needsOkWords(row, b, { ...ctx, ref, evidence: evidence.get(b.id) });
      if (said.bankPulls) { holdForBank(b, said.bankPulls, 'approve'); continue; }
      alerts.push({
        type: 'easer_pay_topup_needs_ok', severity: said.covered ? 'low' : 'high', ref, bookingId: row.booking_id,
        message: said.text,
        action: said.action || 'review_timeline',
      });
    } else if (RETRIABLE_FUNDING_STATUSES.includes(row.status) && stillOwed(b) && !isPayoutPaused(b)) {
      // Money on its way pays it: the transfer that moved no money is history,
      // not something waiting on the owner. A return the bank made is not,
      // nor a pull the bank failed: other money on its way comes from the
      // same account, so the bank's reason stays in Needs you now.
      if (!['reversed', 'failed'].includes(row.status) && listedWaitingOnBank(b)) { ownedByFundingAlert.add(row.booking_id); continue; }
      // The latest bank transfer moved no money (retriableWords: the same
      // sentence as the booking line, read with the planner's rules).
      const said = retriableWords(row, b, { ...ctx, ref, tail: true, evidence: evidence.get(b.id), history: historyOf(row.booking_id) });
      if (said.bankPulls) {
        // A return the bank made keeps its own alert; the pull waits for the
        // OK, and then for Try again now when the hourly run would not ask.
        if (row.status !== 'reversed') ownedByFundingAlert.add(row.booking_id);
        const after = topupRetryState(historyOf(row.booking_id), { now: nowMs, retryHours: topupRetryHours }).state;
        holdForBank(b, said.bankPulls, after === 'owner' ? 'retry' : null);
        continue;
      }
      ownedByFundingAlert.add(row.booking_id);
      if (said.returnedId) namedReturns.add(said.returnedId);
      // Stripe's money already pays it: nothing needs the owner, unless the
      // bank returned money (Stripe takes it back from the bank account).
      alerts.push({
        type: `easer_pay_topup_${row.status}`, severity: said.covered && row.status !== 'reversed' ? 'low' : 'critical', ref, bookingId: row.booking_id,
        message: said.text,
        action: said.action || 'review_timeline',
      });
    }
  }

  // The payouts release-payouts pays first from the available balance, in
  // its own order (compareReleaseOrder): one balance is promised to one
  // payout at a time (fifoTopupNeeds over the available balance alone).
  const waitingQueue = bookings
    .filter(b => stillOwed(b) && !isPayoutPaused(b) && b.payout_mode_snapshot === 'stripe_connect'
      && waitingForStripeFunds(b) && owedReason(b, { connectReady: null, evidence: evidence.get(b.id) }) === 'waiting_funds')
    .sort(compareReleaseOrder);
  const availableFifo = availableCents != null && Number.isFinite(Number(availableCents))
    ? fifoTopupNeeds(waitingQueue, { availableCents: Number(availableCents) })
    : null;

  // Payouts waiting for Stripe funds, and transfers Stripe refused.
  for (const b of bookings) {
    if (!stillOwed(b) || isPayoutPaused(b) || b.payout_mode_snapshot !== 'stripe_connect') continue;
    const due = easerPayoutDueCents(b);
    if (waitingForStripeFunds(b)) {
      // Money must be the only thing holding it; any other hold has its own alert.
      if (owedReason(b, { connectReady: null, evidence: evidence.get(b.id) }) !== 'waiting_funds') continue;
      if (ownedByFundingAlert.has(b.id) || foldedIntoBank.has(b.id)) continue;
      // Money on its way pays it, whatever its own bank transfer says: an
      // expected wait, not an alert, so it never escalates with age.
      if (listedWaitingOnBank(b)) continue;
      const waitedMs = nowMs - new Date(b.connect_transfer_waiting_since).getTime();
      const open = latestFunding.get(b.id);
      const reach = topupReach(b, evidence.get(b.id));
      const late = reach.auto ? lateWords(b) : null;
      let tail;
      let action = 'review_timeline';
      if (open && open.status === 'requested' && !open.stripe_topup_id) {
        // Stripe has not answered: nothing says money is on its way.
        tail = unansweredRequestWords(open, b, { ...ctx, evidence: evidence.get(b.id) });
      } else if (open && ['requested', 'pending'].includes(open.status)) {
        const expected = ownerDate(open.expected_available_at);
        tail = late || `${money(open.amount_cents)} is on its way from your bank${expected ? `, expected ${expected}` : ''}.`;
      } else if (open && open.status === 'succeeded') {
        const arrived = arrivedWords(open, b, { ...ctx, evidence: evidence.get(b.id), history: historyOf(b.id) });
        // Folded: the bank's return keeps its own alert (only an alert that is
        // shown names it), and the folded alert names Try again now for after.
        if (arrived.bankPulls) { holdForBank(b, arrived.bankPulls, arrived.returnedId && reach.auto ? 'retry' : null); continue; }
        if (arrived.returnedId) namedReturns.add(arrived.returnedId);
        tail = arrived.text;
        action = arrived.action || action;
      } else {
        // When it is paid, from its place in the release order: the planner's
        // coverage when read, else the available balance alone. Unknown
        // balance: no time is promised.
        const need = (coverage?.ok && coverage.needs?.get(b.id)) || availableFifo?.get(b.id) || null;
        // Coverage read and failed: whether a bank pull is still needed is
        // not known (the planner asks nothing then), so the bank is not named
        // as what holds it.
        const unread = Boolean(coverage && !coverage.ok);
        // Short by a bank transfer Stripe may not pull yet.
        if (bankGate && need && need.needCents >= SMALLEST_TOPUP_CENTS && reach.auto && !unread) { holdForBank(b, bankGate); continue; }
        const behind = need && need.needCents > 0 && availableCents != null && Number(availableCents) >= due
          ? 'Older waiting payouts are paid from it first.' : null;
        const unchecked = unread && bankGate && need && need.needCents >= SMALLEST_TOPUP_CENTS ? coverageUncheckedSentence(coverage) : null;
        tail = [late, unchecked, behind, easerPaidClause(b, reach, late ? 'short' : (need ? paidStage(need) : null))].filter(Boolean).join(' ');
      }
      const has = availableCents != null ? ` Stripe has ${signedMoney(availableCents)}.` : '';
      alerts.push({
        type: 'easer_payout_waiting_funds',
        severity: Number.isFinite(waitedMs) && waitedMs > 72 * HOUR_MS ? 'critical' : 'high',
        ref: b.ref, bookingId: b.id,
        message: `${who(b)}'s ${money(due)} for ${b.ref} is approved.${has}${tail ? ` ${tail}` : ''}`,
        action,
      });
    } else if (Number(b.connect_transfer_revision || 0) >= 1
      && b.connect_transfer_last_error
      && b.connect_transfer_last_error !== CONNECT_NOT_READY_TEXT
      && !isFundsReason(b.connect_transfer_last_error)) {
      alerts.push({
        type: 'connect_transfer_failed', severity: 'high', ref: b.ref, bookingId: b.id,
        message: `Stripe refused ${who(b)}'s ${money(due)} for ${b.ref}: ${stripeReasonForOwner(transferReasons.get(b.id) || b.connect_transfer_last_error)}.`,
        action: 'review_timeline',
      });
    }
  }

  // Stripe may not pull from the bank: one alert naming every payout it holds,
  // with the one button that allows it. A check the owner started (small
  // deposits) is shown even when no payout waits on it yet.
  const bankVerdict = bankGate || heldForBank[0]?.verdict || null;
  if (bankVerdict && (heldForBank.length || bankVerdict.state === 'verify')) {
    const total = heldForBank.reduce((t, r) => t + r.dueCents, 0);
    const refs = heldForBank.map(r => r.ref);
    const listRefs = listOfRefs(refs);
    const whose = heldForBank.length === 1
      ? `${heldForBank[0].easerName || 'the Easer'}'s ${money(total)} for ${listRefs}`
      : `${money(total)} of Easer pay for ${listRefs}`;
    // Not read: whether the bank state holds them is what is not known, so it
    // is not said. What is known: each is short and waits for money from the
    // bank (the hourly run reads the bank again and may ask for it).
    const unknown = bankVerdict.state === 'unchecked';
    const holds = !heldForBank.length ? null
      : unknown ? `${whose.charAt(0).toUpperCase()}${whose.slice(1)} waits for money from your bank.` : `This holds ${whose}.`;
    // Each payout's own button once Stripe may pull, when it is not asked
    // for by itself: named here, since its own alert is folded into this one.
    const thenSteps = [];
    const retryRefs = heldForBank.filter(r => r.nextButton === 'retry').map(r => r.ref);
    const approveRefs = heldForBank.filter(r => r.nextButton === 'approve').map(r => r.ref);
    if (retryRefs.length) thenSteps.push(`Try again now for ${listOfRefs(retryRefs)}`);
    if (approveRefs.length) thenSteps.push(`Approve bank transfer for ${listOfRefs(approveRefs)}`);
    const after = !unknown && thenSteps.length
      ? `${bankVerdict.step ? 'After that' : 'Once Stripe is done'}, press ${thenSteps.join(' and ')}.`
      : null;
    alerts.push({
      type: 'easer_pay_bank_pulls',
      severity: !heldForBank.length ? 'medium' : bankVerdict.state === 'confirming' ? 'low' : unknown ? 'medium' : 'critical',
      ref: refs.join(', '),
      // One payout: its booking opens from the alert. Several: each is in rows.
      bookingId: heldForBank.length === 1 ? heldForBank[0].bookingId : '',
      rows: heldForBank.map(({ bookingId, ref, dueCents }) => ({ bookingId, ref, dueCents })),
      message: [bankVerdict.sentence, holds, bankVerdict.step, after].filter(Boolean).join(' '),
      action: bankVerdict.action || (heldForBank.length === 1 ? 'review_timeline' : null),
      consent: bankVerdict.action === 'allow_bank_pulls' ? bankVerdict.consent : null,
      microdepositType: bankVerdict.microdepositType || null,
    });
  }

  // A bank transfer the bank returned, once, unless the booking's own alert
  // already names that return.
  for (const row of funding) {
    if (row.status !== 'reversed') continue;
    if (ownedByFundingAlert.has(row.booking_id) && latestFunding.get(row.booking_id) === row) continue;
    if (namedReturns.has(row.id)) continue;
    const at = new Date(row.resolved_at || row.updated_at || row.created_at).getTime();
    if (!(Number.isFinite(at) && nowMs - at <= 7 * DAY_MS)) continue;
    const b = byId.get(row.booking_id);
    const ref = b?.ref || '';
    alerts.push({
      type: 'easer_pay_topup_reversed', severity: 'critical', ref, bookingId: row.booking_id,
      message: `Your bank returned the ${money(row.amount_cents)} moved for ${ref}. Stripe will take it from your bank account.`,
      action: 'review_timeline',
    });
  }

  // The platform floor. Amounts are the sum of the bookings listed.
  const listed = (row) => {
    const rows = (row?.owed_booking_ids || [])
      .map(id => byId.get(id))
      .filter(b => stillOwed(b))
      .map(b => ({ bookingId: b.id, ref: b.ref, dueCents: easerPayoutDueCents(b) }));
    return { rows, owedCents: rows.reduce((t, r) => t + r.dueCents, 0) };
  };
  const aggregate = (type, severity, message, rows) => ({
    type, severity, message, rows,
    ref: rows.map(r => r.ref).join(', '),
    bookingId: rows[0]?.bookingId || '',
    action: rows.length ? 'review_timeline' : null,
  });
  if (floorDecision?.status === 'refused') {
    const { rows, owedCents } = listed(floorDecision);
    if (floorEnabled && rows.length) {
      alerts.push(aggregate('held_pay_floor_unavailable', 'critical',
        `Stripe would not keep ${money(owedCents)} of Easer pay out of your bank deposits. Set it once: Stripe Dashboard > Settings > Payouts > Minimum balance > ${money(floorDecision.floor_cents)}.`, rows));
    } else if (!floorEnabled) {
      const target = floorDecision.floor_cents;
      alerts.push(aggregate('held_pay_floor_unavailable', 'critical', target == null
        ? 'Stripe would not remove the minimum balance this platform set. Clear it once: Stripe Dashboard > Settings > Payouts > Minimum balance.'
        : `Stripe would not set the minimum balance back to ${money(target)}. Set it once: Stripe Dashboard > Settings > Payouts > Minimum balance > ${money(target)}.`, rows));
    }
  } else if (floorEnabled && floorDecision) {
    const { rows, owedCents } = listed(floorDecision);
    // Only when the limit leaves some owed pay uncovered.
    if (rows.length && owedCents > floorMaxCents) {
      alerts.push(aggregate('held_pay_floor_capped', 'high',
        `Easer pay waiting in Stripe is ${money(owedCents)}, above the ${money(floorMaxCents)} limit. ${money(owedCents - floorMaxCents)} can still go to your bank.`, rows));
    }
  }
  if (!floorEnabled && floorComputed) {
    const { rows, owedCents } = listed(floorComputed);
    if (rows.length) {
      alerts.push(aggregate('held_pay_floor_off', 'medium',
        `${money(owedCents)} of Easer pay can go to your bank in Stripe's next deposit.`, rows));
    }
  }
  return { alerts, waitingOnBank };
}

/** Pure: Needs you now alone (buildEaserPayLiveOps' alerts). */
export function buildEaserPayAlerts(args = {}) {
  return buildEaserPayLiveOps(args).alerts;
}

/**
 * Reads what buildEaserPayLiveOps needs. Returns { ok, enabled, alerts,
 * waitingOnBank, error }: Needs you now, and the covered payouts Live Ops
 * lists apart (nothing asked of the owner).
 * enabled is false when Stripe Connect is off (nothing is kept in Stripe). ok
 * is false when a read failed (for example migration 141 is missing); Live Ops
 * then keeps showing the raw financial failures it would otherwise replace.
 * stripe: a client, or omitted to make one from STRIPE_SECRET_KEY.
 */
export async function loadEaserPayAlerts(sb, { now, stripe } = {}) {
  const nowMs = toMs(now);
  if (!isStripeConnectEnabled()) return { ok: true, enabled: false, alerts: [], waitingOnBank: [], error: null };
  if (stripe === undefined) stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
  try {
    const [waitingRes, refusedRes, fundingRes, decisionRes, computedRes] = await Promise.all([
      sb.from('bookings').select(ALERT_BOOKING_SELECT)
        .not('connect_transfer_waiting_since', 'is', null)
        .eq('payout_status', 'pending')
        .is('stripe_transfer_id', null)
        .order('connect_transfer_waiting_since', { ascending: true })
        .limit(100),
      sb.from('bookings').select(ALERT_BOOKING_SELECT)
        .gte('connect_transfer_revision', 1)
        .eq('payout_status', 'pending')
        .is('stripe_transfer_id', null)
        .limit(100),
      // Every status, so the latest row per booking is truly its latest.
      sb.from('easer_pay_funding')
        .select(FUNDING_HISTORY_SELECT)
        .in('status', FUNDING_STATUSES)
        .order('created_at', { ascending: false })
        .limit(100),
      sb.from('platform_held_pay_floor')
        .select('id, created_at, status, floor_cents, base_cents, owed_cents, owed_booking_ids')
        .in('status', FLOOR_DECISION_STATUSES)
        .gte('created_at', isoAt(nowMs - 3 * HOUR_MS))
        .order('created_at', { ascending: false })
        .limit(1),
      sb.from('platform_held_pay_floor')
        .select('id, created_at, status, floor_cents, base_cents, owed_cents, owed_booking_ids')
        .eq('status', 'computed_only')
        .gte('created_at', isoAt(nowMs - 2 * HOUR_MS))
        .order('created_at', { ascending: false })
        .limit(1),
    ]);
    throwIfError(waitingRes.error, 'Waiting payouts could not be read');
    throwIfError(refusedRes.error, 'Refused transfers could not be read');
    throwIfError(fundingRes.error, 'Bank transfers could not be read');
    throwIfError(decisionRes.error, 'Floor history could not be read');
    throwIfError(computedRes.error, 'Floor history could not be read');

    const bookings = new Map();
    [...(waitingRes.data || []), ...(refusedRes.data || [])].forEach(b => bookings.set(b.id, b));
    const funding = fundingRes.data || [];
    const floorDecision = (decisionRes.data || [])[0] || null;
    const floorComputed = (computedRes.data || [])[0] || null;
    const wanted = new Set([
      ...funding.map(r => r.booking_id),
      ...(floorDecision?.owed_booking_ids || []),
      ...(floorComputed?.owed_booking_ids || []),
    ]);
    const missing = [...wanted].filter(id => id && !bookings.has(id));
    if (missing.length) {
      const { data, error } = await sb.from('bookings').select(ALERT_BOOKING_SELECT).in('id', missing.slice(0, 200));
      throwIfError(error, 'Bookings could not be read');
      (data || []).forEach(b => bookings.set(b.id, b));
    }

    // Stripe's own words for a refused transfer (release-payouts audits them).
    const transferReasons = new Map();
    const refusedIds = (refusedRes.data || []).map(b => b.id);
    if (refusedIds.length) {
      const { data, error } = await sb.from('financial_event_audit')
        .select('booking_id, error, created_at')
        .eq('event_type', 'transfer_attempt')
        .eq('status', 'failed')
        .in('booking_id', refusedIds)
        .order('created_at', { ascending: false })
        .limit(100);
      if (!error) (data || []).forEach(r => { if (!transferReasons.has(r.booking_id) && r.error) transferReasons.set(r.booking_id, r.error); });
    }

    let availableCents = null;
    if (stripe && (waitingRes.data || []).length) {
      try { availableCents = (await readPlatformBalance(stripe)).availableCents; } catch { availableCents = null; }
    }

    // What the planner will do: the same floor check, caps and photo rule it reads.
    const topCfg = autoTopupConfig();
    const topupReads = await loadTopupContext(sb, nowMs, topCfg, stripe);
    const evidence = await loadEvidenceVerdicts(sb, [...bookings.values()]);
    const coverage = await coverageForPromises(sb, stripe, {
      nowMs, bookings, funding, evidence, availableCents,
      live: topCfg.enabled && topupReads.floorActive,
      gated: Boolean(bankPullsGate({ topupEnabled: topCfg.enabled, floorActive: topupReads.floorActive, bankPulls: topupReads.bankPulls })),
      waiting: true,
    });
    const { alerts, waitingOnBank } = buildEaserPayLiveOps({
      now: nowMs,
      bookings: [...bookings.values()],
      funding,
      transferReasons,
      availableCents,
      floorDecision,
      floorComputed,
      floorEnabled: heldPayFloorEnabled(),
      floorMaxCents: heldPayFloorConfig().maxCents,
      topupEnabled: topCfg.enabled,
      topupRetryHours: topCfg.retryHours,
      floorActive: topupReads.floorActive,
      topupMaxCents: topCfg.maxCents,
      topupWeeklyMaxCents: topCfg.weeklyMaxCents,
      topupWeekCents: topupReads.weekCents,
      evidence,
      coverage,
      bankPulls: topupReads.bankPulls,
    });
    return { ok: true, enabled: true, alerts, waitingOnBank, error: null };
  } catch (err) {
    return { ok: false, enabled: true, alerts: [], waitingOnBank: [], error: isSchemaMissingError(err.cause) ? 'Migration 141 is not applied' : (err?.message || String(err)) };
  }
}

/** The Easer pay summary line for one booking's payout panel. */
export async function loadBookingFundingLine(sb, stripe, bookingId) {
  const { data: booking, error } = await sb.from('bookings')
    .select(ALERT_BOOKING_SELECT)
    .eq('id', bookingId)
    .maybeSingle();
  if (error) return { ok: false, line: null, error: isSchemaMissingError(error) ? 'Migration 141 is not applied' : (error.message || String(error)) };
  if (!booking) return { ok: false, line: null, error: 'Booking not found' };
  // The whole history: the latest decides, and an earlier one the bank
  // returned since stops the automatic ask (topupRetryState).
  const { data: fundingRows } = await sb.from('easer_pay_funding')
    .select(FUNDING_HISTORY_SELECT)
    .eq('booking_id', bookingId)
    .order('seq', { ascending: false })
    .limit(50);
  let availableCents = null;
  if (booking.connect_transfer_waiting_since && stripe) {
    try { availableCents = (await readPlatformBalance(stripe)).availableCents; } catch { availableCents = null; }
  }
  let stripeReason = null;
  if (!booking.connect_transfer_waiting_since && booking.connect_transfer_last_error) {
    const { data } = await sb.from('financial_event_audit')
      .select('error, created_at')
      .eq('booking_id', bookingId)
      .eq('event_type', 'transfer_attempt')
      .eq('status', 'failed')
      .order('created_at', { ascending: false })
      .limit(1);
    stripeReason = data?.[0]?.error || null;
  }
  const nowMs = Date.now();
  const topCfg = autoTopupConfig();
  const topupReads = await loadTopupContext(sb, nowMs, topCfg, stripe);
  const latest = (fundingRows || [])[0] || null;
  const evidence = await loadEvidenceVerdicts(sb, [booking]);
  const coverage = await coverageForPromises(sb, stripe, {
    nowMs, bookings: new Map([[booking.id, booking]]), funding: latest ? [latest] : [], evidence, availableCents,
    live: topCfg.enabled && topupReads.floorActive,
    gated: Boolean(bankPullsGate({ topupEnabled: topCfg.enabled, floorActive: topupReads.floorActive, bankPulls: topupReads.bankPulls })),
  });
  const line = fundingStatusForOwner(booking, latest, {
    availableCents, stripeReason, now: nowMs, topupEnabled: topCfg.enabled, retryHours: topCfg.retryHours,
    floorActive: topupReads.floorActive, maxCents: topCfg.maxCents, weeklyMaxCents: topCfg.weeklyMaxCents,
    weekCents: topupReads.weekCents, evidence: evidence.get(booking.id), coverage, history: fundingRows || [],
    bankPulls: topupReads.bankPulls,
  });
  return { ok: true, line, error: null };
}

/**
 * Stripe's top-up list and the planner's coverage, read once per request and
 * only when an owner sentence is about to promise a bank transfer: bank
 * transfers on, the floor active, and a booking whose latest transfer waits
 * for the owner's OK, moved no money, or arrived (what the rest needs), still
 * owed, not paused, and within the owner's reach (topupReach). null when no
 * promise is about to be made.
 * bookings: Map id -> booking; funding: rows, the latest per booking decides.
 * gated: Stripe may not pull from the bank (bankPullsGate); every payout
 * waiting for Stripe funds is then read too, so the words say which ones a
 * bank pull would fund.
 * waiting: Live Ops (loadEaserPayAlerts). A payout waiting only for Stripe
 * funds is read too, whatever its bank transfers say: whether money on its
 * way covers it decides whether it is an alert at all (waitingOnBankNeed).
 */
async function coverageForPromises(sb, stripe, { nowMs, bookings, funding, evidence, availableCents, live, gated = false, waiting = false }) {
  if (!live) return null;
  const latest = new Map();
  for (const row of funding || []) {
    const prev = latest.get(row.booking_id);
    if (!prev || Number(row.seq) > Number(prev.seq)) latest.set(row.booking_id, row);
  }
  // In release order with the waiting payouts; an Easer whose account is not
  // ready is not paid by release-payouts yet, so it comes after them (payoutQueue).
  const ordered = [];
  const last = [];
  for (const row of latest.values()) {
    const b = bookings.get(row.booking_id);
    if (!b || !stillOwed(b) || isPayoutPaused(b)) continue;
    if (row.status !== 'needs_owner_ok' && row.status !== 'succeeded' && !RETRIABLE_FUNDING_STATUSES.includes(row.status)) continue;
    const reach = topupReach(b, evidence?.get(b.id));
    if (!reach.owner) continue;
    (reach.accountNotReady ? last : ordered).push(b);
  }
  if (gated) {
    for (const b of bookings.values()) {
      if (ordered.includes(b) || last.includes(b)) continue;
      if (!stillOwed(b) || isPayoutPaused(b) || !waitingForStripeFunds(b)) continue;
      if (IN_FLIGHT_FUNDING_STATUSES.includes(latest.get(b.id)?.status)) continue;
      if (!topupReach(b, evidence?.get(b.id)).auto) continue;
      ordered.push(b);
    }
  }
  // Every such payout is in the planner's queue already (payoutQueue), so
  // one only has to be waiting for the coverage to be read.
  const anyWaiting = waiting && [...bookings.values()].some(b => stillOwed(b) && !isPayoutPaused(b)
    && waitingForStripeFunds(b) && topupReach(b, evidence?.get(b.id)).auto);
  if (!ordered.length && !last.length && !anyWaiting) return null;
  const balance = availableCents != null ? { availableCents } : null;
  return readTopupCoverage(sb, stripe, { nowMs, ordered, last, balance });
}

/**
 * What the owner's words about a bank transfer need to match the planner:
 * whether the floor is active (heldPayFloorActive, the planner's own check),
 * the 7-day total the caps read, and whether Stripe may pull from the bank
 * (readTopupFundingSource, the planner's own read). Read only while bank
 * transfers are on (and the bank only while the floor is active). weekCents
 * is null when unreadable, and then no time is promised.
 */
async function loadTopupContext(sb, nowMs, cfg = autoTopupConfig(), stripe = null) {
  if (!cfg.enabled) return { floorActive: false, weekCents: null, bankPulls: null };
  const floorActive = await heldPayFloorActive(sb);
  let weekCents = null;
  try { weekCents = await readTopupWeekCents(sb, nowMs); } catch { weekCents = null; }
  const bankPulls = floorActive ? await readTopupFundingSource(sb, stripe, { now: nowMs }) : null;
  return { floorActive, weekCents, bankPulls };
}
