// Easer pay that must stay in Stripe.
//
// This module is the one owner (Article 1) of three money rules:
//   1. Which Easer payouts are owed and must not leave Stripe for the bank
//      (loadEaserPayInStripe), and the platform minimum balance that keeps them
//      in Stripe (computeHeldPayFloor, applyHeldPayFloor).
//   2. When a held payout is short because its charge was already paid out to
//      the bank, the automatic top-up that brings the shortfall back
//      (planAndCreateTopups, syncTopups, approveTopup), and when one that did
//      not move money is asked again (topupRetryState, retryTopup).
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
  'easer_bonus_cents', 'easer_reimbursement_cents', 'completed_at', 'cancelled_at',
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

function owedReason(b, { connectReady }) {
  if (isPayoutPaused(b)) return 'paused';
  if (b.financial_reconciliation_required_at) return 'reconciliation';
  if (disputeOpen(b)) return 'dispute';
  if (b.damage_review_status === 'review_required') return 'damage';
  if (b.status !== 'cancelled' && !connectPaymentReleasable(b)) return 'review';
  if (b.status !== 'cancelled' && b.evidence_requested_at) return 'evidence';
  if (connectReady === false || b.connect_transfer_last_error === CONNECT_NOT_READY_TEXT) return 'connect_not_ready';
  if (b.connect_transfer_waiting_since) return 'waiting_funds';
  // Inside the hold window, or past it and about to be sent by the hourly run.
  return 'in_hold_window';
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
      reason: owedReason(b, { connectReady: readiness.has(b.assembler_id) ? readiness.get(b.assembler_id) : null }),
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
    .select('id, booking_id, seq, status, amount_cents, failure_message, created_at, updated_at, resolved_at')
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

async function createTopupForRow(sb, stripe, row, { ref, nowMs }) {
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
    if (['failed', 'canceled', 'reversed'].includes(fields.status)) patch.resolved_at = isoAt(nowMs);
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
        eventType: 'easer_pay_topup_refused', eventSource: 'cron_held_pay_floor',
        bookingId: row.booking_id, idempotencyKey: row.idempotency_key, status: 'failed',
        metadata: { ref, amount: row.amount_cents, code: stripeErrorCode(err) }, error: String(err?.message || err).slice(0, 500),
      });
      return { ok: false, status: 'refused', error: err?.message || String(err) };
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

function waitingRowEligible(b) {
  return b
    && b.payout_status === 'pending'
    && !b.stripe_transfer_id
    && !isPayoutPaused(b)
    && !b.financial_reconciliation_required_at
    && !disputeOpen(b)
    && b.damage_review_status !== 'review_required'
    && connectPaymentReleasable(b)
    && easerPayoutDueCents(b) > 0;
}

const TOPUP_BOOKING_SELECT = 'id, ref, status, assembler_name, assembler_due, cancellation_easer_due_cents, easer_bonus_cents, easer_reimbursement_cents, payment_status, payout_status, payout_review_status, stripe_dispute_id, stripe_dispute_status, damage_review_status, financial_reconciliation_required_at, payout_paused_at, stripe_transfer_id, connect_transfer_waiting_since';

/**
 * Pull a short Easer payout's shortfall back from the bank. Runs only when
 * EASER_PAY_AUTO_TOPUP_ENABLED is true. A booking whose latest top-up Stripe
 * refused is asked again once topupRetryState says it is due; one whose latest
 * top-up failed, was canceled or was returned waits for the owner.
 * Returns { ok, created, needsOk, refused, skipped, error }.
 */
export async function planAndCreateTopups(sb, stripe, { enabled, now, config, balance, floorActive } = {}) {
  const nowMs = toMs(now);
  const cfg = { ...autoTopupConfig(), ...(config || {}) };
  const isEnabled = enabled == null ? cfg.enabled : Boolean(enabled);
  if (!isEnabled) return { ok: true, enabled: false, floorActive: null, created: [], needsOk: [], refused: [], skipped: [], error: null };
  return runTopupPlanner(sb, stripe, { nowMs, cfg, balance, floorActive });
}

