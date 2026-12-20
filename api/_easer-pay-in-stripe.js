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
//      owner made in the Dashboard counts as money on its way.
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
//   HELD_PAY_FLOOR_BASE_CENTS         2000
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

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const OWNER_TIME_ZONE = 'America/Chicago';

export const FLOOR_STATUSES = Object.freeze(['baseline', 'applied', 'unchanged', 'computed_only', 'capped', 'refused', 'restored', 'skipped_read_error']);
export const FUNDING_STATUSES = Object.freeze(['requested', 'needs_owner_ok', 'pending', 'succeeded', 'used', 'failed', 'canceled', 'reversed', 'refused', 'not_needed']);
export const OPEN_FUNDING_STATUSES = Object.freeze(['requested', 'needs_owner_ok', 'pending', 'succeeded']);
// A top-up Stripe has already moved, or is moving, counts toward the weekly cap.
const CAP_COUNTED_FUNDING_STATUSES = Object.freeze(['requested', 'pending', 'succeeded', 'used']);
// Stripe refused the request and moved nothing: asked again automatically,
// EASER_PAY_TOPUP_RETRY_HOURS after the refusal (topupRetryState).
const AUTO_RETRY_FUNDING_STATUSES = Object.freeze(['refused']);
// The top-up reached the bank and no money arrived: asked again only when the
// owner presses Try again now (retryTopup).
const NO_AUTO_RETRY_FUNDING_STATUSES = Object.freeze(['failed', 'canceled', 'reversed']);
// A latest top-up in one of these can be tried again by the owner.
export const RETRIABLE_FUNDING_STATUSES = Object.freeze([...AUTO_RETRY_FUNDING_STATUSES, ...NO_AUTO_RETRY_FUNDING_STATUSES]);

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

const TOPUPS_OFF_REFUSAL = 'Nothing was moved. Automatic bank transfers are off (EASER_PAY_AUTO_TOPUP_ENABLED).';
const STRIPE_UNREADABLE_REFUSAL = 'Nothing was moved. Stripe could not be checked for an earlier bank transfer for this booking. Try again in a minute.';
// Said instead of a time or a button when Stripe's top-up list could not be
// read for an owner screen about to promise a bank transfer.
const STRIPE_UNCHECKED_SENTENCE = 'Stripe could not be checked just now.';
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
  'reconciliation', 'connect_not_ready', 'in_hold_window',
]);

const DISPUTE_CLOSED_FOR_PAYOUT = ['won', 'warning_closed', 'prevented'];

export const EASER_PAY_IN_STRIPE_SELECT = [
  'id', 'ref', 'status', 'assembler_id', 'assembler_name', 'assembler_due',
  'cancellation_easer_due_cents', 'cancellation_easer_payout_status',
  'easer_bonus_cents', 'easer_reimbursement_cents', 'completed_at', 'cancelled_at', 'job_started_at',
  'payment_status', 'payout_status', 'payout_mode_snapshot', 'payout_review_status',
  'stripe_dispute_id', 'stripe_dispute_status', 'damage_review_status',
  'evidence_requested_at', 'financial_operation_key', 'financial_reconciliation_required_at',
  'payout_paused_at', 'stripe_payment_intent_id', 'stripe_transfer_id',
  'stripe_source_charge_id', 'stripe_funds_available_at',
  'connect_transfer_waiting_since', 'connect_transfer_last_error',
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
    baseCents: envInt('HELD_PAY_FLOOR_BASE_CENTS', 2000),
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

/** True when a PostgREST / Postgres error means a column or table is missing. */
export function isSchemaMissingError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  if (['42703', 'PGRST204', '42P01', 'PGRST205'].includes(code)) return true;
  return /does not exist|could not find the .* (column|table)|schema cache/i.test(String(error.message || ''));
}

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
  if (disputeOpen(b)) return 'dispute';
  if (b.damage_review_status === 'review_required') return 'damage';
  if (b.status !== 'cancelled' && !connectPaymentReleasable(b)) return 'review';
  if (b.status !== 'cancelled' && b.evidence_requested_at && (evidence == null || evidence.held)) return 'evidence';
  if (connectReady === false || b.connect_transfer_last_error === CONNECT_NOT_READY_TEXT) return 'connect_not_ready';
  if (b.connect_transfer_waiting_since) return 'waiting_funds';
  // Inside the hold window, or past it and about to be sent by the hourly run.
  return 'in_hold_window';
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