/**
 * The one top-up planner (Article 3): which waiting payouts get a top-up and
 * for how much (FIFO coverage, caps). ownerRetry { bookingId, actor } plans
 * that booking alone, for the owner's Try again now: every waiting payout still
 * consumes coverage in order, and the history gate is "the latest top-up did
 * not move money" instead of the automatic retry rule.
 */
async function runTopupPlanner(sb, stripe, { nowMs, cfg, balance, floorActive, ownerRetry = null }) {
  const out = { ok: true, enabled: true, floorActive: null, created: [], needsOk: [], refused: [], skipped: [], error: null };
  try {
    const { data: waitingRows, error } = await sb.from('bookings')
      .select(TOPUP_BOOKING_SELECT)
      .not('connect_transfer_waiting_since', 'is', null)
      .is('payout_paused_at', null)
      .eq('payout_status', 'pending')
      .is('stripe_transfer_id', null)
      .order('connect_transfer_waiting_since', { ascending: true })
      .limit(100);
    if (error) throw Object.assign(new Error(error.message || 'waiting rows unreadable'), { cause: error });

    const rows = (waitingRows || []).filter(waitingRowEligible);
    if (!rows.length) return out;

    // Only while Stripe keeps owed Easer pay back from bank deposits.
    out.floorActive = floorActive == null ? await heldPayFloorActive(sb) : Boolean(floorActive);
    if (!out.floorActive) {
      out.skipped = rows.filter(b => !ownerRetry || b.id === ownerRetry.bookingId).map(b => ({ ref: b.ref, why: 'floor_not_active' }));
      return out;
    }

    const funding = await openFundingByBooking(sb, rows.map(r => r.id));
    const platform = balance || await readPlatformBalance(stripe);

    // Money already on its way counts as covered.
    const { data: openTopups, error: openErr } = await sb.from('easer_pay_funding')
      .select('id, amount_cents, status')
      .in('status', ['pending', 'succeeded']);
    if (openErr) throw Object.assign(new Error(openErr.message), { cause: openErr });
    const covered = platform.availableCents + (openTopups || []).reduce((t, r) => t + (Number(r.amount_cents) || 0), 0);

    const { data: weekRows, error: weekErr } = await sb.from('easer_pay_funding')
      .select('amount_cents, status, created_at')
      .in('status', CAP_COUNTED_FUNDING_STATUSES)
      .gte('created_at', isoAt(nowMs - 7 * DAY_MS));
    if (weekErr) throw Object.assign(new Error(weekErr.message), { cause: weekErr });
    let weekCents = (weekRows || []).reduce((t, r) => t + (Number(r.amount_cents) || 0), 0);

    let cumulativeDue = 0;
    for (const b of rows) {
      const due = easerPayoutDueCents(b);
      // Every waiting row consumes coverage in FIFO order, funded or not.
      cumulativeDue += due;
      if (ownerRetry && b.id !== ownerRetry.bookingId) continue;
      const history = funding.get(b.id) || [];
      const retry = topupRetryState(history, { now: nowMs, retryHours: cfg.retryHours });
      if (retry.state === 'open') { out.skipped.push({ ref: b.ref, why: 'open' }); continue; }
      if (ownerRetry) {
        if (!retry.latest || !RETRIABLE_FUNDING_STATUSES.includes(retry.latest.status)) { out.skipped.push({ ref: b.ref, why: 'not_retriable' }); continue; }
      } else if (retry.state === 'owner') {
        out.skipped.push({ ref: b.ref, why: 'not_retried' }); continue;
      } else if (retry.state === 'wait') {
        out.skipped.push({ ref: b.ref, why: 'retry_later', retryAt: retry.retryAt }); continue;
      }
      const waitedMs = nowMs - new Date(b.connect_transfer_waiting_since).getTime();
      if (!(waitedMs >= cfg.afterHours * HOUR_MS)) { out.skipped.push({ ref: b.ref, why: 'too_soon' }); continue; }
      const need = Math.max(0, cumulativeDue - covered);
      const amount = Math.min(due, need);
      if (amount < 100) { out.skipped.push({ ref: b.ref, why: 'covered' }); continue; }

      const seq = history.reduce((m, r) => Math.max(m, Number(r.seq) || 0), 0) + 1;
      const overCap = amount > cfg.maxCents || weekCents + amount > cfg.weeklyMaxCents;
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
      if (ownerRetry && !overCap) {
        row.approved_by = String(ownerRetry.actor || 'owner').slice(0, 200);
        row.approved_at = isoAt(nowMs);
      }
      const { data: inserted, error: insertErr } = await sb.from('easer_pay_funding').insert(row).select('id, booking_id, seq, amount_cents, idempotency_key').single();
      if (insertErr) {
        if (isUniqueViolation(insertErr)) { out.skipped.push({ ref: b.ref, why: 'raced' }); continue; }
        throw Object.assign(new Error(insertErr.message), { cause: insertErr });
      }
      const entry = { ref: b.ref, bookingId: b.id, amountCents: amount, seq, idempotencyKey: row.idempotency_key };
      if (overCap) { out.needsOk.push(entry); continue; }
      const created = await createTopupForRow(sb, stripe, { ...row, ...inserted }, { ref: b.ref, nowMs });
      if (created.status === 'refused') out.refused.push({ ...entry, error: created.error });
      else if (created.ok) { out.created.push({ ...entry, topupId: created.topupId, status: created.status }); weekCents += amount; }
      else out.skipped.push({ ...entry, why: 'stripe_no_answer', error: created.error });
    }
    return out;
  } catch (err) {
    return { ...out, ok: false, error: isSchemaMissingError(err.cause) ? 'Migration 141 is not applied' : (err?.message || String(err)) };
  }
}