async function loadConnectReadiness(sb, assemblerIds) {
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
      .eq('payout_status', 'pending')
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
    rows.push({
      bookingId: b.id,
      ref: b.ref,
      easerName: b.assembler_name || null,
      dueCents: easerPayoutDueCents(b),
      settlesAt: settlement.availableAt ? settlement.availableAt.toISOString() : null,
      reason: owedReason(b, { connectReady: readiness.has(b.assembler_id) ? readiness.get(b.assembler_id) : null, evidence: evidence.get(b.id) }),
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
      const params = { created: { gte }, limit: Math.min(100, max - topups.length) };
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

const pendingTopupCents = (topups) => (topups || [])
  .filter(t => t.status === 'pending')
  .reduce((total, t) => total + (Number(t.amount) || 0), 0);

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
 *         top-up is made for it;
 *   unrecordedPendingCents: pending top-ups the table still does not hold
 *         (the owner's Dashboard Add funds, or one that could not be adopted),
 *         counted once as money on its way.
 */
async function reconcileStripeTopups(sb, stripeTopups, { rows, funding, nowMs, eventSource }) {
  const held = new Map();
  const live = liveStripeTopups(stripeTopups);
  if (!live.length) return { held, unrecordedPendingCents: 0 };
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
  return { held, unrecordedPendingCents: pendingTopupCents(live.filter(t => !recorded.has(t.id))) };
}

/** Money already on its way from the bank, as this table records it. */
async function readOpenTopupCents(sb) {
  const { data, error } = await sb.from('easer_pay_funding')
    .select('amount_cents')
    .in('status', ['pending', 'succeeded']);
  if (error) throw Object.assign(new Error(error.message || 'funding rows unreadable'), { cause: error });
  return (data || []).reduce((t, r) => t + (Number(r.amount_cents) || 0), 0);
}

/** Top-ups counted toward the rolling 7-day cap. Throws when unreadable. */
async function readTopupWeekCents(sb, nowMs) {
  const { data, error } = await sb.from('easer_pay_funding')
    .select('amount_cents')
    .in('status', CAP_COUNTED_FUNDING_STATUSES)
    .gte('created_at', isoAt(nowMs - 7 * DAY_MS));
  if (error) throw Object.assign(new Error(error.message || 'funding rows unreadable'), { cause: error });
  return (data || []).reduce((t, r) => t + (Number(r.amount_cents) || 0), 0);
}

/**
 * Pure (Article 3): what the planner counts as already covered, read by every
 * caller that decides or promises a bank transfer. Stripe's available
 * balance, the top-ups this table holds that are on their way or arrived, and
 * pending top-ups only Stripe knows (the owner's Dashboard Add funds), once
 * each. A Dashboard top-up is money on its way; it never counts toward the
 * weekly cap, which limits automatic pulls.
 */
export function topupCoveredCents({ availableCents = 0, recordedOpenCents = 0, unrecordedPendingCents = 0 } = {}) {
  return (Number(availableCents) || 0) + (Number(recordedOpenCents) || 0) + (Number(unrecordedPendingCents) || 0);
}

/**
 * Pure (Article 3): what each waiting payout still needs from the bank. rows
 * are in FIFO order (oldest wait first) and each one consumes coverage,
 * funded or not. Returns Map bookingId -> { dueCents, needCents }.
 */
export function fifoTopupNeeds(rows, coveredCents) {
  const out = new Map();
  const covered = Number(coveredCents) || 0;
  let cumulativeDue = 0;
  for (const b of rows || []) {
    const due = easerPayoutDueCents(b);
    cumulativeDue += due;
    out.set(b.id, { dueCents: due, needCents: Math.min(due, Math.max(0, cumulativeDue - covered)) });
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
    const { data, error } = await sb.from('easer_pay_funding')
      .select('id, amount_cents')
      .in('status', CAP_COUNTED_FUNDING_STATUSES)
      .gte('created_at', isoAt(nowMs - 7 * DAY_MS));
    if (error) return false;
    const rows = data || [];
    const total = rows.reduce((t, r) => t + (Number(r.amount_cents) || 0), 0)
      + (rows.some(r => r.id === row.id) ? 0 : (Number(row.amount_cents) || 0));
    return total <= Number(weeklyMaxCents);
  } catch {
    return false;
  }
}

/** A booking's latest bank transfer: the highest seq. */
function latestFundingRow(rows) {
  return (rows || []).reduce((m, r) => (!m || Number(r.seq) > Number(m.seq) ? r : m), null);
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
 * Whether a booking may get a new top-up without the owner, read from its
 * bank-transfer history. The latest row (highest seq) decides:
 *   open   one is open (requested, needs_owner_ok, pending, succeeded)
 *   owner  the latest failed, was canceled or was returned: only the owner's
 *          Try again now asks again
 *   wait   Stripe refused the latest; asked again at retryAt
 *   due    Stripe refused the latest and retryAt has come
 *   new    nothing stops a top-up
 * Returns { state, latest, retryAt }.
 */
export function topupRetryState(history, { now, retryHours } = {}) {
  const rows = history || [];
  const latest = latestFundingRow(rows);
  if (rows.some(r => OPEN_FUNDING_STATUSES.includes(r.status))) return { state: 'open', latest, retryAt: null };
  if (latest && NO_AUTO_RETRY_FUNDING_STATUSES.includes(latest.status)) return { state: 'owner', latest, retryAt: null };
  if (latest && AUTO_RETRY_FUNDING_STATUSES.includes(latest.status) && refusalMayHaveMoved(latest)) return { state: 'owner', latest, retryAt: null };
  if (latest && AUTO_RETRY_FUNDING_STATUSES.includes(latest.status)) {
    const retryAt = topupRetryRunAt(latest, { retryHours });
    const due = retryAt != null && toMs(now) >= Date.parse(retryAt);
    return { state: due ? 'due' : 'wait', latest, retryAt };
  }
  return { state: 'new', latest, retryAt: null };
}

/**
 * A request Stripe has not answered (no top-up id): what the next sync does
 * with it. 'expire' past the 23-hour same-key window (marked failed, outcome
 * unknown); 'resend' under its own key while the payout still qualifies;
 * 'check' Stripe's own list otherwise. The window starts when the key was
 * first sent: the owner's approval of a row that waited for it, else the row.
 */
function unansweredRequestPlan(row, { nowMs, qualifies }) {
  const firstSentMs = new Date(row?.approved_at || row?.created_at || '').getTime();
  if (!(nowMs - firstSentMs < SAME_KEY_WINDOW_MS)) return 'expire';
  return qualifies ? 'resend' : 'check';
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

async function createTopupForRow(sb, stripe, row, { ref, nowMs, eventSource = 'cron_held_pay_floor' }) {
  try {
    const topup = await stripe.topups.create({
      amount: row.amount_cents,
      currency: 'usd',
      description: `Easer pay ${ref}`,
      statement_descriptor: TOPUP_STATEMENT_DESCRIPTOR,
      metadata: { type: 'easer_pay_funding', bookingId: row.booking_id, bookingRef: ref, seq: String(row.seq) },
    }, { idempotencyKey: row.idempotency_key });
    const fields = topupFields(topup);
    const patch = { ...fields, updated_at: isoAt(nowMs) };
    if (CLOSED_TOPUP_STATUSES.includes(fields.status)) patch.resolved_at = isoAt(nowMs);
    await sb.from('easer_pay_funding').update(patch).eq('id', row.id);
    return { ok: true, status: fields.status, topupId: topup?.id || null };
  } catch (err) {
    if (isDefinitiveStripeRefusal(err)) {
      await sb.from('easer_pay_funding').update({
        status: 'refused',
        failure_code: stripeErrorCode(err),
        failure_message: String(err?.message || err).slice(0, 500),
        updated_at: isoAt(nowMs),
        resolved_at: isoAt(nowMs),
      }).eq('id', row.id);
      await writeFinancialAudit(sb, {
        eventType: 'easer_pay_topup_refused', eventSource,
        bookingId: row.booking_id, idempotencyKey: row.idempotency_key, status: 'failed',
        metadata: { ref, amount: row.amount_cents, code: stripeErrorCode(err) }, error: String(err?.message || err).slice(0, 500),
      });
      return { ok: false, status: 'refused', error: err?.message || String(err), code: stripeErrorCode(err) };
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
 * The amount of a row waiting for the owner's OK, lowered before its first
 * send. Its key has never reached Stripe (a needs_owner_ok row is written, or
 * turned back, before Stripe is asked), so its parameters may still change.
 * Any other row keeps the amount its key was sent with: Stripe refuses a key
 * reused with new parameters, and a new key could pull the money twice.
 */
function lowerUnsentAmount(row, cents) {
  if (row?.status !== 'needs_owner_ok' || row?.stripe_topup_id) {
    throw new Error('Only a bank transfer that waits for the owner\'s OK and was never sent to Stripe can change its amount.');
  }
  return { amount_cents: cents };
}

// The owedReason answers that mean something other than money keeps a payout:
// release-payouts will not send it, so no bank transfer is made for it.
const PAYOUT_HOLD_REASONS = Object.freeze(['paused', 'reconciliation', 'dispute', 'damage', 'review', 'evidence']);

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
 * planner, Approve, Try again now and the owner's words read this one rule).
 *   auto   the hourly run: owed, nothing else holds it, waiting for Stripe funds;
 *   owner  Approve or Try again now: the same, or an Easer whose Stripe account
 *          is not ready (it does not block a top-up: the money waits in Stripe
 *          and pays the moment the account is ready);
 *   hold   the hold that stops it (PAYOUT_HOLD_REASONS), or null;
 *   label  when the hourly run does not reach it, why, in the owner's words.
 * evidence: evidenceHoldActive's verdict for the booking.
 */
function topupReach(b, evidence) {
  const none = { auto: false, owner: false, owed: false, hold: null, label: null };
  if (!stillOwed(b)) return none;
  const hold = payoutHoldReason(b, evidence);
  if (hold) return { ...none, owed: true, hold, label: holdLabel(hold, evidence) };
  if (!waitingRowEligible(b, evidence)) return none;
  if (b.connect_transfer_waiting_since) return { auto: true, owner: true, owed: true, hold: null, label: null };
  if (b.connect_transfer_last_error === CONNECT_NOT_READY_TEXT) {
    return { auto: false, owner: true, owed: true, hold: null, label: OWED_REASON_LABELS.connect_not_ready };
  }
  return { ...none, owed: true, label: notWaitingLabel(b) };
}

// Every column the hold rule, topupReach and evidenceHoldActive read
// (scripts/test-easer-pay-select-parity.mjs).
const TOPUP_BOOKING_SELECT = 'id, ref, status, assembler_id, assembler_name, assembler_due, cancellation_easer_due_cents, easer_bonus_cents, easer_reimbursement_cents, payment_status, payout_status, payout_review_status, stripe_dispute_id, stripe_dispute_status, damage_review_status, evidence_requested_at, job_started_at, financial_reconciliation_required_at, payout_paused_at, stripe_transfer_id, connect_transfer_waiting_since, connect_transfer_last_error';

/**
 * The payouts the hourly run looks at, oldest wait first: waiting for Stripe
 * funds, owed, and nothing else holds them (the photo rule included). Returns
 * { rows, evidence }; throws when unreadable.
 */
async function loadPlannerPayouts(sb) {
  const { data, error } = await sb.from('bookings')
    .select(TOPUP_BOOKING_SELECT)
    .not('connect_transfer_waiting_since', 'is', null)
    .is('payout_paused_at', null)
    .eq('payout_status', 'pending')
    .is('stripe_transfer_id', null)
    .order('connect_transfer_waiting_since', { ascending: true })
    .limit(100);
  if (error) throw Object.assign(new Error(error.message || 'waiting rows unreadable'), { cause: error });
  const evidence = await loadEvidenceVerdicts(sb, data || []);
  return { rows: (data || []).filter(b => waitingRowEligible(b, evidence.get(b.id))), evidence };
}

/**
 * Read-only, for an owner screen about to promise a bank transfer (a time,
 * Try again now, or Approve): the planner's own coverage and FIFO need, with
 * Stripe's top-up list read once. Nothing is adopted or written. include: the
 * bookings being shown, put last in FIFO order when the hourly run does not
 * look at them. Returns { ok, needs, unrecordedPendingCents, tagged, error }:
 * tagged maps a booking to a top-up Stripe made for it that no row holds.
 */
async function readTopupCoverage(sb, stripe, { nowMs, include = [], balance = null } = {}) {
  try {
    if (!stripe) return { ok: false, error: 'No Stripe client' };
    const listed = await listRecentStripeTopups(stripe, { now: nowMs });
    if (!listed.ok) return { ok: false, error: listed.error };
    const { rows } = await loadPlannerPayouts(sb);
    const fifo = [...rows];
    const ids = new Set(rows.map(b => b.id));
    for (const b of include || []) {
      if (!b?.id || ids.has(b.id)) continue;
      ids.add(b.id);
      fifo.push(b);
    }
    const live = liveStripeTopups(listed.topups);
    const recorded = await readRecordedTopupIds(sb, live.map(t => t.id));
    const unrecorded = live.filter(t => !recorded.has(t.id));
    const tagged = new Map();
    for (const t of unrecorded) {
      const bookingId = String(t.metadata?.bookingId || '');
      if (bookingId && !tagged.has(bookingId)) tagged.set(bookingId, t);
    }
    const available = balance?.availableCents != null ? balance.availableCents : (await readPlatformBalance(stripe)).availableCents;
    const unrecordedPendingCents = pendingTopupCents(unrecorded);
    const covered = topupCoveredCents({ availableCents: available, recordedOpenCents: await readOpenTopupCents(sb), unrecordedPendingCents });
    return { ok: true, needs: fifoTopupNeeds(fifo, covered), unrecordedPendingCents, tagged, error: null };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * What the owner is told instead of a promise, from readTopupCoverage: null
 * when nothing covers this payout (promise as usual), { covered: true } with
 * the sentence when Stripe already has, or is receiving, enough, or
 * { covered: false } when Stripe could not be checked (no time, no button).
 */
function coverageWords(coverage, b) {
  if (!coverage || !b) return null;
  if (!coverage.ok) return { covered: false, sentence: STRIPE_UNCHECKED_SENTENCE };
  const tagged = coverage.tagged?.get(b.id);
  if (tagged) {
    return { covered: true, sentence: `Stripe already has a ${money(tagged.amount)} bank transfer for this booking. Nothing else is asked.` };
  }
  const need = coverage.needs?.get(b.id);
  if (!need || need.needCents >= 100) return null;
  return {
    covered: true,
    sentence: coverage.unrecordedPendingCents > 0
      ? `A ${money(coverage.unrecordedPendingCents)} bank transfer added in Stripe is on its way and covers this. Nothing else is asked.`
      : 'Stripe has, or is already receiving, enough to pay this. Nothing else is asked.',
  };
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
export async function planAndCreateTopups(sb, stripe, { enabled, now, config, balance, floorActive } = {}) {
  const nowMs = toMs(now);
  const cfg = { ...autoTopupConfig(), ...(config || {}) };
  const isEnabled = enabled == null ? cfg.enabled : Boolean(enabled);
  if (!isEnabled) return { ok: true, enabled: false, floorActive: null, created: [], needsOk: [], refused: [], adopted: [], skipped: [], weekCents: null, error: null };
  return runTopupPlanner(sb, stripe, { nowMs, cfg, balance, floorActive, eventSource: 'cron_held_pay_floor' });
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
 * the financial audit records as the caller.
 */
async function runTopupPlanner(sb, stripe, { nowMs, cfg, balance, floorActive, target = null, eventSource = 'cron_held_pay_floor' }) {
  const out = { ok: true, enabled: true, floorActive: null, created: [], needsOk: [], refused: [], adopted: [], skipped: [], weekCents: null, error: null };
  try {
    let { rows } = await loadPlannerPayouts(sb);
    // The owner may act on a payout the hourly run does not look at (an Easer
    // account not ready); it comes last, so waiting payouts keep their coverage.
    if (target?.booking && !rows.some(b => b.id === target.bookingId)) rows = [...rows, target.booking];
    if (!rows.length) return out;

    // Only while Stripe keeps owed Easer pay back from bank deposits.
    const planned = rows.filter(b => !target || b.id === target.bookingId);
    out.floorActive = floorActive == null ? await heldPayFloorActive(sb) : Boolean(floorActive);
    if (!out.floorActive) {
      out.skipped = planned.map(b => ({ ref: b.ref, why: 'floor_not_active' }));
      return out;
    }

    // Stripe's own list first (Rule 5). Unreadable or incomplete: no new key
    // this run; a row already asked keeps its own key in syncTopups.
    const listed = await listRecentStripeTopups(stripe, { now: nowMs });
    if (!listed.ok) {
      out.skipped = planned.map(b => ({ ref: b.ref, bookingId: b.id, why: 'stripe_unreadable', error: listed.error }));
      return out;
    }

    const funding = await openFundingByBooking(sb, rows.map(r => r.id));
    const { held, unrecordedPendingCents } = await reconcileStripeTopups(sb, listed.topups, { rows, funding, nowMs, eventSource });
    for (const [bookingId, found] of held) {
      if (!found.adopted) continue;
      out.adopted.push({
        ref: rows.find(r => r.id === bookingId)?.ref || null, bookingId, seq: found.row.seq,
        topupId: found.topup.id, status: found.row.status, amountCents: found.row.amount_cents,
      });
    }
    const platform = balance || await readPlatformBalance(stripe);

    // Money already on its way counts as covered (topupCoveredCents), and
    // every waiting payout consumes it in FIFO order (fifoTopupNeeds).
    const covered = topupCoveredCents({
      availableCents: platform.availableCents,
      recordedOpenCents: await readOpenTopupCents(sb),
      unrecordedPendingCents,
    });
    const needs = fifoTopupNeeds(rows, covered);

    let weekCents = await readTopupWeekCents(sb, nowMs);

    for (const b of rows) {
      if (target && b.id !== target.bookingId) continue;
      const { dueCents: due, needCents: amount } = needs.get(b.id);
      const history = funding.get(b.id) || [];
      const found = held.get(b.id);

      if (target?.mode === 'approve') {
        weekCents += await sendApprovedRow(sb, stripe, { b, history, found, amount, out, target, nowMs, eventSource });
        continue;
      }

      // Stripe already has a top-up for it that the table did not hold.
      if (found) {
        out.skipped.push({
          ref: b.ref, bookingId: b.id, why: found.adopted ? 'adopted' : 'stripe_topup_found',
          topupId: found.topup.id, status: found.adopted ? found.row.status : found.topup.status,
          amountCents: found.adopted ? found.row.amount_cents : (Number(found.topup.amount) || 0),
        });
        continue;
      }
      const retry = topupRetryState(history, { now: nowMs, retryHours: cfg.retryHours });
      if (retry.state === 'open') { out.skipped.push({ ref: b.ref, why: 'open' }); continue; }
      if (target) {
        if (!retry.latest || !RETRIABLE_FUNDING_STATUSES.includes(retry.latest.status)) { out.skipped.push({ ref: b.ref, why: 'not_retriable' }); continue; }
      } else if (retry.state === 'owner') {
        out.skipped.push({ ref: b.ref, why: 'not_retried' }); continue;
      } else if (retry.state === 'wait') {
        out.skipped.push({ ref: b.ref, why: 'retry_later', retryAt: retry.retryAt }); continue;
      }
      // A payout the owner acts on while its Easer's account is not ready has
      // no wait to measure.
      if (b.connect_transfer_waiting_since || !target) {
        const waitedMs = nowMs - new Date(b.connect_transfer_waiting_since).getTime();
        if (!(waitedMs >= cfg.afterHours * HOUR_MS)) { out.skipped.push({ ref: b.ref, why: 'too_soon' }); continue; }
      }
      if (amount < 100) { out.skipped.push({ ref: b.ref, why: 'covered', unrecordedPendingCents }); continue; }

      const seq = history.reduce((m, r) => Math.max(m, Number(r.seq) || 0), 0) + 1;
      const overCap = topupOverCap(amount, weekCents, cfg) === true;
      const row = {
        booking_id: b.id,
        seq,
        due_cents: due,
        amount_cents: amount,
        available_cents_at_request: platform.availableCents,
        status: overCap ? 'needs_owner_ok' : 'requested',
        idempotency_key: `easer-pay-topup-${b.id}-${seq}`,
      };
      // The owner's Try again now is their OK for a transfer within the caps.
      // Over a cap it still waits for Approve bank transfer, which records it.
      if (target && !overCap) {
        row.approved_by = String(target.actor || 'owner').slice(0, 200);
        row.approved_at = isoAt(nowMs);
      }
      const { data: inserted, error: insertErr } = await sb.from('easer_pay_funding').insert(row).select('id, booking_id, seq, amount_cents, idempotency_key').single();
      if (insertErr) {
        if (isUniqueViolation(insertErr)) { out.skipped.push({ ref: b.ref, why: 'raced' }); continue; }
        throw Object.assign(new Error(insertErr.message), { cause: insertErr });
      }
      const entry = { ref: b.ref, bookingId: b.id, amountCents: amount, seq, idempotencyKey: row.idempotency_key };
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
      if (created.status === 'refused') out.refused.push({ ...entry, error: created.error, code: created.code });
      else if (created.ok) { out.created.push({ ...entry, topupId: created.topupId, status: created.status }); weekCents += amount; }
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
 * Approve bank transfer, inside the planner run: the row waiting for the
 * owner's OK is sent for the need worked out now, never more than the amount
 * the owner was shown. Nothing needed: the row is closed as not needed. Over a
 * cap the approval is the owner's OK for it. Returns the cents counted toward
 * the weekly cap.
 */
async function sendApprovedRow(sb, stripe, { b, history, found, amount, out, target, nowMs, eventSource }) {
  // Stripe already had a top-up for this booking, now recorded on its row
  // (the waiting row itself, when it was the latest): nothing new is asked.
  if (found?.adopted) {
    out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'adopted', topupId: found.topup.id, status: found.row.status, amountCents: found.row.amount_cents });
    return 0;
  }
  const waitingOk = history.find(r => r.status === 'needs_owner_ok' && !r.stripe_topup_id);
  if (!waitingOk) {
    out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'no_waiting_row' });
    return 0;
  }
  if (amount < 100) {
    const closed = await closeUnsentRow(sb, waitingOk, { fromStatus: 'needs_owner_ok', nowMs, ref: b.ref, why: 'covered', eventSource });
    out.skipped.push({ ref: b.ref, bookingId: b.id, why: closed ? 'covered' : 'already_approved', closed, amountCents: waitingOk.amount_cents });
    return 0;
  }
  const stored = Number(waitingOk.amount_cents) || 0;
  const send = Math.min(amount, stored);
  const patch = {
    status: 'requested',
    approved_by: String(target.actor || 'owner').slice(0, 200),
    approved_at: isoAt(nowMs),
    updated_at: isoAt(nowMs),
    ...(send < stored ? lowerUnsentAmount(waitingOk, send) : {}),
  };
  const { data: claimed, error } = await sb.from('easer_pay_funding')
    .update(patch)
    .eq('id', waitingOk.id)
    .eq('status', 'needs_owner_ok')
    .is('stripe_topup_id', null)
    .select('id');
  if (error) throw Object.assign(new Error(error.message || 'funding row write failed'), { cause: error });
  if (!claimed?.length) { out.skipped.push({ ref: b.ref, bookingId: b.id, why: 'already_approved' }); return 0; }
  const entry = { ref: b.ref, bookingId: b.id, amountCents: send, storedCents: stored, seq: waitingOk.seq, idempotencyKey: waitingOk.idempotency_key };
  const created = await createTopupForRow(sb, stripe, { ...waitingOk, amount_cents: send }, { ref: b.ref, nowMs, eventSource });
  if (created.status === 'refused') { out.refused.push({ ...entry, error: created.error, code: created.code }); return 0; }
  if (created.ok) { out.created.push({ ...entry, topupId: created.topupId, status: created.status }); return send; }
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
 * an unreadable list leaves it for the next run, in `unchecked`.
 * Returns { ok, updated, reversed, unchecked, error }.
 */
export async function syncTopups(sb, stripe, { now, enabled, floorActive } = {}) {
  const nowMs = toMs(now);
  const out = { ok: true, updated: [], reversed: [], unchecked: [], error: null };
  try {
    const { data, error } = await sb.from('easer_pay_funding')
      .select(FUNDING_HISTORY_SELECT)
      .in('status', ['requested', 'pending', 'succeeded', 'used'])
      .order('created_at', { ascending: true })
      .limit(200);
    if (error) throw Object.assign(new Error(error.message), { cause: error });
    const rows = (data || []).filter(r => r.status !== 'used'
      || (r.stripe_topup_id && nowMs - new Date(r.updated_at || r.created_at).getTime() < 30 * DAY_MS));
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
      if (!row.stripe_topup_id) {
        if (row.status !== 'requested') continue;
        const g = await resendGate();
        const reach = booking ? await reachOf(booking) : null;
        const plan = unansweredRequestPlan(row, { nowMs, qualifies: g.enabled && g.floorActive && Boolean(reach?.owner) });
        if (plan === 'resend') {
          // Within Stripe's 24h key window: the same key returns the same
          // top-up if one was made.
          const retried = await createTopupForRow(sb, stripe, row, { ref, nowMs });
          out.updated.push({ ref, status: retried.status });
          continue;
        }
        if (plan === 'expire') {
          // Whether Stripe made it is not known: the next run, or Try again
          // now, reads Stripe's list and adopts it before any new key.
          await sb.from('easer_pay_funding').update({
            status: 'failed', failure_message: 'Stripe did not answer the request within 23 hours', updated_at: isoAt(nowMs), resolved_at: isoAt(nowMs),
          }).eq('id', row.id).eq('status', 'requested');
          out.updated.push({ ref, status: 'failed' });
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
      if (row.status === 'used') {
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
        if (next !== row.status) out.updated.push({ ref, from: row.status, status: next });
      }
      if (next === 'reversed') {
        out.reversed.push({ ref, bookingId: row.booking_id, amountCents: row.amount_cents, afterUse: row.status === 'used' });
        await writeFinancialAudit(sb, {
          eventType: 'easer_pay_topup_reversed', eventSource: 'cron_held_pay_floor',
          bookingId: row.booking_id, idempotencyKey: `${row.idempotency_key}-reversed`, status: 'failed',
          metadata: { ref, amount: row.amount_cents, topupId: row.stripe_topup_id, afterUse: row.status === 'used' },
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

const FLOOR_NOT_ACTIVE_REFUSAL = 'Nothing was moved. Stripe is not keeping Easer pay back from your bank deposits yet: HELD_PAY_FLOOR_ENABLED is off, or the last minimum balance write did not go through. Live Ops shows which.';
const NO_LONGER_NEEDED = 'This payout no longer needs a bank transfer.';

/**
 * Why the owner's Approve or Try again now cannot move money for this payout,
 * or null when it can (topupReach). close: the row waiting for the owner's OK
 * is closed as not needed (the payout is paid, or another hold keeps it; a
 * photo check that failed is not a hold to close on).
 */
function ownerTopupRefusal(b, evidence) {
  const reach = topupReach(b, evidence);
  if (reach.owner) return null;
  if (reach.hold) return { error: heldRefusal(reach.label), close: !(reach.hold === 'evidence' && evidence?.error), why: reach.hold };
  if (reach.owed && reach.label) return { error: heldRefusal(reach.label), close: false, why: 'not_waiting' };
  return { error: NO_LONGER_NEEDED, close: true, why: reach.owed ? 'not_waiting' : 'not_owed' };
}

/**
 * The owner's OK for a top-up over a cap. It runs the planner's own pre-pass
 * first: Stripe's top-up list is read (unreadable: nothing is moved), a top-up
 * Stripe already made for the booking is adopted, and the need is worked out
 * again with the same FIFO coverage. Nothing needed: the row is closed and
 * nothing moves. Less needed: the row's amount is lowered before its first
 * send. Refused, with the reason, while automatic bank transfers are off or
 * the floor is not active. Returns { ok, status, message, topupId } or
 * { ok: false, status?, error, message? }.
 */
export async function approveTopup(sb, stripe, bookingId, actor, { now, floorActive, enabled, balance, config } = {}) {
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
  const refusal = ownerTopupRefusal(booking, evidence);
  if (refusal) {
    if (refusal.close) {
      try {
        await closeUnsentRow(sb, row, { fromStatus: 'needs_owner_ok', nowMs, ref: booking.ref, why: refusal.why, eventSource: 'owner_dashboard' });
      } catch (err) {
        console.error('[easer-pay-in-stripe] approve: could not close the row', booking.ref, err?.message || err);
      }
    }
    return { ok: false, error: refusal.error };
  }

  const plan = await runTopupPlanner(sb, stripe, {
    nowMs, cfg, balance, floorActive: true, eventSource: 'owner_dashboard',
    target: { bookingId, actor, mode: 'approve', booking },
  });
  if (!plan.ok) return { ok: false, error: plan.error };
  const who = booking.assembler_name || 'The Easer';
  const created = plan.created[0];
  if (created) {
    const said = createdTopupWords(created.status, created.amountCents, booking.assembler_name);
    const lowered = created.storedCents > created.amountCents
      ? ` Only ${money(created.amountCents)} of the ${money(created.storedCents)} was still needed, so that is what Stripe was asked for.`
      : '';
    return said.ok
      ? { ok: true, status: created.status, topupId: created.topupId, message: `${said.message}${lowered}` }
      : { ok: false, status: created.status, topupId: created.topupId, error: said.message };
  }
  const refused = plan.refused[0];
  if (refused) {
    return { ok: false, status: 'refused', error: refusedTopupWords(refused, { nowMs, cfg, weekCents: plan.weekCents }) };
  }
  const skipped = plan.skipped[0];
  if (!skipped) return { ok: false, error: NO_LONGER_NEEDED };
  if (skipped.why === 'stripe_no_answer') {
    return { ok: false, status: 'requested', error: skipped.error, ambiguous: true, message: requestNotAnsweredWords(skipped.amountCents, nowMs) };
  }
  if (skipped.why === 'covered' && skipped.closed) {
    return { ok: true, status: 'not_needed', message: `Nothing was moved. Stripe already has, or is receiving, enough to pay ${who} for ${booking.ref}.` };
  }
  if (skipped.why === 'adopted') return adoptedTopupResult(skipped, who);
  const SKIPPED = {
    already_approved: 'This transfer was already approved.',
    no_waiting_row: 'There is no bank transfer waiting for your OK on this booking.',
    floor_not_active: FLOOR_NOT_ACTIVE_REFUSAL,
    stripe_unreadable: STRIPE_UNREADABLE_REFUSAL,
  };
  return { ok: false, status: 'skipped', error: SKIPPED[skipped.why] || `Nothing was moved: ${String(skipped.why).replace(/_/g, ' ')}.` };
}

// What the owner is told when Stripe answered a new top-up. Stripe can answer
// failed or canceled at once: then no money moved (Article 16).
function createdTopupWords(status, amountCents, easerName) {
  const amt = money(amountCents);
  const who = easerName || 'The Easer';
  if (status === 'succeeded') return { ok: true, message: `${amt} arrived in Stripe. ${who} is paid at the start of the next hour.` };
  if (status === 'pending') return { ok: true, message: `Stripe is moving ${amt} from your bank. ${who} is paid when it arrives.` };
  return { ok: false, message: `Stripe did not move ${amt} from your bank. Stripe's answer: ${FUNDING_STATUS_LABELS[status] || status}. Live Ops shows it.` };
}

/** A top-up Stripe already had for the booking, recorded now. */
function adoptedTopupResult(skipped, who) {
  const amt = money(skipped.amountCents);
  return { ok: true, status: skipped.status, adopted: true, message: skipped.status === 'succeeded'
    ? `${amt} had already arrived in Stripe for this payout. It is recorded now and nothing new was asked. ${who} is paid at the start of the next hour.`
    : `Stripe is already moving ${amt} from your bank for this payout. It is recorded now and nothing new was asked. ${who} is paid when it arrives.` };
}

/**
 * The owner's sentence for a top-up Stripe just refused (Try again now,
 * Approve): the cause in the owner's words, the step and when we ask again.
 * A reused-key refusal is worded as unknown: the first request may have moved
 * money. refused: the planner's entry { amountCents, error, code }.
 */
function refusedTopupWords(refused, { nowMs, cfg, weekCents }) {
  const row = { status: 'refused', amount_cents: refused.amountCents, failure_message: refused.error, failure_code: refused.code || null, resolved_at: isoAt(nowMs) };
  const next = topupNextSentence(row, {
    now: nowMs, topupEnabled: true, floorActive: true, retryHours: cfg.retryHours,
    maxCents: cfg.maxCents, weeklyMaxCents: cfg.weeklyMaxCents, weekCents,
  });
  const what = topupOutcomeUnknown(row)
    ? unknownOutcomeWords(row, money(row.amount_cents))
    : `Stripe did not move ${money(row.amount_cents)} from your bank: ${topupFailureReason(row.failure_message || row.failure_code)}.`;
  return `${what}${next ? ` ${next}` : ''}`;
}

/**
 * The owner's Try again now, for a booking whose latest bank transfer moved no
 * money: Stripe refused it, or it failed, was canceled or was returned. The
 * planner reads Stripe's own top-up list first: one Stripe already made for
 * this booking is adopted and nothing new is asked. Otherwise it works out the
 * amount exactly as the hourly run would and makes a new row under a new key;
 * over a cap that row waits for Approve bank transfer. Like every top-up it
 * needs bank transfers on and the floor active.
 * Returns { ok, status, message } or { ok: false, status?, error, message? }.
 */
export async function retryTopup(sb, stripe, bookingId, actor, { now, floorActive, balance, enabled, config } = {}) {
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
    const open = (history || []).find(r => OPEN_FUNDING_STATUSES.includes(r.status));
    return { ok: false, error: open?.status === 'needs_owner_ok'
      ? 'A bank transfer for this payout already waits for your OK. Press Approve bank transfer in Live Ops.'
      : `A bank transfer for this payout is already open (${FUNDING_STATUS_LABELS[open?.status] || 'open'}). Nothing else was moved.` };
  }
  if (!before.latest || !RETRIABLE_FUNDING_STATUSES.includes(before.latest.status)) {
    return { ok: false, error: 'There is no refused or failed bank transfer to try again on this booking.' };
  }

  const plan = await runTopupPlanner(sb, stripe, {
    nowMs, cfg, balance, floorActive: true, eventSource: 'owner_dashboard',
    target: { bookingId, actor, mode: 'retry', booking },
  });
  if (!plan.ok) return { ok: false, error: plan.error };
  const who = booking.assembler_name || 'The Easer';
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
    const said = createdTopupWords(created.status, created.amountCents, booking.assembler_name);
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
  if (skipped.why === 'stripe_no_answer') {
    await record(skipped, 'no_answer');
    return { ok: false, status: 'requested', error: skipped.error, ambiguous: true, message: requestNotAnsweredWords(skipped.amountCents, nowMs) };
  }
  // Stripe already had a top-up for this booking that was never recorded.
  if (skipped.why === 'adopted') return adoptedTopupResult(skipped, who);
  const SKIPPED = {
    raced: 'Another bank transfer for this payout was just requested. Nothing else was moved.',
    covered: skipped.unrecordedPendingCents > 0
      ? `Nothing was moved. A ${money(skipped.unrecordedPendingCents)} bank transfer added in Stripe is on its way and covers this.`
      : 'Nothing was moved. Stripe has, or is already receiving, enough to pay this Easer.',
    too_soon: `Nothing was moved. A bank transfer starts once a payout has waited ${cfg.afterHours} hours.`,
    open: 'A bank transfer for this payout is already open. Nothing else was moved.',
    not_retriable: 'There is no refused or failed bank transfer to try again on this booking.',
    floor_not_active: FLOOR_NOT_ACTIVE_REFUSAL,
    stripe_unreadable: STRIPE_UNREADABLE_REFUSAL,
    stripe_topup_found: `Nothing new was asked. Stripe already has a bank transfer for this booking${skipped.topupId ? ` (${skipped.topupId})` : ''}.`,
  };
  return { ok: false, status: 'skipped', error: SKIPPED[skipped.why] || `Nothing was moved: ${String(skipped.why).replace(/_/g, ' ')}.` };
}

// ── 6. Owner reads ──────────────────────────────────────────────────────────

/**
 * Read-only: can this booking's payout be sent at the next hourly run?
 * state: pending_charge | covered | short | unknown. When short: topup is the
 * planner's route (previewTopupRoute), with topupRetryAt for 'retry_later' and
 * topupNext, the owner sentence for the routes that carry one.
 */
export async function previewReleaseFunding(sb, stripe, booking, { now } = {}) {
  const nowMs = toMs(now);
  const dueCents = easerPayoutDueCents(booking);
  const base = { dueCents, availableCents: null, topupEnabled: autoTopupEnabled(), floorEnabled: heldPayFloorEnabled(), floorActive: false, topup: 'off', topupRetryAt: null, topupNext: null };
  try {
    const settlement = await resolveChargeSettlement(sb, stripe, booking, { now: nowMs, cache: false });
    if (settlement.settled === false) return { ...base, state: 'pending_charge' };
    if (settlement.settled == null) return { ...base, state: 'unknown' };
    const balance = await readPlatformBalance(stripe);
    if (balance.availableCents >= dueCents) return { ...base, availableCents: balance.availableCents, state: 'covered' };
    const floorActive = await heldPayFloorActive(sb);
    const route = base.topupEnabled && floorActive
      ? await previewTopupRoute(sb, stripe, booking, { shortCents: dueCents - Math.max(0, balance.availableCents), nowMs, balance })
      : { route: 'off' };
    return {
      ...base, availableCents: balance.availableCents, state: 'short', floorActive,
      topup: route.route, topupRetryAt: route.retryAt || null, topupNext: route.next || null,
    };
  } catch {
    return { ...base, state: 'unknown' };
  }
}

// What planAndCreateTopups will do with this shortfall, read with the same
// rules (topupRetryState, topupOverCap, and Stripe's own top-up list with the
// planner's coverage). Returns { route, retryAt?, next? }:
//   auto         moved from the bank by itself at the next run;
//   retry_later  Stripe refused the latest bank transfer and the planner asks
//                again at retryAt (next: the step, if known, and when);
//   try_again    the latest failed, was canceled or returned, or its outcome is
//                not known: only the owner's Try again now asks (next says so);
//   needs_ok     waits for the owner's OK: over a cap, or a transfer already
//                waiting for it;
//   covered      Stripe already has, or is receiving, enough (next says what);
//   unchecked    Stripe's top-up list could not be read: no time is promised.
// Unknown reads 'needs_ok'.
async function previewTopupRoute(sb, stripe, booking, { shortCents, nowMs, balance }) {
  const cfg = autoTopupConfig();
  let plan;
  try {
    const { data: history, error } = await sb.from('easer_pay_funding')
      .select(FUNDING_HISTORY_SELECT).eq('booking_id', booking.id);
    if (error) return { route: 'needs_ok' };
    const retry = topupRetryState(history, { now: nowMs, retryHours: cfg.retryHours });
    const weekCents = await readTopupWeekCents(sb, nowMs);
    const ctx = {
      now: nowMs, topupEnabled: true, floorActive: true, retryHours: cfg.retryHours,
      maxCents: cfg.maxCents, weeklyMaxCents: cfg.weeklyMaxCents, weekCents,
    };
    if ((history || []).some(r => r.status === 'needs_owner_ok')) {
      plan = { route: 'needs_ok' };
    } else if (retry.state === 'owner') {
      plan = { route: 'try_again', next: [lastTransferWhat(retry.latest), topupNextSentence(retry.latest, ctx)].filter(Boolean).join(' ') };
    } else if (retry.state === 'wait') {
      plan = { route: 'retry_later', retryAt: retry.retryAt, next: topupNextSentence(retry.latest, ctx) };
    } else {
      plan = { route: topupOverCap(shortCents, weekCents, cfg) === false ? 'auto' : 'needs_ok' };
    }
  } catch {
    return { route: 'needs_ok' };
  }
  // About to promise a bank transfer: Stripe's own list first, with the
  // planner's coverage (one formula).
  const cover = coverageWords(await readTopupCoverage(sb, stripe, { nowMs, include: [booking], balance }), booking);
  if (cover?.covered) return { route: 'covered', next: cover.sentence };
  if (cover) return { route: 'unchecked', next: `${cover.sentence} Live Ops shows what happens next within the hour.` };
  return plan;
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
 * (readTopupCoverage, read only when a promise is about to be made) }.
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
  if (fundingRow) {
    const said = fundingRowWords(fundingRow, booking, { ...ctx, ref: null, tail: false });
    if (said?.text) parts.push(said.text);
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
  if (row.status === 'succeeded') return { text: `${amt} arrived from your bank. The Easer is paid at the next hourly run.`, action: null };
  if (RETRIABLE_FUNDING_STATUSES.includes(row.status)) return retriableWords(row, b, ctx);
  return null;
}

/** A Stripe refusal in the owner's words: Stripe's own message, or its code as words. */
export function stripeReasonForOwner(reason) {
  const text = String(reason || '').trim();
  if (!text) return 'Stripe gave no reason';
  if (/^[a-z0-9_]+$/.test(text)) return text.replace(/_/g, ' ');
  return text.replace(/\.+$/, '').slice(0, 240);
}

// Stripe's top-up refusals we know: the short cause the owner reads in place
// of Stripe's text (which stays in the audit and the cron log), and the step
// that fixes it. One entry per message; an unknown message gets Stripe's own
// words and no step (Article 16).
const KNOWN_TOPUP_REFUSALS = Object.freeze([
  {
    // A top-up from a bank Stripe has not verified for adding funds
    // (2026-12-20, AAE-JMVJPSQXFJ).
    match: /bank account has not been verified|verify your bank account/i,
    cause: 'Stripe has not verified your bank for adding funds',
    step: 'Verify the bank in Stripe: open Balance > Add to balance. Stripe sends two small deposits marked ACCTVERIFY within 1-2 business days; enter both amounts under Balance and press Verify account. Then press Try again now in Live Ops.',
  },
]);

function knownTopupRefusal(failureMessage) {
  const text = String(failureMessage || '');
  return KNOWN_TOPUP_REFUSALS.find(k => k.match.test(text)) || null;
}

/**
 * The step that fixes a refused top-up, read from Stripe's own message. An
 * unknown message gets no step. A reused-key refusal needs no step of the
 * owner's: Try again now reads Stripe's list and adopts a top-up already made.
 */
export function topupRefusalNextStep(failureMessage) {
  return knownTopupRefusal(failureMessage)?.step || null;
}

/** The short owner cause for a refusal we know, or null. */
export function topupRefusalCause(failureMessage) {
  return knownTopupRefusal(failureMessage)?.cause || null;
}

/** Why a top-up moved no money, in the owner's words: the known cause, else Stripe's. */
function topupFailureReason(reason) {
  return topupRefusalCause(reason) || stripeReasonForOwner(reason);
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

/** Right after a request Stripe did not answer: its own key goes again at the next run. */
function requestNotAnsweredWords(amountCents, now) {
  return `Stripe has not answered the request to move ${money(amountCents)} from your bank yet. We send the same request again at ${ownerRunTime(nextFloorRunAt(now))}; nothing new is asked.`;
}

/**
 * A request Stripe has not answered yet (no top-up id), read with syncTopups'
 * own rule (unansweredRequestPlan) for the next run. Never "on its way":
 * nothing says money moved. ctx: { now, topupEnabled, floorActive, evidence }.
 */
function unansweredRequestWords(row, b, ctx = {}) {
  const run = nextFloorRunAt(ctx.now);
  const qualifies = Boolean(ctx.topupEnabled && ctx.floorActive && topupReach(b, ctx.evidence).owner);
  if (unansweredRequestPlan(row, { nowMs: Date.parse(run), qualifies }) === 'resend') {
    return requestNotAnsweredWords(row.amount_cents, ctx.now);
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
 * coverage. action: the button the server would honour, or null.
 */
function needsOkWords(row, b, ctx = {}) {
  const amt = money(row.amount_cents);
  const who = b?.assembler_name || 'The Easer';
  const ref = ctx.ref || null;
  const lead = `Moving ${amt} from your bank to pay ${who}${ref ? ` for ${ref}` : ''}`;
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
  const cover = coverageWords(ctx.coverage, b);
  if (cover?.covered) return { text: `${lead} is not needed now. ${cover.sentence}`, action: null };
  if (cover) return { text: `${lead} needs your OK. ${cover.sentence}`, action: null };
  // The booking line already opens with the account (fundingStatusForOwner).
  const notReady = reach.auto || !ref ? '' : ` ${who}'s Stripe account is not ready, so the money waits in Stripe until it is.`;
  return {
    text: ref
      ? `Move ${amt} from your bank to pay ${who} for ${ref}?${notReady}`
      : `${lead} needs your OK: press Approve bank transfer in Live Ops.${notReady}`,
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
 * action: the button the server would honour, or null.
 */
function retriableWords(row, b, ctx = {}) {
  const amt = money(row.amount_cents);
  const ref = ctx.ref || null;
  const forRef = ref ? ` for ${ref}` : '';
  const who = b?.assembler_name || 'The Easer';
  let what;
  if (topupOutcomeUnknown(row)) what = unknownOutcomeWords(row, amt, ref);
  else if (row.status === 'canceled') what = `The ${amt} transfer from your bank${forRef} was canceled.`;
  else if (row.status === 'reversed') {
    what = ref ? `Your bank returned the ${amt} moved for ${ref}. Stripe will take it from your bank account.` : `Your bank returned the ${amt}.`;
  } else what = `Stripe did not move ${amt} from your bank${forRef}: ${topupFailureReason(row.failure_message || row.failure_code)}.`;

  const reach = topupReach(b, ctx.evidence);
  if (!reach.owner) return { text: reach.label ? `${what} ${heldSentence(reach.label)}` : what, action: null };
  // Money alone pays it only when nothing but money holds it (reach.auto).
  const tail = ctx.tail && reach.auto ? ` ${who} is paid when Stripe has the full amount.` : '';
  const live = Boolean(ctx.topupEnabled && ctx.floorActive);
  const cover = live ? coverageWords(ctx.coverage, b) : null;
  if (cover) return { text: `${what} ${cover.sentence}${tail}`, action: null };
  if (!reach.auto) {
    // The Easer's Stripe account is not ready: the hourly run does not ask;
    // the owner can, and the money then waits in Stripe.
    // The booking line already opens with the account (fundingStatusForOwner).
    const account = ref ? `${who}'s Stripe account is not ready, so nothing is asked again by itself.` : 'Nothing is asked again by itself.';
    return live
      ? { text: `${what} ${account} Try again now in Live Ops asks Stripe, and the money waits in Stripe until the account is ready.`, action: 'retry_easer_pay_topup' }
      : { text: `${what} ${heldSentence(reach.label)}`, action: null };
  }
  const next = ctx.topupEnabled ? topupNextSentence(row, {
    now: ctx.now, topupEnabled: true, floorActive: ctx.floorActive, retryHours: ctx.retryHours,
    maxCents: ctx.maxCents, weeklyMaxCents: ctx.weeklyMaxCents, weekCents: ctx.weekCents,
  }) : null;
  return { text: `${what}${next ? ` ${next}` : ''}${tail}`, action: live ? 'retry_easer_pay_topup' : null };
}

/**
 * What happens next after a bank transfer that moved no money, in the owner's
 * words, read with the planner's own rules (topupRetryState, topupOverCap).
 *   Bank transfers off: null (nothing is asked again).
 *   Floor not active: no time and no button; the transfer waits for the floor.
 *   Refused: the step that fixes a known cause, and when we ask Stripe again,
 *     or, over a cap, when it comes back for the owner's OK.
 *   Failed, canceled or returned: only Try again now asks again. When Stripe
 *     never answered (or refused a reused key), it checks Stripe first.
 * Without a known 7-day total no time is promised.
 * ctx: { now, topupEnabled, floorActive, retryHours, maxCents, weeklyMaxCents, weekCents }.
 */
export function topupNextSentence(row, {
  now, topupEnabled = false, floorActive = false, retryHours, maxCents, weeklyMaxCents, weekCents = null,
} = {}) {
  if (!topupEnabled || !row || !RETRIABLE_FUNDING_STATUSES.includes(row.status)) return null;
  if (!floorActive) return FLOOR_WAIT_SENTENCE;
  // The planner's own rule decides what is promised (Rule 2).
  const { state, retryAt } = topupRetryState([row], { now, retryHours });
  const step = row.status === 'refused' ? topupRefusalNextStep(row.failure_message) : null;
  const amt = money(row.amount_cents);
  const overCap = topupOverCap(row.amount_cents, weekCents, { maxCents, weeklyMaxCents });
  if (state === 'owner') {
    const ask = topupOutcomeUnknown(row)
      ? 'We check Stripe for an earlier bank transfer for this booking before asking again; press Try again now in Live Ops.'
      : 'We do not retry it automatically; press Try again now in Live Ops to ask Stripe again.';
    const cap = overCap === true ? ` ${amt} is over the bank-transfer limit, so it comes back for your OK before Stripe is asked.` : '';
    return [step, `${ask}${cap}`].filter(Boolean).join(' ');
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
  connect_not_ready: "Easer's Stripe account not ready",
  in_hold_window: 'Sends automatically',
});

/** What each bank transfer (top-up) state is called on the owner's screens. */
export const FUNDING_STATUS_LABELS = Object.freeze({
  requested: 'Asked Stripe',
  needs_owner_ok: 'Needs your OK',
  pending: 'On its way from your bank',
  succeeded: 'Arrived in Stripe',
  used: 'Paid the Easer',
  failed: 'Failed',
  canceled: 'Canceled',
  reversed: 'Returned by your bank',
  refused: 'Refused by Stripe',
  not_needed: 'Not needed',
});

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
 * { ok, errors, availableCents, pendingCents, floor, owed, shortfallCents, topups, nextRunAt }.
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
    nextRunAt: nextFloorRunAt(nowMs),
  };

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
      reasonLabel: r.reason === 'evidence' && r.evidenceUnchecked ? EVIDENCE_UNREADABLE_LABEL : (OWED_REASON_LABELS[r.reason] || r.reason),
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
      .select('id, booking_id, seq, status, amount_cents, due_cents, expected_available_at, failure_message, created_at')
      .in('status', OPEN_FUNDING_STATUSES)
      .order('created_at', { ascending: true })
      .limit(100);
    throwIfError(error, 'Bank transfers could not be read');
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
      statusLabel: FUNDING_STATUS_LABELS[r.status] || r.status,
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
  // What evidenceHoldActive reads (the one completion-photo rule).
  'assembler_id', 'job_started_at',
].join(', ');

function stillOwed(b) {
  return Boolean(b) && b.payout_status === 'pending' && !b.stripe_transfer_id && easerPayoutDueCents(b) > 0;
}

/**
 * Pure: the Live Ops alerts about Easer pay kept in Stripe. Every alert names
 * its booking (ref, bookingId); an alert about several bookings carries them
 * in rows, and its amount is the sum of those rows. evidence: bookingId ->
 * evidenceHoldActive verdict (none for a booking with a photo request holds).
 * coverage: readTopupCoverage, read only when an alert is about to promise a
 * bank transfer (a time, Try again now, or Approve).
 */
export function buildEaserPayAlerts({
  now, bookings = [], funding = [], transferReasons = new Map(), availableCents = null,
  floorDecision = null, floorComputed = null, floorEnabled = false, floorMaxCents = 500000,
  topupEnabled = false, topupRetryHours = null, floorActive = false,
  topupMaxCents = null, topupWeeklyMaxCents = null, topupWeekCents = null,
  evidence = new Map(), coverage = null,
} = {}) {
  const nowMs = toMs(now);
  const alerts = [];
  const byId = new Map(bookings.map(b => [b.id, b]));
  const who = b => b?.assembler_name || 'The Easer';
  const ctx = {
    now: nowMs, topupEnabled, floorActive, retryHours: topupRetryHours,
    maxCents: topupMaxCents, weeklyMaxCents: topupWeeklyMaxCents, weekCents: topupWeekCents, coverage,
  };

  // Bank transfers: the latest row per booking decides.
  const latestFunding = new Map();
  for (const row of funding) {
    const prev = latestFunding.get(row.booking_id);
    if (!prev || Number(row.seq) > Number(prev.seq)) latestFunding.set(row.booking_id, row);
  }
  const ownedByFundingAlert = new Set();
  for (const row of latestFunding.values()) {
    const b = byId.get(row.booking_id);
    const ref = b?.ref || '';
    if (row.status === 'needs_owner_ok' && stillOwed(b) && !isPayoutPaused(b)) {
      ownedByFundingAlert.add(row.booking_id);
      // One sentence for the alert and the booking line (needsOkWords); the
      // button only where approveTopup would move the money.
      const said = needsOkWords(row, b, { ...ctx, ref, evidence: evidence.get(b.id) });
      alerts.push({
        type: 'easer_pay_topup_needs_ok', severity: 'high', ref, bookingId: row.booking_id,
        message: said.text,
        action: said.action || 'review_timeline',
      });
    } else if (RETRIABLE_FUNDING_STATUSES.includes(row.status) && stillOwed(b) && !isPayoutPaused(b)) {
      // The latest bank transfer moved no money (retriableWords: the same
      // sentence as the booking line, read with the planner's rules).
      ownedByFundingAlert.add(row.booking_id);
      const said = retriableWords(row, b, { ...ctx, ref, tail: true, evidence: evidence.get(b.id) });
      alerts.push({
        type: `easer_pay_topup_${row.status}`, severity: 'critical', ref, bookingId: row.booking_id,
        message: said.text,
        action: said.action || 'review_timeline',
      });
    }
  }
  for (const row of funding) {
    if (row.status !== 'reversed') continue;
    // Already the booking's one alert above.
    if (ownedByFundingAlert.has(row.booking_id) && latestFunding.get(row.booking_id) === row) continue;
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

  // Payouts waiting for Stripe funds, and transfers Stripe refused.
  for (const b of bookings) {
    if (!stillOwed(b) || isPayoutPaused(b) || b.payout_mode_snapshot !== 'stripe_connect') continue;
    const due = easerPayoutDueCents(b);
    if (waitingForStripeFunds(b)) {
      // Money must be the only thing holding it; any other hold has its own alert.
      if (owedReason(b, { connectReady: null, evidence: evidence.get(b.id) }) !== 'waiting_funds') continue;
      if (ownedByFundingAlert.has(b.id)) continue;
      const waitedMs = nowMs - new Date(b.connect_transfer_waiting_since).getTime();
      const open = latestFunding.get(b.id);
      let tail;
      if (open && open.status === 'requested' && !open.stripe_topup_id) {
        // Stripe has not answered: nothing says money is on its way.
        tail = unansweredRequestWords(open, b, { ...ctx, evidence: evidence.get(b.id) });
      } else if (open && ['requested', 'pending'].includes(open.status)) {
        const expected = ownerDate(open.expected_available_at);
        tail = `${money(open.amount_cents)} is on its way from your bank${expected ? `, expected ${expected}` : ''}.`;
      } else if (open && open.status === 'succeeded') {
        tail = `${money(open.amount_cents)} arrived from your bank. It is sent at the start of the next hour.`;
      } else if (availableCents != null && availableCents >= due) {
        tail = 'It is sent at the start of the next hour.';
      } else {
        tail = 'It is sent when Stripe has the full amount.';
      }
      alerts.push({
        type: 'easer_payout_waiting_funds',
        severity: Number.isFinite(waitedMs) && waitedMs > 72 * HOUR_MS ? 'critical' : 'high',
        ref: b.ref, bookingId: b.id,
        message: `${who(b)}'s ${money(due)} for ${b.ref} is approved.${availableCents != null ? ` Stripe has ${signedMoney(availableCents)}.` : ''} ${tail}`,
        action: 'review_timeline',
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
  return alerts;
}

/**
 * Reads what buildEaserPayAlerts needs. Returns { ok, enabled, alerts, error }.
 * enabled is false when Stripe Connect is off (nothing is kept in Stripe). ok
 * is false when a read failed (for example migration 141 is missing); Live Ops
 * then keeps showing the raw financial failures it would otherwise replace.
 * stripe: a client, or omitted to make one from STRIPE_SECRET_KEY.
 */
export async function loadEaserPayAlerts(sb, { now, stripe } = {}) {
  const nowMs = toMs(now);
  if (!isStripeConnectEnabled()) return { ok: true, enabled: false, alerts: [], error: null };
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
    const topupReads = await loadTopupContext(sb, nowMs, topCfg);
    const evidence = await loadEvidenceVerdicts(sb, [...bookings.values()]);
    const coverage = await coverageForPromises(sb, stripe, {
      nowMs, bookings, funding, evidence, availableCents,
      live: topCfg.enabled && topupReads.floorActive,
    });
    const alerts = buildEaserPayAlerts({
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
    });
    return { ok: true, enabled: true, alerts, error: null };
  } catch (err) {
    return { ok: false, enabled: true, alerts: [], error: isSchemaMissingError(err.cause) ? 'Migration 141 is not applied' : (err?.message || String(err)) };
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
  const { data: fundingRows } = await sb.from('easer_pay_funding')
    .select(FUNDING_HISTORY_SELECT)
    .eq('booking_id', bookingId)
    .order('seq', { ascending: false })
    .limit(1);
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
  const topupReads = await loadTopupContext(sb, nowMs, topCfg);
  const latest = (fundingRows || [])[0] || null;
  const evidence = await loadEvidenceVerdicts(sb, [booking]);
  const coverage = await coverageForPromises(sb, stripe, {
    nowMs, bookings: new Map([[booking.id, booking]]), funding: latest ? [latest] : [], evidence, availableCents,
    live: topCfg.enabled && topupReads.floorActive,
  });
  const line = fundingStatusForOwner(booking, latest, {
    availableCents, stripeReason, now: nowMs, topupEnabled: topCfg.enabled, retryHours: topCfg.retryHours,
    floorActive: topupReads.floorActive, maxCents: topCfg.maxCents, weeklyMaxCents: topCfg.weeklyMaxCents,
    weekCents: topupReads.weekCents, evidence: evidence.get(booking.id), coverage,
  });
  return { ok: true, line, error: null };
}

/**
 * Stripe's top-up list and the planner's coverage, read once per request and
 * only when an owner sentence is about to promise a bank transfer: bank
 * transfers on, the floor active, and a booking whose latest transfer waits
 * for the owner's OK or moved no money, still owed, not paused, and within
 * the owner's reach (topupReach). null when no promise is about to be made.
 * bookings: Map id -> booking; funding: rows, the latest per booking decides.
 */
async function coverageForPromises(sb, stripe, { nowMs, bookings, funding, evidence, availableCents, live }) {
  if (!live) return null;
  const latest = new Map();
  for (const row of funding || []) {
    const prev = latest.get(row.booking_id);
    if (!prev || Number(row.seq) > Number(prev.seq)) latest.set(row.booking_id, row);
  }
  const include = [];
  for (const row of latest.values()) {
    const b = bookings.get(row.booking_id);
    if (!b || !stillOwed(b) || isPayoutPaused(b)) continue;
    if (row.status !== 'needs_owner_ok' && !RETRIABLE_FUNDING_STATUSES.includes(row.status)) continue;
    if (!topupReach(b, evidence?.get(b.id)).owner) continue;
    include.push(b);
  }
  if (!include.length) return null;
  const balance = availableCents != null ? { availableCents } : null;
  return readTopupCoverage(sb, stripe, { nowMs, include, balance });
}

/**
 * What the owner's words about a bank transfer need to match the planner:
 * whether the floor is active (heldPayFloorActive, the planner's own check)
 * and the 7-day total the caps read. Read only while bank transfers are on.
 * weekCents is null when unreadable, and then no time is promised.
 */
async function loadTopupContext(sb, nowMs, cfg = autoTopupConfig()) {
  if (!cfg.enabled) return { floorActive: false, weekCents: null };
  const floorActive = await heldPayFloorActive(sb);
  let weekCents = null;
  try { weekCents = await readTopupWeekCents(sb, nowMs); } catch { weekCents = null; }
  return { floorActive, weekCents };
}