/**
 * Mirror every open top-up from Stripe (Rule 5: Stripe is the truth), retry a
 * request Stripe never answered (same key), and close rows whose booking no
 * longer needs them. Returns { ok, updated, reversed, error }.
 */
export async function syncTopups(sb, stripe, { now } = {}) {
  const nowMs = toMs(now);
  const out = { ok: true, updated: [], reversed: [], error: null };
  try {
    const { data, error } = await sb.from('easer_pay_funding')
      .select('id, booking_id, seq, status, amount_cents, stripe_topup_id, idempotency_key, created_at, updated_at')
      .in('status', ['requested', 'pending', 'succeeded', 'used'])
      .order('created_at', { ascending: true })
      .limit(200);
    if (error) throw Object.assign(new Error(error.message), { cause: error });
    const rows = (data || []).filter(r => r.status !== 'used'
      || (r.stripe_topup_id && nowMs - new Date(r.updated_at || r.created_at).getTime() < 30 * DAY_MS));
    if (!rows.length) return out;

    const ids = [...new Set(rows.map(r => r.booking_id))];
    const { data: bookings, error: bErr } = await sb.from('bookings')
      .select('id, ref, status, payment_status, payout_status, payout_review_status, payout_paused_at, stripe_transfer_id')
      .in('id', ids);
    if (bErr) throw Object.assign(new Error(bErr.message), { cause: bErr });
    const byId = new Map((bookings || []).map(b => [b.id, b]));

    for (const row of rows) {
      const booking = byId.get(row.booking_id) || null;
      const ref = booking?.ref || row.booking_id;
      if (!row.stripe_topup_id) {
        if (row.status !== 'requested') continue;
        // Never answered. Within Stripe's 24h key window, ask again with the
        // same key; it returns the same top-up if one was made.
        if (nowMs - new Date(row.created_at).getTime() < 23 * HOUR_MS) {
          const retried = await createTopupForRow(sb, stripe, row, { ref, nowMs });
          out.updated.push({ ref, status: retried.status });
        } else {
          await sb.from('easer_pay_funding').update({
            status: 'failed', failure_message: 'Stripe did not answer the request within 23 hours', updated_at: isoAt(nowMs), resolved_at: isoAt(nowMs),
          }).eq('id', row.id).eq('status', 'requested');
          out.updated.push({ ref, status: 'failed' });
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

/** The owner's OK for a top-up over a cap. */
export async function approveTopup(sb, stripe, bookingId, actor, { now, floorActive } = {}) {
  const nowMs = toMs(now);
  const floorOk = floorActive == null ? await heldPayFloorActive(sb) : Boolean(floorActive);
  if (!floorOk) {
    return { ok: false, error: FLOOR_NOT_ACTIVE_REFUSAL };
  }
  const { data: row, error } = await sb.from('easer_pay_funding')
    .select('id, booking_id, seq, status, amount_cents, idempotency_key')
    .eq('booking_id', bookingId)
    .eq('status', 'needs_owner_ok')
    .maybeSingle();
  if (error) return { ok: false, error: isSchemaMissingError(error) ? 'Migration 141 is not applied' : (error.message || String(error)) };
  if (!row) return { ok: false, error: 'There is no bank transfer waiting for your OK on this booking.' };

  const { data: booking, error: bErr } = await sb.from('bookings')
    .select('id, ref, status, assembler_due, cancellation_easer_due_cents, easer_bonus_cents, easer_reimbursement_cents, payment_status, payout_status, payout_review_status, stripe_dispute_id, stripe_dispute_status, damage_review_status, financial_reconciliation_required_at, payout_paused_at, stripe_transfer_id')
    .eq('id', bookingId)
    .maybeSingle();
  if (bErr || !booking) return { ok: false, error: bErr?.message || 'Booking not found' };
  if (!waitingRowEligible(booking)) {
    await sb.from('easer_pay_funding').update({ status: 'not_needed', updated_at: isoAt(nowMs), resolved_at: isoAt(nowMs) })
      .eq('id', row.id).eq('status', 'needs_owner_ok');
    return { ok: false, error: NO_LONGER_NEEDED };
  }
  const { data: claimed, error: claimErr } = await sb.from('easer_pay_funding')
    .update({ status: 'requested', approved_by: String(actor || 'owner').slice(0, 200), approved_at: isoAt(nowMs), updated_at: isoAt(nowMs) })
    .eq('id', row.id)
    .eq('status', 'needs_owner_ok')
    .select('id');
  if (claimErr) return { ok: false, error: claimErr.message || String(claimErr) };
  if (!claimed?.length) return { ok: false, error: 'This transfer was already approved.' };
  const created = await createTopupForRow(sb, stripe, row, { ref: booking.ref, nowMs });
  return created.ok
    ? { ok: true, status: created.status, topupId: created.topupId }
    : { ok: false, status: created.status, error: created.error };
}

/**
 * The owner's Try again now, for a booking whose latest bank transfer moved no
 * money: Stripe refused it, or it failed, was canceled or was returned. The
 * planner works out the amount exactly as the hourly run would and makes a new
 * row under a new key; over a cap that row waits for Approve bank transfer.
 * Like every top-up it needs bank transfers on and the floor active.
 * Returns { ok, status, message } or { ok: false, status?, error }.
 */
export async function retryTopup(sb, stripe, bookingId, actor, { now, floorActive, balance, enabled, config } = {}) {
  const nowMs = toMs(now);
  const cfg = { ...autoTopupConfig(), ...(config || {}) };
  if (!(enabled == null ? cfg.enabled : Boolean(enabled))) {
    return { ok: false, error: 'Nothing was moved. Bank transfers for Easer pay are off: EASER_PAY_AUTO_TOPUP_ENABLED is not true.' };
  }
  const floorOk = floorActive == null ? await heldPayFloorActive(sb) : Boolean(floorActive);
  if (!floorOk) return { ok: false, error: FLOOR_NOT_ACTIVE_REFUSAL };

  const unreadable = (err) => ({ ok: false, error: isSchemaMissingError(err) ? 'Migration 141 is not applied' : (err.message || String(err)) });
  const { data: booking, error: bErr } = await sb.from('bookings').select(TOPUP_BOOKING_SELECT).eq('id', bookingId).maybeSingle();
  if (bErr) return unreadable(bErr);
  if (!booking) return { ok: false, error: 'Booking not found' };
  if (isPayoutPaused(booking)) return { ok: false, error: 'Nothing was moved. This payout is paused; resume it from the booking first.' };
  if (!booking.connect_transfer_waiting_since || !waitingRowEligible(booking)) return { ok: false, error: NO_LONGER_NEEDED };

  const { data: history, error: hErr } = await sb.from('easer_pay_funding')
    .select('id, booking_id, seq, status, amount_cents, failure_message, created_at, updated_at, resolved_at')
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

  const plan = await runTopupPlanner(sb, stripe, { nowMs, cfg, balance, floorActive: true, ownerRetry: { bookingId, actor } });
  if (!plan.ok) return { ok: false, error: plan.error };
  const who = booking.assembler_name || 'The Easer';
  // A new row exists: record who asked, what it replaced and what Stripe said.
  const record = (entry, outcome) => writeFinancialAudit(sb, {
    eventType: 'easer_pay_topup_retry_requested', eventSource: 'owner_dashboard',
    bookingId, idempotencyKey: `${entry.idempotencyKey}-retry-requested`, status: 'processed',
    metadata: {
      ref: booking.ref, seq: entry.seq, amount: entry.amountCents, outcome,
      previousSeq: before.latest.seq, previousStatus: before.latest.status, actor: String(actor || 'owner').slice(0, 200),
    },
  });

  const created = plan.created[0];
  if (created) {
    await record(created, created.status);
    const amt = money(created.amountCents);
    if (created.status === 'succeeded') return { ok: true, status: created.status, message: `${amt} arrived in Stripe. ${who} is paid at the start of the next hour.` };
    if (created.status === 'pending') return { ok: true, status: created.status, message: `Stripe is moving ${amt} from your bank. ${who} is paid when it arrives.` };
    return { ok: false, status: created.status, error: `Stripe did not move ${amt} from your bank. Stripe's answer: ${FUNDING_STATUS_LABELS[created.status] || created.status}. Live Ops shows it.` };
  }
  const waiting = plan.needsOk[0];
  if (waiting) {
    await record(waiting, 'needs_owner_ok');
    return { ok: true, status: 'needs_owner_ok', message: `${money(waiting.amountCents)} is over the bank-transfer limit, so it now waits for your OK. Press Approve bank transfer in Live Ops.` };
  }
  const refused = plan.refused[0];
  if (refused) {
    await record(refused, 'refused');
    const next = topupNextSentence({ status: 'refused', failure_message: refused.error, resolved_at: isoAt(nowMs) }, { now: nowMs, topupEnabled: true, retryHours: cfg.retryHours });
    return { ok: false, status: 'refused', error: `Stripe did not move ${money(refused.amountCents)} from your bank: ${stripeReasonForOwner(refused.error)}.${next ? ` ${next}` : ''}` };
  }
  const skipped = plan.skipped[0];
  if (!skipped) return { ok: false, error: NO_LONGER_NEEDED };
  if (skipped.why === 'stripe_no_answer') {
    await record(skipped, 'no_answer');
    return { ok: false, status: 'requested', error: skipped.error, ambiguous: true };
  }
  const SKIPPED = {
    raced: 'Another bank transfer for this payout was just requested. Nothing else was moved.',
    covered: 'Nothing was moved. Stripe has, or is already receiving, enough to pay this Easer.',
    too_soon: `Nothing was moved. A bank transfer starts once a payout has waited ${cfg.afterHours} hours.`,
    open: 'A bank transfer for this payout is already open. Nothing else was moved.',
    not_retriable: 'There is no refused or failed bank transfer to try again on this booking.',
    floor_not_active: FLOOR_NOT_ACTIVE_REFUSAL,
  };
  return { ok: false, status: 'skipped', error: SKIPPED[skipped.why] || `Nothing was moved: ${String(skipped.why).replace(/_/g, ' ')}.` };
}

// ── 6. Owner reads ──────────────────────────────────────────────────────────

/**
 * Read-only: can this booking's payout be sent at the next hourly run?
 * state: pending_charge | covered | short | unknown.
 */
export async function previewReleaseFunding(sb, stripe, booking, { now } = {}) {
  const nowMs = toMs(now);
  const dueCents = easerPayoutDueCents(booking);
  const base = { dueCents, availableCents: null, topupEnabled: autoTopupEnabled(), floorEnabled: heldPayFloorEnabled(), floorActive: false, topup: 'off' };
  try {
    const settlement = await resolveChargeSettlement(sb, stripe, booking, { now: nowMs, cache: false });
    if (settlement.settled === false) return { ...base, state: 'pending_charge' };
    if (settlement.settled == null) return { ...base, state: 'unknown' };
    const balance = await readPlatformBalance(stripe);
    if (balance.availableCents >= dueCents) return { ...base, availableCents: balance.availableCents, state: 'covered' };
    const floorActive = await heldPayFloorActive(sb);
    const topup = base.topupEnabled && floorActive
      ? await previewTopupRoute(sb, booking, dueCents - Math.max(0, balance.availableCents), nowMs)
      : 'off';
    return { ...base, availableCents: balance.availableCents, state: 'short', floorActive, topup };
  } catch {
    return { ...base, state: 'unknown' };
  }
}

// Whether planAndCreateTopups would move this shortfall by itself ('auto') or
// stop for the owner ('needs_ok'): over a cap, a transfer already waiting for
// the owner's OK, or a latest top-up that failed, was canceled or was returned
// (topupRetryState 'owner'). A refused one is asked again by itself: 'auto'.
// Unknown reads 'needs_ok'.
async function previewTopupRoute(sb, booking, shortCents, nowMs) {
  const cfg = autoTopupConfig();
  if (shortCents > cfg.maxCents) return 'needs_ok';
  try {
    const { data: history, error } = await sb.from('easer_pay_funding')
      .select('seq, status, created_at, updated_at, resolved_at').eq('booking_id', booking.id);
    if (error) return 'needs_ok';
    if ((history || []).some(r => r.status === 'needs_owner_ok')) return 'needs_ok';
    if (topupRetryState(history, { now: nowMs, retryHours: cfg.retryHours }).state === 'owner') return 'needs_ok';
    const { data: week, error: weekErr } = await sb.from('easer_pay_funding')
      .select('amount_cents')
      .in('status', CAP_COUNTED_FUNDING_STATUSES)
      .gte('created_at', isoAt(nowMs - 7 * DAY_MS));
    if (weekErr) return 'needs_ok';
    const weekCents = (week || []).reduce((t, r) => t + (Number(r.amount_cents) || 0), 0);
    return weekCents + shortCents > cfg.weeklyMaxCents ? 'needs_ok' : 'auto';
  } catch {
    return 'needs_ok';
  }
}

/**
 * The one owner sentence about a payout waiting on Stripe funds.
 * ctx: { availableCents, stripeReason, now, topupEnabled, retryHours }.
 * fundingRow is the booking's latest bank transfer (highest seq).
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
    if (owedReason(booking, { connectReady: null }) === 'waiting_funds') {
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
    const amt = money(fundingRow.amount_cents);
    const expected = ownerDate(fundingRow.expected_available_at);
    if (fundingRow.status === 'needs_owner_ok') parts.push(`Moving ${amt} from your bank needs your OK.`);
    else if (['requested', 'pending'].includes(fundingRow.status)) parts.push(`${amt} is on its way from your bank${expected ? `, expected ${expected}` : ''}.`);
    else if (fundingRow.status === 'succeeded') parts.push(`${amt} arrived from your bank. The Easer is paid at the next hourly run.`);
    else if (['refused', 'failed'].includes(fundingRow.status)) parts.push(`Stripe did not move ${amt} from your bank${fundingRow.failure_message ? `: ${stripeReasonForOwner(fundingRow.failure_message)}` : ''}.`);
    else if (fundingRow.status === 'canceled') parts.push(`The ${amt} transfer from your bank was canceled.`);
    else if (fundingRow.status === 'reversed') parts.push(`Your bank returned the ${amt}.`);
    const next = topupPlannerSees(booking) ? topupNextSentence(fundingRow, ctx) : null;
    if (next) parts.push(next);
  }
  return parts.length ? parts.join(' ') : null;
}

/** A Stripe refusal in the owner's words: Stripe's own message, or its code as words. */
export function stripeReasonForOwner(reason) {
  const text = String(reason || '').trim();
  if (!text) return 'Stripe gave no reason';
  if (/^[a-z0-9_]+$/.test(text)) return text.replace(/_/g, ' ');
  return text.replace(/\.+$/, '').slice(0, 240);
}

// Stripe's answer to a top-up from a bank account it has not verified for
// adding funds (2026-12-20, AAE-JMVJPSQXFJ).
const UNVERIFIED_BANK_FOR_TOPUPS = /bank account has not been verified|verify your bank account/i;

/**
 * The step that fixes a refused top-up, read from Stripe's own message. One
 * entry per message we know; an unknown message gets no step (Article 16).
 */
export function topupRefusalNextStep(failureMessage) {
  const text = String(failureMessage || '');
  if (UNVERIFIED_BANK_FOR_TOPUPS.test(text)) {
    return 'Verify the bank in Stripe: open Balance > Add to balance. Stripe sends two small deposits marked ACCTVERIFY within 1-2 business days; enter both amounts under Balance and press Verify account. Then press Try again now in Live Ops.';
  }
  if (refusalMayHaveMoved({ failure_message: text })) {
    return 'Check Stripe for a top-up already made for this booking (description "Easer pay" and the booking ref) before you press Try again now.';
  }
  return null;
}

/** "7:30 PM CT on Dec 20": a floor run in the owner's time zone. */
function ownerRunTime(value) {
  const d = new Date(value || '');
  if (!Number.isFinite(d.getTime())) return null;
  const time = new Intl.DateTimeFormat('en-US', { timeZone: OWNER_TIME_ZONE, hour: 'numeric', minute: '2-digit' })
    .format(d).replace(/\u202f/g, ' ');
  return `${time} CT on ${ownerDate(d)}`;
}

/** The hourly planner looks at this payout: waiting for funds and nothing else holds it. */
function topupPlannerSees(b) {
  return Boolean(b?.connect_transfer_waiting_since) && Boolean(waitingRowEligible(b));
}

/**
 * What happens next after a bank transfer that moved no money, in the owner's
 * words. Refused: the step that fixes a known cause, and when we ask Stripe
 * again. Failed, canceled or returned: only Try again now asks again. Null
 * when bank transfers are off (nothing is asked again) or for any other row.
 * ctx: { now, topupEnabled, retryHours }.
 */
export function topupNextSentence(row, { now, topupEnabled = false, retryHours } = {}) {
  if (!topupEnabled || !row || !RETRIABLE_FUNDING_STATUSES.includes(row.status)) return null;
  // The planner's own rule decides what is promised (Rule 2).
  const { state, retryAt } = topupRetryState([row], { now, retryHours });
  const step = row.status === 'refused' ? topupRefusalNextStep(row.failure_message) : null;
  if (state === 'owner') {
    return [step, 'We do not retry it automatically; press Try again now in Live Ops to ask Stripe again.'].filter(Boolean).join(' ');
  }
  // Past its time (that run did not ask): the next run asks.
  const nextRun = nextFloorRunAt(now);
  const askAt = retryAt == null ? null : (Date.parse(retryAt) >= Date.parse(nextRun) ? retryAt : nextRun);
  return [step, askAt ? `We ask Stripe again at ${ownerRunTime(askAt)}.` : null].filter(Boolean).join(' ') || null;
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
      reasonLabel: OWED_REASON_LABELS[r.reason] || r.reason,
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
].join(', ');

function stillOwed(b) {
  return Boolean(b) && b.payout_status === 'pending' && !b.stripe_transfer_id && easerPayoutDueCents(b) > 0;
}

/**
 * Pure: the Live Ops alerts about Easer pay kept in Stripe. Every alert names
 * its booking (ref, bookingId); an alert about several bookings carries them
 * in rows, and its amount is the sum of those rows.
 */
export function buildEaserPayAlerts({
  now, bookings = [], funding = [], transferReasons = new Map(), availableCents = null,
  floorDecision = null, floorComputed = null, floorEnabled = false, floorMaxCents = 500000,
  topupEnabled = false, topupRetryHours = null,
} = {}) {
  const nowMs = toMs(now);
  const alerts = [];
  const byId = new Map(bookings.map(b => [b.id, b]));
  const who = b => b?.assembler_name || 'The Easer';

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
    const amt = money(row.amount_cents);
    if (row.status === 'needs_owner_ok' && stillOwed(b) && !isPayoutPaused(b)) {
      ownedByFundingAlert.add(row.booking_id);
      alerts.push({
        type: 'easer_pay_topup_needs_ok', severity: 'high', ref, bookingId: row.booking_id,
        message: `Move ${amt} from your bank to pay ${who(b)} for ${ref}?`,
        action: 'approve_easer_pay_topup',
      });
    } else if (RETRIABLE_FUNDING_STATUSES.includes(row.status) && stillOwed(b) && !isPayoutPaused(b)) {
      // The latest bank transfer moved no money. Refused: asked again by
      // itself; failed, canceled or returned: only Try again now asks again.
      ownedByFundingAlert.add(row.booking_id);
      const canRetry = topupEnabled && topupPlannerSees(b);
      const next = canRetry ? topupNextSentence(row, { now: nowMs, topupEnabled, retryHours: topupRetryHours }) : null;
      const what = {
        canceled: `The ${amt} transfer from your bank for ${ref} was canceled.`,
        reversed: `Your bank returned the ${amt} moved for ${ref}. Stripe will take it from your bank account.`,
      }[row.status] || `Stripe did not move ${amt} from your bank for ${ref}: ${stripeReasonForOwner(row.failure_message || row.failure_code)}.`;
      alerts.push({
        type: `easer_pay_topup_${row.status}`, severity: 'critical', ref, bookingId: row.booking_id,
        message: `${what}${next ? ` ${next}` : ''} ${who(b)} is paid when Stripe has the full amount.`,
        action: canRetry ? 'retry_easer_pay_topup' : 'review_timeline',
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
      if (owedReason(b, { connectReady: null }) !== 'waiting_funds') continue;
      if (ownedByFundingAlert.has(b.id)) continue;
      const waitedMs = nowMs - new Date(b.connect_transfer_waiting_since).getTime();
      const open = latestFunding.get(b.id);
      let tail;
      if (open && ['requested', 'pending'].includes(open.status)) {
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
        .select('id, booking_id, seq, status, amount_cents, expected_available_at, failure_code, failure_message, created_at, updated_at, resolved_at')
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
      topupEnabled: autoTopupEnabled(),
      topupRetryHours: autoTopupConfig().retryHours,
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
    .select('id, booking_id, seq, status, amount_cents, expected_available_at, failure_code, failure_message, created_at, updated_at, resolved_at')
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
  const topCfg = autoTopupConfig();
  const line = fundingStatusForOwner(booking, (fundingRows || [])[0] || null, {
    availableCents, stripeReason, topupEnabled: topCfg.enabled, retryHours: topCfg.retryHours,
  });
  return { ok: true, line, error: null };
}
