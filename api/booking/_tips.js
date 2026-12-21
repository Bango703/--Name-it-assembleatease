import { randomBytes, randomUUID } from 'node:crypto';
import { writeFinancialAudit } from '../_financial-audit.js';
import { getAssemblerConnectAccount } from '../_stripe-connect.js';
import { loadCrew, CREW_ROLE, CREW_PAYOUT_STATUS } from './_crew.js';
import { logActivity } from './_activity.js';
import { sendPushToUser } from '../_push.js';
import { sendEmail, ownerEmail, esc, buildStatusEmail } from '../_email.js';

/**
 * THE tip module (owner rulings 2026-12-20). One owner for how a tip is charged,
 * how it is divided between the Easers on a job, how it reaches them, and how a
 * refund or a dispute takes it back. api/booking/tip.js, the Stripe webhook,
 * the reconciliation cron and the owner's Tips list all call this; none of
 * them carries its own copy of any rule here (Articles 1 to 3).
 *
 * HOW THE MONEY MOVES (separate charges and transfers)
 *   1. The tip is a PaymentIntent on the PLATFORM account: no stripeAccount
 *      header, no application fee, no receipt_email (we send our own), card,
 *      Link and wallets only, never a redirect method.
 *   2. Once Stripe says it succeeded, one Transfer per Easer on the job, each
 *      naming the charge as source_transaction, the shares adding up to the
 *      FULL tip. AssembleAtEase pays Stripe's fee; no Easer loses a cent of it.
 *   3. A refund or a lost dispute reverses each Easer's transfer in the same
 *      proportion, never more than was sent.
 *
 * The tips are the Easers' income (owner: "they get the money not me"). They are
 * never platform revenue, never taxed, never in the payout ledger.
 *
 * Rows charged the old way (a direct charge on the Easer's own account) keep
 * stripe_account_id = 'acct_...'; new rows carry PLATFORM_TIP_ACCOUNT. Production
 * held 0 tips when this shipped (read-only check, 2026-12-20).
 */

export const MIN_TIP_CENTS = 100;
export const MAX_TIP_CENTS = 50000;   // $500, a fat-finger ceiling, not a policy on generosity
/** The amounts both the website and the app offer, in whole dollars. Nothing is preselected. */
export const TIP_PRESET_DOLLARS = Object.freeze([10, 20, 30]);

/** stripe_account_id for a tip charged on the platform (the column predates platform tips). */
export const PLATFORM_TIP_ACCOUNT = 'platform';

export const TIP_STATUS = Object.freeze({
  PENDING: 'pending',
  SUCCEEDED: 'succeeded',
  PARTIALLY_REFUNDED: 'partially_refunded',
  REFUNDED: 'refunded',
  DISPUTED: 'disputed',
  DISPUTE_WON: 'dispute_won',
  DISPUTE_LOST: 'dispute_lost',
  FAILED: 'failed',
});

/** A row in one of these states is money a customer actually paid. 'pending' is not. */
export const SETTLED_TIP_STATUSES = Object.freeze([
  TIP_STATUS.SUCCEEDED, TIP_STATUS.PARTIALLY_REFUNDED, TIP_STATUS.REFUNDED,
  TIP_STATUS.DISPUTED, TIP_STATUS.DISPUTE_WON, TIP_STATUS.DISPUTE_LOST,
]);

// Before migration 143 the status CHECK allows only pending/succeeded/refunded/
// disputed/failed. A new status is written as its nearest older value, and the
// refund amount (refunded_cents) still says exactly what happened.
const LEGACY_TIP_STATUS = Object.freeze({
  [TIP_STATUS.PARTIALLY_REFUNDED]: TIP_STATUS.SUCCEEDED,
  [TIP_STATUS.DISPUTE_WON]: TIP_STATUS.SUCCEEDED,
  [TIP_STATUS.DISPUTE_LOST]: TIP_STATUS.DISPUTED,
});

export const TIP_SHARE_BASIS = Object.freeze({ SOLO: 'solo', PAY_SHARE: 'pay_share', EQUAL: 'equal' });

export const TIP_TRANSFER_STATUS = Object.freeze({
  PENDING: 'pending',     // share decided, nothing sent yet
  SENDING: 'sending',     // a transfer was requested and the answer is not known
  SENT: 'sent',
  WAITING: 'waiting',     // this Easer cannot receive transfers yet; the share waits for them
  CANCELLED: 'cancelled', // refunded before it was ever sent
});

const ALLOCATION_EVENT = 'tip_allocation';

// ── Customer words ──────────────────────────────────────────────────────────
// Seat 15: a customer never reads a Stripe status or Stripe's own error text.
// scripts/test-customer-language.mjs reads every value here.
export const TIP_CUSTOMER_MESSAGES = Object.freeze({
  cardNotCharged: 'Your card was not charged. Try again or use another card.',
  bankConfirmation: 'Your bank asked you to confirm the tip. Try again to finish it.',
  stillProcessing: 'Your tip is still going through. We will email you a receipt when it is done.',
  notStarted: 'The tip did not go through. Nothing was charged. Try again.',
  // An earlier attempt could not be read: whether it was paid is not known yet.
  notReady: 'We could not start your tip just now. Try again in a minute.',
  unavailable: 'Tips are not available right now. Nothing was charged. Try again later.',
  notRecorded: 'The tip did not go through. Nothing was charged. Try again.',
  notConfirmed: 'We are still confirming your tip. We will email you a receipt when it goes through.',
  amountRange: `Choose an amount between $${(MIN_TIP_CENTS / 100).toFixed(2)} and $${(MAX_TIP_CENTS / 100).toFixed(0)}.`,
  noTip: 'There is no tip to confirm. Choose an amount to send a tip.',
});

/** What the customer is told for a PaymentIntent status that is not 'succeeded'. */
export function tipStatusMessage(stripeStatus) {
  if (stripeStatus === 'processing') return TIP_CUSTOMER_MESSAGES.stillProcessing;
  if (stripeStatus === 'requires_action') return TIP_CUSTOMER_MESSAGES.bankConfirmation;
  return TIP_CUSTOMER_MESSAGES.cardNotCharged;
}

/** The one sentence about where the tip goes. Web and app both show this text. */
export function tipDestinationSentence(easers = []) {
  const list = Array.isArray(easers) ? easers : [];
  if (list.length > 1) return 'All of your tip goes to your pros, shared between them.';
  const name = String(list[0]?.firstName || '').trim();
  return name ? `All of your tip goes to ${name}.` : 'All of your tip goes to your pro.';
}

export function money(cents) {
  return '$' + (Number(cents || 0) / 100).toFixed(2);
}

export function firstNameOf(name, fallback = 'your pro') {
  return String(name || '').trim().split(/\s+/)[0] || fallback;
}

export function isPlatformTip(tip = {}) {
  return !tip.stripe_account_id || tip.stripe_account_id === PLATFORM_TIP_ACCOUNT;
}

export function isSettledTip(tip = {}) {
  return SETTLED_TIP_STATUSES.includes(tip.status);
}

// ── Who is on the job, and the split (one rule) ─────────────────────────────

/**
 * The Easers a tip on this booking is shared between, lead first: the lead
 * (booking.assembler_id) plus every active helper row in booking_crew
 * (removed_at empty, payout not voided). payCents is each person's pay for this
 * job, the canonical crew numbers from api/booking/_crew.js: the lead's own crew
 * row (due_cents), else booking.assembler_due; a helper's due_cents.
 */
export function tipEasersForBooking(booking = {}, crewRows = []) {
  const leadId = booking.assembler_id || null;
  if (!leadId) return [];
  const active = (crewRows || []).filter(r => r && !r.removed_at && r.payout_status !== CREW_PAYOUT_STATUS.VOID);
  const leadRow = active.find(r => r.role === CREW_ROLE.LEAD && r.easer_id === leadId);
  const leadPay = numberOrNull(leadRow?.due_cents) ?? numberOrNull(booking.assembler_due);
  const easers = [{ easerId: leadId, role: CREW_ROLE.LEAD, payCents: leadPay }];
  const seen = new Set([leadId]);
  for (const row of active) {
    if (row.role !== CREW_ROLE.HELPER || !row.easer_id || seen.has(row.easer_id)) continue;
    seen.add(row.easer_id);
    easers.push({ easerId: row.easer_id, role: CREW_ROLE.HELPER, payCents: numberOrNull(row.due_cents) });
  }
  return easers;
}

/**
 * THE split. Shares are proportional to each Easer's pay for this job, leftover
 * cents to the lead; an equal split when any pay figure is unknown; a solo job
 * sends the whole tip to the lead. The shares always add up to amountCents.
 *
 * @param {number} amountCents  the full tip
 * @param {Array<{easerId, role, payCents}>} easers  lead first (tipEasersForBooking)
 * @returns {Array<{easerId, role, payCents, shareCents, basis}>}
 */
export function splitTip(amountCents, easers = []) {
  const amount = Math.max(0, Math.round(Number(amountCents) || 0));
  const list = (easers || []).filter(e => e && e.easerId);
  if (!list.length) return [];
  if (list.length === 1) {
    return [{ ...list[0], shareCents: amount, basis: TIP_SHARE_BASIS.SOLO }];
  }
  const pays = list.map(e => Number(e.payCents));
  const known = pays.every(p => Number.isFinite(p) && p > 0);
  const total = known ? pays.reduce((s, p) => s + p, 0) : 0;
  const basis = known && total > 0 ? TIP_SHARE_BASIS.PAY_SHARE : TIP_SHARE_BASIS.EQUAL;
  const shares = list.map((e, i) => (basis === TIP_SHARE_BASIS.PAY_SHARE
    ? Math.floor((amount * pays[i]) / total)
    : Math.floor(amount / list.length)));
  const leftover = amount - shares.reduce((s, c) => s + c, 0);
  const leadIndex = Math.max(0, list.findIndex(e => e.role === CREW_ROLE.LEAD));
  shares[leadIndex] += leftover;
  return list.map((e, i) => ({ ...e, shareCents: shares[i], basis }));
}

/**
 * How much of a reversal each Easer gives back: in proportion to what they were
 * given (largest remainder, so the parts add up exactly), never more than their
 * own share, and never more in total than was allocated.
 *
 * @returns {Map<easerId, number>} the cumulative amount to have taken back from each
 */
export function planTipReversals(allocations = [], reverseTotalCents = 0) {
  const rows = (allocations || []).filter(a => a && a.easerId);
  const shares = rows.map(a => Math.max(0, Math.round(Number(a.amountCents) || 0)));
  const allocated = shares.reduce((s, c) => s + c, 0);
  const target = Math.min(allocated, Math.max(0, Math.round(Number(reverseTotalCents) || 0)));
  const plan = new Map(rows.map(a => [a.easerId, 0]));
  if (!allocated || !target) return plan;
  const exact = shares.map(s => (target * s) / allocated);
  const floors = exact.map(Math.floor);
  let left = target - floors.reduce((s, c) => s + c, 0);
  const order = exact.map((x, i) => [x - floors[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) {
    if (left <= 0) break;
    if (floors[i] < shares[i]) { floors[i] += 1; left -= 1; }
  }
  rows.forEach((a, i) => plan.set(a.easerId, Math.min(shares[i], floors[i])));
  return plan;
}

/**
 * Everyone on the job, with whether each one can receive a transfer today.
 *
 * Throws when the crew cannot be read. "No crew" would make the lead the only
 * Easer and pay them a helper's share for good (the split is saved once), so
 * nothing is split or sent until the read works: settleTip records the tip and
 * reconciliation sends the shares later.
 */
export async function loadTipEasers(sb, booking) {
  const crew = await loadCrew([booking.id], { sb, strict: true });
  const crewRows = crew.get(booking.id) || [];
  const easers = tipEasersForBooking(booking, crewRows);
  if (!easers.length) return [];
  const ids = easers.map(e => e.easerId);
  const names = new Map();
  try {
    const { data } = await sb.from('profiles').select('id, full_name').in('id', ids);
    (data || []).forEach(p => names.set(p.id, p.full_name || ''));
  } catch { /* names are a courtesy */ }
  const out = [];
  for (const e of easers) {
    // The same rule release-payouts uses for job pay: one owner (_stripe-connect.js).
    const connect = await getAssemblerConnectAccount(sb, e.easerId).catch(() => ({ ok: false, reason: 'lookup-failed' }));
    const fullName = names.get(e.easerId) || (e.easerId === booking.assembler_id ? booking.assembler_name : '') || '';
    out.push({
      ...e,
      name: fullName || 'Easer',
      firstName: firstNameOf(fullName, 'your pro'),
      accountId: connect.ok ? connect.accountId : (connect.accountId || null),
      canReceive: connect.ok === true,
      notReadyReason: connect.ok ? null : (connect.reason || 'not-ready'),
    });
  }
  return out;
}

// ── The platform PaymentIntent ──────────────────────────────────────────────

/** A fresh attempt nonce: every new intent gets its own idempotency key. */
export function newTipAttemptNonce() {
  return randomBytes(6).toString('hex');
}

export function newTipId() {
  return randomUUID();
}

/**
 * The PaymentIntent for one tip attempt. Per-attempt idempotency key: a key
 * built from the booking and the amount (the old one) made Stripe replay a
 * cancelled intent for 24 hours to anyone retrying the same amount.
 */
export function tipIntentRequest({ tipId, booking, amountCents, attemptNonce }) {
  return {
    params: {
      amount: amountCents,
      currency: 'usd',
      // Card, Link and wallets. No redirect method: a tip is confirmed on the
      // page, with no return trip, and nobody finances a thank-you.
      automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
      transfer_group: `tip_${tipId}`,
      statement_descriptor_suffix: 'TIP',
      description: `Tip for ${booking.ref}`,
      metadata: { type: 'tip', booking_id: booking.id, ref: booking.ref, tip_id: tipId },
    },
    options: { idempotencyKey: `tip-pi-${tipId}-${attemptNonce}` },
  };
}

// ── Recording (works before and after migration 143) ───────────────────────

export function isMissingTipTransfersTable(error) {
  if (!error) return false;
  const code = String(error.code || '');
  if (code === '42P01' || code === 'PGRST205') return true;
  const message = String(error.message || '');
  return /booking_tip_transfers/.test(message) && /does not exist|schema cache|could not find/i.test(message);
}

export function isTipStatusCheckViolation(error) {
  return Boolean(error) && String(error.code || '') === '23514'
    && /booking_tips_status_check|status/i.test(String(error.message || ''));
}

/**
 * Update one booking_tips row. A status the database does not know yet
 * (migration 143 not applied) is retried as its nearest older status, so a
 * refund or dispute is never lost to a CHECK constraint.
 */
export async function updateTipRow(sb, tipId, patch, { fromStatuses = null, refundedBelow = null } = {}) {
  const run = async values => {
    let q = sb.from('booking_tips').update(values).eq('id', tipId);
    if (fromStatuses) q = q.in('status', fromStatuses);
    // Only a row whose recorded refund is still lower: two callers (the owner's
    // refund and the webhook) cannot both advance it, so only one tells anyone.
    if (refundedBelow != null) q = q.lt('refunded_cents', refundedBelow);
    return q.select('id, status');
  };
  let { data, error } = await run(patch);
  if (error && patch.status && LEGACY_TIP_STATUS[patch.status] && isTipStatusCheckViolation(error)) {
    ({ data, error } = await run({ ...patch, status: LEGACY_TIP_STATUS[patch.status] }));
  }
  if (error) throw new Error(`Tip row update failed: ${error.message || error}`);
  return data || [];
}

const ALLOCATION_COLUMNS = 'id, tip_id, booking_id, easer_id, role, amount_cents, share_basis, pay_cents, stripe_transfer_id, stripe_destination_account_id, status, status_reason, reversed_cents, attempts, funds_available_at, sent_at, created_at, updated_at';

function allocationFromTable(row) {
  return {
    tipId: row.tip_id,
    bookingId: row.booking_id,
    easerId: row.easer_id,
    role: row.role,
    amountCents: Number(row.amount_cents || 0),
    basis: row.share_basis,
    payCents: numberOrNull(row.pay_cents),
    stripeTransferId: row.stripe_transfer_id || null,
    destinationAccountId: row.stripe_destination_account_id || null,
    status: row.status,
    statusReason: row.status_reason || null,
    reversedCents: Number(row.reversed_cents || 0),
    attempts: Number(row.attempts || 0),
    fundsAvailableAt: row.funds_available_at || null,
    sentAt: row.sent_at || null,
    updatedAt: row.updated_at || row.created_at || null,
    source: 'table',
  };
}

function allocationFromAudit(row) {
  const m = row.metadata || {};
  return {
    tipId: m.tipId,
    bookingId: row.booking_id || m.bookingId || null,
    easerId: m.easerId,
    role: m.role,
    amountCents: Number(m.amountCents || 0),
    basis: m.basis,
    payCents: numberOrNull(m.payCents),
    stripeTransferId: m.stripeTransferId || null,
    destinationAccountId: m.destinationAccountId || null,
    status: m.status,
    statusReason: m.statusReason || null,
    reversedCents: Number(m.reversedCents || 0),
    attempts: Number(m.attempts || 0),
    fundsAvailableAt: m.fundsAvailableAt || null,
    sentAt: m.sentAt || null,
    updatedAt: row.created_at || null,
    source: 'audit',
  };
}

/**
 * Every Easer's share of the given tips (or of every tip one Easer holds a
 * share of). Reads booking_tip_transfers; before migration 143 it reads the
 * financial audit trail, where each change of a share is one appended row and
 * the newest row for a (tip, Easer) is its state.
 *
 * @returns {Promise<Map<tipId, Array>>}
 */
export async function loadTipAllocations(sb, { tipIds = [], easerId = null, all = false } = {}) {
  const ids = [...new Set((tipIds || []).filter(Boolean))];
  const byTip = new Map();
  if (!ids.length && !easerId && !all) return byTip;
  const push = a => {
    if (!a?.tipId || !a?.easerId) return;
    if (!byTip.has(a.tipId)) byTip.set(a.tipId, []);
    const list = byTip.get(a.tipId);
    const at = list.findIndex(x => x.easerId === a.easerId);
    if (at === -1) list.push(a); else list[at] = a;
  };

  let q = sb.from('booking_tip_transfers').select(ALLOCATION_COLUMNS);
  if (ids.length) q = q.in('tip_id', ids);
  if (easerId) q = q.eq('easer_id', easerId);
  const { data, error } = await q;
  if (!error) {
    (data || []).map(allocationFromTable).forEach(push);
    return sortAllocations(byTip);
  }
  if (!isMissingTipTransfersTable(error)) throw new Error(`Tip shares could not be read: ${error.message || error}`);

  let aq = sb.from('financial_event_audit').select('id, booking_id, metadata, created_at').eq('event_type', ALLOCATION_EVENT);
  if (ids.length) aq = aq.in('metadata->>tipId', ids);
  if (easerId) aq = aq.eq('metadata->>easerId', easerId);
  const { data: rows, error: auditError } = await aq.order('created_at', { ascending: true });
  if (auditError) throw new Error(`Tip shares could not be read: ${auditError.message || auditError}`);
  (rows || []).map(allocationFromAudit).forEach(push);
  return sortAllocations(byTip);
}

function sortAllocations(byTip) {
  for (const list of byTip.values()) list.sort((a, b) => (a.role === CREW_ROLE.LEAD ? -1 : b.role === CREW_ROLE.LEAD ? 1 : 0));
  return byTip;
}

/**
 * Record one Easer's share. Always appended to the financial audit trail
 * (Article 6); also upserted into booking_tip_transfers once that table exists.
 * Throws when it lands nowhere, so the caller's retry runs again.
 */
export async function saveTipAllocation(sb, tip, alloc) {
  const now = new Date().toISOString();
  const audit = await writeFinancialAudit(sb, {
    eventType: ALLOCATION_EVENT,
    eventSource: 'tips',
    bookingId: tip.booking_id,
    paymentIntentId: tip.stripe_payment_intent_id || null,
    idempotencyKey: `tip-allocation:${tip.id}:${alloc.easerId}:${alloc.status}:${alloc.reversedCents || 0}:${alloc.attempts || 0}`,
    status: 'processed',
    metadata: {
      tipId: tip.id,
      bookingId: tip.booking_id,
      easerId: alloc.easerId,
      role: alloc.role,
      amountCents: alloc.amountCents,
      basis: alloc.basis,
      payCents: alloc.payCents ?? null,
      stripeTransferId: alloc.stripeTransferId || null,
      destinationAccountId: alloc.destinationAccountId || null,
      status: alloc.status,
      statusReason: alloc.statusReason || null,
      reversedCents: alloc.reversedCents || 0,
      attempts: alloc.attempts || 0,
      fundsAvailableAt: alloc.fundsAvailableAt || null,
      sentAt: alloc.sentAt || null,
    },
  });

  const { error } = await sb.from('booking_tip_transfers').upsert({
    tip_id: tip.id,
    booking_id: tip.booking_id,
    easer_id: alloc.easerId,
    role: alloc.role,
    amount_cents: alloc.amountCents,
    share_basis: alloc.basis,
    pay_cents: alloc.payCents ?? null,
    stripe_transfer_id: alloc.stripeTransferId || null,
    stripe_destination_account_id: alloc.destinationAccountId || null,
    status: alloc.status,
    status_reason: alloc.statusReason || null,
    reversed_cents: alloc.reversedCents || 0,
    attempts: alloc.attempts || 0,
    funds_available_at: alloc.fundsAvailableAt || null,
    sent_at: alloc.sentAt || null,
    updated_at: now,
  }, { onConflict: 'tip_id,easer_id' });
  if (error && !isMissingTipTransfersTable(error)) {
    throw new Error(`Tip share could not be recorded: ${error.message || error}`);
  }
  if (error && !audit?.ok) {
    throw new Error(`Tip share could not be recorded anywhere: ${audit?.error || 'audit write failed'}`);
  }
  return { table: !error, audit: audit?.ok === true };
}

// ── Reading a tip from Stripe ───────────────────────────────────────────────

export async function retrieveTipIntent(stripe, tip) {
  if (isPlatformTip(tip)) {
    return stripe.paymentIntents.retrieve(tip.stripe_payment_intent_id, { expand: ['latest_charge.balance_transaction'] });
  }
  return stripe.paymentIntents.retrieve(
    tip.stripe_payment_intent_id,
    { expand: ['latest_charge.balance_transaction'] },
    { stripeAccount: tip.stripe_account_id },
  );
}

function chargeOf(intent) {
  return intent && typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
}

function fundsAvailableAtOf(charge) {
  const bt = charge && typeof charge.balance_transaction === 'object' ? charge.balance_transaction : null;
  return bt?.available_on ? new Date(Number(bt.available_on) * 1000).toISOString() : null;
}

/** The booking fields every tip path reads. */
export const TIP_BOOKING_FIELDS = 'id, ref, status, service, customer_email, customer_name, assembler_id, assembler_name, assembler_due, assembler_accepted_at, is_test_booking';

async function loadBookingForTip(sb, bookingId) {
  const { data, error } = await sb.from('bookings').select(TIP_BOOKING_FIELDS).eq('id', bookingId).maybeSingle();
  if (error) throw new Error(`Tip booking lookup failed: ${error.message || error}`);
  return data || null;
}

export async function findTipByPaymentIntent(sb, paymentIntentId) {
  if (!paymentIntentId) return null;
  const { data, error } = await sb.from('booking_tips')
    .select('id, booking_id, easer_id, amount_cents, stripe_fee_cents, easer_net_cents, stripe_account_id, stripe_payment_intent_id, status, refunded_cents, customer_email, created_at')
    .eq('stripe_payment_intent_id', paymentIntentId)
    .maybeSingle();
  if (error) throw new Error(`Tip lookup failed: ${error.message || error}`);
  return data || null;
}

// ── Settling: the one promotion path (confirm, webhook, reconciliation) ─────

/**
 * Ask Stripe about one tip and act on its answer. Idempotent: any number of
 * callers, in any order, end in the same state.
 *
 *   not succeeded  nothing is written; the Stripe status is returned
 *   succeeded      the row is promoted (pending or failed to succeeded), each
 *                  Easer's share is recorded and sent, and the first promotion
 *                  tells the Easers, the customer and the owner's timeline
 *
 * @returns {{ state, promoted, allocations?, waiting? }}
 */
export async function settleTip({ sb, stripe, tip, intent = null, booking = null, source = 'api' }) {
  const live = intent || await retrieveTipIntent(stripe, tip);
  if (live.status !== 'succeeded') return { state: live.status, promoted: false, intent: live };
  if (isPlatformTip(tip) && live.metadata?.tip_id && live.metadata.tip_id !== tip.id) {
    throw new Error(`PaymentIntent ${live.id} belongs to tip ${live.metadata.tip_id}, not ${tip.id}`);
  }
  const charge = chargeOf(live);
  const bt = charge && typeof charge.balance_transaction === 'object' ? charge.balance_transaction : null;
  const amount = Number(live.amount_received || live.amount || tip.amount_cents);
  const patch = { status: TIP_STATUS.SUCCEEDED, amount_cents: amount };
  if (bt) {
    patch.stripe_fee_cents = bt.fee ?? null;
    // A platform tip reaches the Easers in full; the fee is ours.
    patch.easer_net_cents = isPlatformTip(tip) ? amount : (bt.net ?? null);
  } else if (isPlatformTip(tip)) {
    patch.easer_net_cents = amount;
  }
  const promotedRows = await updateTipRow(sb, tip.id, patch, { fromStatuses: [TIP_STATUS.PENDING, TIP_STATUS.FAILED] });
  const promoted = promotedRows.length > 0;
  const current = { ...tip, ...(promoted ? patch : {}), status: promoted ? TIP_STATUS.SUCCEEDED : tip.status };
  const bk = booking || await loadBookingForTip(sb, tip.booking_id);

  // The customer's money is recorded first; sending the shares comes second and
  // can be finished later (reconciliation) without anyone being told twice.
  let transfer = { allocations: [], waiting: [] };
  let transferError = null;
  if (isPlatformTip(tip)) {
    try {
      transfer = await sendTipTransfers({ sb, stripe, tip: { ...current, amount_cents: amount }, booking: bk, charge });
    } catch (err) {
      transferError = err?.message || String(err);
      console.error('[tips] shares not sent yet:', transferError);
      await writeFinancialAudit(sb, {
        eventType: 'tip_transfer_error', eventSource: source, bookingId: tip.booking_id,
        paymentIntentId: live.id, status: 'failed', error: transferError,
        metadata: { tipId: tip.id, ref: bk?.ref || null },
      });
      transfer.allocations = (await loadTipAllocations(sb, { tipIds: [tip.id] }).catch(() => new Map())).get(tip.id) || [];
    }
  }

  if (promoted) {
    await writeFinancialAudit(sb, {
      eventType: 'tip_succeeded',
      eventSource: source,
      bookingId: tip.booking_id,
      paymentIntentId: live.id,
      idempotencyKey: `tip-succeeded:${tip.id}`,
      metadata: { tipId: tip.id, amountCents: amount, stripeFeeCents: patch.stripe_fee_cents ?? null, chargeId: charge?.id || null, ref: bk?.ref || null },
    });
    await announceTip({ sb, tip: { ...current, amount_cents: amount }, booking: bk, allocations: transfer.allocations, intentId: live.id });
  }
  return { state: 'succeeded', promoted, amountCents: amount, allocations: transfer.allocations, waiting: transfer.waiting || [], transferError, intent: live };
}

/**
 * Record and send every Easer's share of a succeeded platform tip. A share
 * already sent is left alone; one that cannot be sent yet waits for that Easer
 * and never moves to anybody else.
 */
export async function sendTipTransfers({ sb, stripe, tip, booking, charge = null }) {
  let chargeObj = charge;
  if (!chargeObj?.id) {
    const live = await retrieveTipIntent(stripe, tip);
    if (live.status !== 'succeeded') return { allocations: [], waiting: [] };
    chargeObj = chargeOf(live);
  }
  const chargeId = chargeObj?.id || null;
  const fundsAvailableAt = fundsAvailableAtOf(chargeObj);

  const existing = (await loadTipAllocations(sb, { tipIds: [tip.id] })).get(tip.id) || [];
  const easers = await loadTipEasers(sb, booking || { id: tip.booking_id, assembler_id: tip.easer_id });
  const byId = new Map(easers.map(e => [e.easerId, e]));

  let allocations = existing;
  if (!allocations.length) {
    // The split is decided once, at the moment the tip is first recorded.
    allocations = splitTip(tip.amount_cents, easers).map(e => ({
      tipId: tip.id,
      bookingId: tip.booking_id,
      easerId: e.easerId,
      role: e.role,
      amountCents: e.shareCents,
      basis: e.basis,
      payCents: e.payCents ?? null,
      stripeTransferId: null,
      status: TIP_TRANSFER_STATUS.PENDING,
      statusReason: null,
      reversedCents: 0,
      attempts: 0,
      fundsAvailableAt: null,
      sentAt: null,
    }));
    for (const a of allocations) await saveTipAllocation(sb, tip, a);
  }

  const due = allocations.filter(a => !a.stripeTransferId
    && a.status !== TIP_TRANSFER_STATUS.SENT && a.status !== TIP_TRANSFER_STATUS.CANCELLED);
  const waiting = [];
  if (!due.length) return { allocations, waiting };

  // The durable guard against paying twice: whatever this tip already sent,
  // whatever the database says. Idempotency keys last 24 hours; this does not.
  let sentByEaser = new Map();
  try {
    const list = await stripe.transfers.list({ transfer_group: `tip_${tip.id}`, limit: 100 });
    for (const t of list?.data || []) {
      if (t?.metadata?.type === 'tip' && t.metadata.tip_id === tip.id && t.metadata.easer_id) sentByEaser.set(t.metadata.easer_id, t);
    }
  } catch (err) {
    // Without the list, sending could pay twice after the key expires. Wait.
    throw new Error(`Tip transfers could not be checked in Stripe: ${err?.message || err}`);
  }

  for (const a of due) {
    const amount = Math.max(0, a.amountCents - (a.reversedCents || 0));
    if (amount <= 0) {
      Object.assign(a, { status: TIP_TRANSFER_STATUS.CANCELLED, statusReason: 'refunded_before_sending' });
      await saveTipAllocation(sb, tip, a);
      continue;
    }
    const already = sentByEaser.get(a.easerId);
    if (already) {
      Object.assign(a, { status: TIP_TRANSFER_STATUS.SENT, stripeTransferId: already.id, destinationAccountId: typeof already.destination === 'string' ? already.destination : (already.destination?.id || null), statusReason: null, fundsAvailableAt: laterIso(fundsAvailableAt, isoFromUnix(already.created)), sentAt: a.sentAt || isoFromUnix(already.created) });
      await saveTipAllocation(sb, tip, a);
      continue;
    }
    const easer = byId.get(a.easerId) || (await loadTipEasers(sb, { id: tip.booking_id, assembler_id: a.easerId }))[0];
    if (!easer?.canReceive || !easer.accountId) {
      const reason = `easer_cannot_receive:${easer?.notReadyReason || 'unknown'}`;
      if (a.status !== TIP_TRANSFER_STATUS.WAITING || a.statusReason !== reason) {
        Object.assign(a, { status: TIP_TRANSFER_STATUS.WAITING, statusReason: reason });
        await saveTipAllocation(sb, tip, a);
      }
      waiting.push({ ...a, name: easer?.name || 'Easer' });
      continue;
    }
    const attemptKey = a.attempts > 0 ? `tip-transfer-${tip.id}-${a.easerId}-r${a.attempts}` : `tip-transfer-${tip.id}-${a.easerId}`;
    Object.assign(a, { status: TIP_TRANSFER_STATUS.SENDING });
    await saveTipAllocation(sb, tip, a);
    try {
      const transfer = await stripe.transfers.create({
        amount,
        currency: 'usd',
        destination: easer.accountId,
        ...(chargeId ? { source_transaction: chargeId } : {}),
        transfer_group: `tip_${tip.id}`,
        description: `Tip, ${booking?.ref || tip.booking_id}`,
        metadata: { type: 'tip', tip_id: tip.id, booking_id: tip.booking_id, easer_id: a.easerId },
      }, { idempotencyKey: attemptKey });
      const sentAt = transfer.created ? isoFromUnix(transfer.created) : new Date().toISOString();
      // The day the share reached the Easer's balance: the charge's funds date,
      // or the transfer itself when it was sent later (a share that waited).
      // Stripe's 1099 uses the transfer's own date the same way.
      Object.assign(a, { status: TIP_TRANSFER_STATUS.SENT, stripeTransferId: transfer.id, destinationAccountId: easer.accountId, statusReason: null, fundsAvailableAt: laterIso(fundsAvailableAt, sentAt), sentAt });
      await saveTipAllocation(sb, tip, a);
    } catch (err) {
      const definitive = isDefinitiveStripeRefusal(err);
      // A refused request moves to a new key next time: Stripe answers a reused
      // key with its first answer for 24 hours.
      Object.assign(a, {
        status: definitive ? TIP_TRANSFER_STATUS.WAITING : TIP_TRANSFER_STATUS.SENDING,
        statusReason: `transfer_${definitive ? 'refused' : 'unanswered'}:${err?.code || err?.type || 'error'}`,
        attempts: definitive ? (a.attempts || 0) + 1 : a.attempts,
      });
      await saveTipAllocation(sb, tip, a);
      if (definitive) waiting.push({ ...a, name: easer.name });
      else throw new Error(`Tip transfer to ${easer.name} got no answer from Stripe: ${err?.message || err}`);
    }
  }

  if (waiting.length) await alertOwnerTipWaiting({ sb, tip, booking, waiting });
  return { allocations, waiting };
}

function isDefinitiveStripeRefusal(err) {
  const type = String(err?.type || err?.rawType || '');
  return type === 'StripeInvalidRequestError' || type === 'invalid_request_error'
    || type === 'StripePermissionError' || type === 'StripeCardError';
}

// ── Refunds and disputes (never touch booking payment state) ───────────────

/**
 * What one refund or lost dispute takes from each Easer: their part of the
 * cumulative total after it, less their part of the total before it. Decided
 * by the amounts, not by which caller did the Stripe work, so the Easer is
 * told the same number whoever got there first. A legacy tip (charged on the
 * Easer's own account) is all one Easer's.
 *
 * @returns {Map<easerId, {cents, waiting}>}
 */
export function tipReversalParts({ tip, allocations = [], fromCents = 0, toCents = 0, waiting = [] }) {
  const rows = (allocations || []).length
    ? allocations
    : [{ easerId: tip.easer_id, amountCents: Number(tip.amount_cents || 0) }];
  const before = planTipReversals(rows, fromCents);
  const after = planTipReversals(rows, toCents);
  const waitingIds = new Set((waiting || []).map(w => w.easerId));
  const parts = new Map();
  for (const r of rows) {
    if (!r?.easerId) continue;
    parts.set(r.easerId, {
      cents: Math.max(0, (after.get(r.easerId) || 0) - (before.get(r.easerId) || 0)),
      waiting: waitingIds.has(r.easerId),
    });
  }
  return parts;
}

/**
 * Bring a tip in line with what Stripe says was refunded, and take each
 * Easer's part back in proportion to their share. Safe to repeat, in any
 * order: the recorded refund only ever grows (Stripe's refunded total never
 * shrinks; an older event can arrive after a newer one), and only the caller
 * whose write actually advanced it tells anyone.
 */
export async function syncTipRefund({ sb, stripe, tip, charge, source = 'stripe_webhook', booking = null }) {
  const amount = Number(tip.amount_cents || 0);
  const before = Math.max(0, Number(tip.refunded_cents || 0));
  const fromStripe = Math.max(0, Math.min(amount, Number(charge?.amount_refunded || 0)));
  const refundedCents = Math.max(before, fromStripe);
  const nextStatus = refundedCents <= 0 ? tip.status
    : refundedCents >= amount ? TIP_STATUS.REFUNDED : TIP_STATUS.PARTIALLY_REFUNDED;
  // A dispute outcome outranks a refund label; the amount is still recorded.
  const keepDisputeStatus = [TIP_STATUS.DISPUTED, TIP_STATUS.DISPUTE_LOST].includes(tip.status);
  const bk = booking || await loadBookingForTip(sb, tip.booking_id);

  let changed = false;
  if (refundedCents > before) {
    const patch = keepDisputeStatus ? { refunded_cents: refundedCents } : { refunded_cents: refundedCents, status: nextStatus };
    const rows = await updateTipRow(sb, tip.id, patch, { refundedBelow: refundedCents });
    changed = rows.length > 0;
  } else if (!keepDisputeStatus && refundedCents > 0 && nextStatus !== tip.status) {
    // The amount is already right; only the label is behind (a row written
    // before migration 143). Nobody is told: nothing new happened.
    await updateTipRow(sb, tip.id, { status: nextStatus }, { fromStatuses: [tip.status] });
  }

  let reversal = { reversed: [], waiting: [], allocations: [] };
  let reversalError = null;
  if (isPlatformTip(tip)) {
    try {
      reversal = await reverseTipShares({ sb, stripe, tip, reverseTotalCents: refundedCents, reason: 'refund', booking: bk });
    } catch (err) {
      // Told below all the same (this caller advanced the row, nobody else
      // will); the error goes back up so the webhook or the check runs again.
      reversalError = err;
      reversal = err?.reversal || reversal;
    }
  }

  if (changed) {
    await writeFinancialAudit(sb, {
      eventType: 'tip_refund_sync', eventSource: source, bookingId: tip.booking_id,
      paymentIntentId: tip.stripe_payment_intent_id,
      idempotencyKey: `tip-refund:${tip.id}:${refundedCents}`,
      metadata: { tipId: tip.id, refundedCents, previousRefundedCents: before, chargeId: charge?.id || null, ref: bk?.ref || null },
    });
    await logActivity(sb, {
      bookingId: tip.booking_id, eventType: 'tip_refunded', actorType: 'stripe', actorName: 'Stripe',
      description: `${money(refundedCents)} of the ${money(amount)} tip was refunded to the customer`,
      metadata: { tipId: tip.id, refundedCents, paymentIntentId: tip.stripe_payment_intent_id },
    }).catch(() => {});
    const service = bk?.service || 'a job you finished';
    await tellOwnerAndEasers({
      sb, tip, booking: bk,
      parts: tipReversalParts({ tip, allocations: reversal.allocations, fromCents: before, toCents: refundedCents, waiting: reversal.waiting }),
      ownerKey: `tip-refund:${tip.id}:${refundedCents}`,
      ownerSubject: `Tip refunded - ${bk?.ref || ''}`,
      ownerLine: `${money(refundedCents - before)} of the ${money(amount)} tip on ${esc(bk?.ref || '')} went back to the customer (${money(refundedCents)} refunded in total).`,
      easerTitle: 'A tip was returned',
      easerBody: (cents, waiting) => `${money(cents)} of your tip for ${service} went back to the customer.${waiting ? ' It will be taken from your Stripe balance.' : ''}`,
      reversalWaiting: reversal.waiting,
    });
  }
  if (reversalError) throw reversalError;
  return { refundedCents, reversal, changed };
}

/** Stripe's dispute status, as the tip's status. */
export function tipStatusForDispute(disputeStatus) {
  const s = String(disputeStatus || '').toLowerCase();
  if (s === 'lost') return TIP_STATUS.DISPUTE_LOST;
  if (s === 'won' || s === 'warning_closed' || s === 'prevented') return TIP_STATUS.DISPUTE_WON;
  return TIP_STATUS.DISPUTED;
}

/**
 * A tip under dispute: challenged means wait, lost means take each Easer's
 * share back, won means nothing moves. The dispute fee stays with us.
 *
 * Each outcome is told once. After migration 143 the status says so; before
 * it, a won dispute is stored as 'succeeded' and a lost one as 'disputed', so
 * the audit row for this dispute and outcome says so instead.
 */
export async function syncTipDispute({ sb, stripe, tip, dispute, source = 'stripe_webhook', booking = null }) {
  const status = tipStatusForDispute(dispute?.status);
  const bk = booking || await loadBookingForTip(sb, tip.booking_id);
  const amount = Number(tip.amount_cents || 0);
  const refunded = Math.max(0, Number(tip.refunded_cents || 0));
  const auditKey = `tip-dispute:${tip.id}:${dispute?.id || 'unknown'}:${status}`;

  let changed = false;
  if (tip.status !== status) {
    // Compare-and-set on the status read, so two callers never both tell.
    const rows = await updateTipRow(sb, tip.id, { status }, { fromStatuses: [tip.status] });
    if (rows.length) {
      // The status actually stored: the new one, or (before 143) its older
      // stand-in. When the stand-in is what was already there, only the
      // audit row can say whether this outcome was told before.
      const written = rows[0]?.status ?? status;
      changed = written !== tip.status || !(await tipAuditExists(sb, 'tip_dispute_sync', auditKey));
    }
  }

  // Refunds and a lost dispute add up: the customer's bank takes what the
  // refunds left, so the Easers give back the refunds plus the dispute.
  const lostTotal = status === TIP_STATUS.DISPUTE_LOST
    ? Math.min(amount, refunded + Math.max(0, Number(dispute?.amount || 0)))
    : refunded;
  let reversal = { reversed: [], waiting: [], allocations: [] };
  let reversalError = null;
  if (status === TIP_STATUS.DISPUTE_LOST && isPlatformTip(tip)) {
    try {
      reversal = await reverseTipShares({ sb, stripe, tip, reverseTotalCents: lostTotal, reason: 'dispute_lost', booking: bk });
    } catch (err) {
      reversalError = err;
      reversal = err?.reversal || reversal;
    }
  }

  if (changed) {
    await writeFinancialAudit(sb, {
      eventType: 'tip_dispute_sync', eventSource: source, bookingId: tip.booking_id,
      paymentIntentId: tip.stripe_payment_intent_id,
      idempotencyKey: auditKey,
      metadata: { tipId: tip.id, disputeId: dispute?.id || null, disputeStatus: dispute?.status || null, amountCents: dispute?.amount ?? null, lostTotalCents: status === TIP_STATUS.DISPUTE_LOST ? lostTotal : null, ref: bk?.ref || null },
    });
    const word = status === TIP_STATUS.DISPUTE_LOST ? 'lost' : status === TIP_STATUS.DISPUTE_WON ? 'won' : 'opened';
    await logActivity(sb, {
      bookingId: tip.booking_id, eventType: 'tip_disputed', actorType: 'stripe', actorName: 'Stripe',
      description: `The customer's bank dispute on the ${money(amount)} tip was ${word}`,
      metadata: { tipId: tip.id, disputeId: dispute?.id || null, disputeStatus: dispute?.status || null },
    }).catch(() => {});
    const service = bk?.service || 'a job you finished';
    const easerLine = status === TIP_STATUS.DISPUTE_LOST
      ? (cents, waiting) => `The customer's bank took back ${money(cents)} of your tip for ${service}.${waiting ? ' It will be taken from your Stripe balance.' : ''}`
      : status === TIP_STATUS.DISPUTE_WON
        ? () => `The bank dispute on your tip for ${service} was closed in our favor. Your tip stays with you.`
        : () => `The customer's bank opened a dispute on your tip for ${service}. We are answering it.`;
    await tellOwnerAndEasers({
      sb, tip, booking: bk,
      parts: status === TIP_STATUS.DISPUTE_LOST
        ? tipReversalParts({ tip, allocations: reversal.allocations, fromCents: refunded, toCents: lostTotal, waiting: reversal.waiting })
        : null,
      ownerKey: auditKey,
      ownerSubject: `Tip dispute ${word} - ${bk?.ref || ''}`,
      ownerLine: `The bank dispute on the ${money(amount)} tip on ${esc(bk?.ref || '')} was ${word}${dispute?.status ? ` (Stripe: ${esc(dispute.status)})` : ''}. Answer open disputes in the Stripe Dashboard under Disputes.`,
      easerTitle: status === TIP_STATUS.DISPUTE_WON ? 'Tip dispute closed' : 'A tip is disputed',
      easerBody: easerLine,
      reversalWaiting: reversal.waiting,
    });
  }
  if (reversalError) throw reversalError;
  return { status, reversal, changed };
}

/**
 * Take back reverseTotalCents (cumulative) of a platform tip, split across the
 * Easers in proportion to their shares.
 *
 * Stripe decides, not our record of it: the tip's transfers are listed first
 * (the same call sendTipTransfers uses), so a transfer whose answer was lost is
 * adopted before anything is called unsent, and what each Easer has already
 * given back is the transfer's own amount_reversed, so a reversal whose record
 * failed is never taken twice. A share Stripe proves was never sent is reduced
 * instead. A reversal Stripe refuses (the Easer's balance is short), or one
 * that cannot be checked, waits and is retried by reconciliation; the owner
 * sees it as money owed to us.
 */
export async function reverseTipShares({ sb, stripe, tip, reverseTotalCents, reason, booking = null }) {
  const allocations = (await loadTipAllocations(sb, { tipIds: [tip.id] })).get(tip.id) || [];
  const plan = planTipReversals(allocations, reverseTotalCents);
  const reversed = [];
  const waiting = [];
  const saveErrors = [];
  if (!allocations.some(a => (plan.get(a.easerId) || 0) > 0)) return { reversed, waiting, allocations };

  let listed = null;
  try {
    const list = await stripe.transfers.list({ transfer_group: `tip_${tip.id}`, limit: 100 });
    listed = (list?.data || []).filter(t => t?.metadata?.type === 'tip' && t.metadata.tip_id === tip.id);
  } catch (err) {
    // Without Stripe's answer nothing is decided: no share is called unsent
    // and nothing is taken. Reconciliation asks again.
    for (const a of allocations) {
      const target = plan.get(a.easerId) || 0;
      if (target > Number(a.reversedCents || 0)) {
        waiting.push({ easerId: a.easerId, cents: target - Number(a.reversedCents || 0), error: `Stripe could not be checked: ${err?.message || err}` });
      }
    }
    return { reversed, waiting, allocations };
  }

  for (const a of allocations) {
    const target = plan.get(a.easerId) || 0;
    let transfer = a.stripeTransferId
      ? listed.find(t => t.id === a.stripeTransferId) || null
      : listed.find(t => t.metadata?.easer_id === a.easerId) || null;
    if (!transfer && a.stripeTransferId) {
      try {
        transfer = await stripe.transfers.retrieve(a.stripeTransferId);
      } catch (err) {
        if (target > Number(a.reversedCents || 0)) waiting.push({ easerId: a.easerId, cents: target - Number(a.reversedCents || 0), error: err?.message || String(err) });
        continue;
      }
    }

    if (!transfer) {
      // Stripe proves nothing was sent to this Easer: the share is reduced.
      const have = Number(a.reversedCents || 0);
      if (target <= have) continue;
      Object.assign(a, {
        reversedCents: target,
        status: target >= a.amountCents ? TIP_TRANSFER_STATUS.CANCELLED : a.status,
        statusReason: target >= a.amountCents ? 'refunded_before_sending' : a.statusReason,
      });
      await saveTipAllocation(sb, tip, a);
      reversed.push({ easerId: a.easerId, cents: target - have });
      continue;
    }

    const adopted = !a.stripeTransferId || a.status !== TIP_TRANSFER_STATUS.SENT;
    if (adopted) {
      // A transfer the record missed (its answer was lost): adopt it first.
      Object.assign(a, {
        status: TIP_TRANSFER_STATUS.SENT,
        stripeTransferId: transfer.id,
        destinationAccountId: typeof transfer.destination === 'string' ? transfer.destination : (transfer.destination?.id || a.destinationAccountId || null),
        statusReason: null,
        sentAt: a.sentAt || isoFromUnix(transfer.created),
        fundsAvailableAt: laterIso(a.fundsAvailableAt, isoFromUnix(transfer.created)),
      });
    }
    const sentCents = Math.max(0, Number(transfer.amount || 0));
    const stripeReversed = Math.max(0, Number(transfer.amount_reversed || 0));
    const kept = Math.max(0, sentCents - stripeReversed);
    // What this Easer no longer holds: anything reduced before sending, plus
    // what Stripe has already taken back.
    const have = Math.max(0, Number(a.amountCents || 0) - kept);
    if (target <= have) {
      if (adopted || Number(a.reversedCents || 0) !== have || String(a.statusReason || '').startsWith('reversal_waiting')) {
        Object.assign(a, { reversedCents: have, statusReason: null });
        await saveTipAllocation(sb, tip, a);
      }
      continue;
    }
    const delta = Math.min(target - have, kept);
    if (delta <= 0) continue;
    try {
      await stripe.transfers.createReversal(transfer.id, {
        amount: delta,
        metadata: { type: 'tip', tip_id: tip.id, easer_id: a.easerId, reason },
      }, { idempotencyKey: `tip-reversal-${tip.id}-${a.easerId}-${have}-${target}` });
    } catch (err) {
      const why = `reversal_waiting:${err?.code || err?.type || 'error'}`;
      if (a.statusReason !== why || Number(a.reversedCents || 0) !== have) {
        Object.assign(a, { statusReason: why, reversedCents: have });
        await saveTipAllocation(sb, tip, a).catch(() => {});
      }
      waiting.push({ easerId: a.easerId, cents: delta, error: err?.message || String(err) });
      continue;
    }
    // Stripe took it. A record that fails now is fixed by the next call,
    // which reads amount_reversed from Stripe instead of this record.
    reversed.push({ easerId: a.easerId, cents: delta });
    Object.assign(a, { reversedCents: have + delta, statusReason: null });
    await saveTipAllocation(sb, tip, a).catch(err => saveErrors.push(err?.message || String(err)));
  }
  if (reversed.length) {
    await writeFinancialAudit(sb, {
      eventType: 'tip_transfer_reversal', eventSource: 'tips', bookingId: tip.booking_id,
      paymentIntentId: tip.stripe_payment_intent_id,
      idempotencyKey: `tip-reversal:${tip.id}:${reverseTotalCents}`,
      metadata: { tipId: tip.id, reason, reverseTotalCents, reversed, waiting, ref: booking?.ref || null },
    });
  }
  if (saveErrors.length) {
    const error = new Error(`Tip reversal made in Stripe, but its record could not be saved: ${saveErrors[0]}`);
    error.reversal = { reversed, waiting, allocations };
    throw error;
  }
  return { reversed, waiting, allocations };
}

// ── Owner refund (api/owner/tips.js) ────────────────────────────────────────

/**
 * Refund a platform tip (all of it by default) and take each Easer's share
 * back. The idempotency key is the refunded total after this refund, so a
 * double click refunds once.
 *
 * Once Stripe has made the refund this never throws: the money has moved, so
 * a later step that fails comes back as syncError (the webhook and the daily
 * Stripe check finish the record). A refusal from Stripe throws
 * STRIPE_REFUND_REFUSED; no answer from Stripe throws STRIPE_REFUND_UNKNOWN.
 */
export async function refundTip({ sb, stripe, tip, amountCents = null }) {
  if (!isPlatformTip(tip)) {
    const error = new Error('This tip was charged on the Easer\'s own Stripe account. Refund it in the Stripe Dashboard on that account.');
    error.code = 'LEGACY_DIRECT_CHARGE';
    throw error;
  }
  if (!isSettledTip(tip)) {
    const error = new Error('Only a tip the customer paid can be refunded.');
    error.code = 'TIP_NOT_PAID';
    throw error;
  }
  const already = Number(tip.refunded_cents || 0);
  const left = Number(tip.amount_cents || 0) - already;
  const amount = amountCents == null ? left : Math.round(Number(amountCents));
  if (!Number.isFinite(amount) || amount <= 0 || amount > left) {
    const error = new Error(left <= 0 ? 'This tip is already fully refunded.' : `Refund between $0.01 and ${money(left)}.`);
    error.code = 'TIP_REFUND_AMOUNT';
    throw error;
  }
  let refund;
  try {
    refund = await stripe.refunds.create({
      payment_intent: tip.stripe_payment_intent_id,
      amount,
      metadata: { type: 'tip', tip_id: tip.id, booking_id: tip.booking_id },
    }, { idempotencyKey: `tip-refund-${tip.id}-${already + amount}` });
  } catch (err) {
    const error = new Error(err?.message || 'no reason given');
    error.code = isDefinitiveStripeRefusal(err) ? 'STRIPE_REFUND_REFUSED' : 'STRIPE_REFUND_UNKNOWN';
    throw error;
  }
  // The refund exists: record it before anything else can fail.
  await writeFinancialAudit(sb, {
    eventType: 'tip_refund_owner', eventSource: 'owner', bookingId: tip.booking_id,
    paymentIntentId: tip.stripe_payment_intent_id, refundId: refund?.id || null,
    idempotencyKey: `tip-refund-owner:${tip.id}:${already + amount}`,
    metadata: { tipId: tip.id, amountCents: amount, refundStatus: refund?.status || null },
  });
  try {
    const live = await retrieveTipIntent(stripe, tip);
    const charge = chargeOf(live) || { amount_refunded: already + amount };
    const synced = await syncTipRefund({ sb, stripe, tip, charge, source: 'owner' });
    return { refund, ...synced, syncError: null };
  } catch (err) {
    console.error('[tips] refund made, record not finished:', err?.message || err);
    return { refund, refundedCents: already + amount, reversal: { reversed: [], waiting: [], allocations: [] }, changed: false, syncError: err?.message || String(err) };
  }
}

// ── Telling people ──────────────────────────────────────────────────────────

async function announceTip({ sb, tip, booking, allocations, intentId }) {
  const crew = (allocations || []).length > 1;
  const easers = await namesFor(sb, (allocations || []).map(a => a.easerId).concat(tip.easer_id));
  const leadFirst = firstNameOf(easers.get(tip.easer_id) || booking?.assembler_name, 'your pro');
  const parts = crew
    ? ` (${allocations.map(a => `${firstNameOf(easers.get(a.easerId), 'Easer')} ${money(a.amountCents)}`).join(', ')})`
    : '';
  await logActivity(sb, {
    bookingId: tip.booking_id,
    eventType: 'tip_succeeded',
    actorType: 'customer',
    actorName: booking?.customer_name || 'Customer',
    description: crew
      ? `Customer tipped the crew ${money(tip.amount_cents)}${parts}`
      : `Customer tipped ${leadFirst} ${money(tip.amount_cents)}`,
    metadata: { tipId: tip.id, amountCents: tip.amount_cents, paymentIntentId: intentId, shares: (allocations || []).map(a => ({ easerId: a.easerId, cents: a.amountCents })) },
  }).catch(() => {});

  const recipients = (allocations || []).length ? allocations : [{ easerId: tip.easer_id, amountCents: tip.amount_cents, status: null }];
  for (const a of recipients) {
    const where = a.status === TIP_TRANSFER_STATUS.SENT || !isPlatformTip(tip)
      ? 'Paid to your Stripe account.'
      : a.status === TIP_TRANSFER_STATUS.WAITING && String(a.statusReason || '').startsWith('easer_cannot_receive')
        ? 'It is paid to your Stripe account when your payout setup is finished.'
        : 'It is on its way to your Stripe account.';
    await sendPushToUser(a.easerId, {
      title: `You got a ${money(a.amountCents)} tip`,
      body: crew
        ? `Your share of the ${money(tip.amount_cents)} tip for ${booking?.service || 'a job you finished'}. ${where}`
        : `For ${booking?.service || 'a job you finished'}. ${where}`,
      jobId: tip.booking_id,
    }, { bookingId: tip.booking_id, notificationType: 'customer_tip', recipientType: 'easer' }).catch(() => {});
  }

  if (booking?.customer_email || tip.customer_email) {
    const to = booking?.customer_email || tip.customer_email;
    await sendEmail({
      to,
      subject: `Your tip for ${crew ? 'your pros' : leadFirst} - ${booking?.ref || ''}`,
      html: buildTipReceiptEmail({ booking, tip, crew, leadFirst }),
      meta: {
        bookingId: tip.booking_id,
        notificationType: 'customer_tip_receipt',
        recipientType: 'customer',
        notificationKey: `tip-receipt:${tip.id}`,
      },
    }).catch(err => console.error('[tips] receipt email failed:', err?.message || err));
  }
}

/** The customer's receipt for a tip: greeting, the amount, where it went, one next step. */
export function buildTipReceiptEmail({ booking = {}, tip = {}, crew = false, leadFirst = 'your pro' }) {
  const first = firstNameOf(booking.customer_name, 'there');
  const who = crew ? 'your pros, shared between them' : esc(leadFirst);
  const amount = money(tip.amount_cents);
  const row = (label, value, strong = false) => `<tr><td style="padding:6px 0;font-size:14px;color:#52525b">${label}</td><td style="padding:6px 0;font-size:14px;text-align:right;color:#1a1a1a${strong ? ';font-weight:700' : ''}">${value}</td></tr>`;
  const body = `<p style="margin:0 0 12px;font-size:15px;color:#3f3f46;line-height:1.7">Hi ${esc(first)},</p>
<p style="margin:0 0 12px;font-size:15px;color:#3f3f46;line-height:1.7">Thank you for your tip. We received it, and all of it goes to ${who}.</p>
<table width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 16px;border-top:1px solid #e4e4e7;border-bottom:1px solid #e4e4e7">
${row('Tip', amount)}
${row('Total charged to your card', amount, true)}
</table>
<p style="margin:0;font-size:15px;color:#3f3f46;line-height:1.7">It appears on your card statement as a charge from AssembleAtEase, separate from your booking. Your booking details are on Track My Booking.</p>`;
  return buildStatusEmail({
    customerName: booking.customer_name || '',
    ref: booking.ref || '',
    status: 'Tip received',
    statusColor: '#065f46',
    statusBg: '#d1fae5',
    headline: 'Thank you for your tip',
    bodyHtml: body,
    button: { href: 'https://www.assembleatease.com/track', label: 'Track My Booking' },
  });
}

async function alertOwnerTipWaiting({ sb, tip, booking, waiting }) {
  for (const w of waiting) {
    await sendEmail({
      to: ownerEmail(),
      subject: `Tip waiting for ${w.name || 'an Easer'} - ${booking?.ref || ''}`,
      html: `<p>${money(w.amountCents - (w.reversedCents || 0))} of the ${money(tip.amount_cents)} tip on <strong>${esc(booking?.ref || '')}</strong> is waiting for <strong>${esc(w.name || 'the Easer')}</strong>: their Stripe account cannot receive transfers yet (${esc(w.statusReason || 'not ready')}).</p><p>It is sent automatically once their payout setup is finished; the daily Stripe check retries it. It never goes to anyone else.</p>`,
      meta: { bookingId: tip.booking_id, notificationType: 'tip_transfer_waiting_owner', recipientType: 'owner', notificationKey: `tip-waiting:${tip.id}:${w.easerId}` },
    }).catch(() => {});
  }
}

/**
 * The owner's email and each Easer's push for one tip change.
 * parts: what this change takes from each Easer (tipReversalParts); an Easer
 * whose part is $0 is not told. null: a change that moves no money (a dispute
 * opened or won), told to every Easer with a share.
 */
async function tellOwnerAndEasers({ sb, tip, booking, parts = null, ownerKey, ownerSubject, ownerLine, easerTitle, easerBody, reversalWaiting = [] }) {
  const waitingLine = reversalWaiting.length
    ? `<p><strong>Still owed to us:</strong> ${reversalWaiting.map(w => money(w.cents)).join(', ')} could not be taken back yet. The daily Stripe check retries it.</p>`
    : '';
  await sendEmail({
    to: ownerEmail(),
    subject: ownerSubject,
    html: `<p>${ownerLine}</p>${waitingLine}<p>Open Financials, then Payouts, then Tips to see every tip.</p>`,
    meta: { bookingId: tip.booking_id, notificationType: 'tip_change_owner', recipientType: 'owner', notificationKey: ownerKey },
  }).catch(() => {});
  let recipients;
  if (parts) {
    recipients = [...parts.entries()].filter(([, p]) => p.cents > 0).map(([easerId, p]) => ({ easerId, cents: p.cents, waiting: p.waiting }));
  } else {
    const list = (await loadTipAllocations(sb, { tipIds: [tip.id] }).catch(() => new Map())).get(tip.id) || [];
    const ids = list.length ? list.map(a => a.easerId) : [tip.easer_id];
    recipients = [...new Set(ids.filter(Boolean))].map(easerId => ({ easerId, cents: 0, waiting: false }));
  }
  for (const r of recipients) {
    await sendPushToUser(r.easerId, {
      title: easerTitle,
      body: easerBody(r.cents, r.waiting),
      jobId: tip.booking_id,
    }, { bookingId: tip.booking_id, notificationType: 'customer_tip_reversed', recipientType: 'easer' }).catch(() => {});
  }
}

async function namesFor(sb, ids) {
  const out = new Map();
  const unique = [...new Set((ids || []).filter(Boolean))];
  if (!unique.length) return out;
  try {
    const { data } = await sb.from('profiles').select('id, full_name').in('id', unique);
    (data || []).forEach(p => out.set(p.id, p.full_name || ''));
  } catch { /* names are a courtesy */ }
  return out;
}

// ── Reconciliation (api/cron/stripe-reconciliation.js) ─────────────────────

/**
 * Compare one tip with Stripe and repair it through the paths above. Returns
 * what still needs a person (named by booking ref and Easer), and what was
 * fixed. Never touches a booking's own payment.
 */
export async function reconcileTip({ sb, stripe, tip, booking = null, now = Date.now(), staleMinutes = 30 }) {
  const out = { fixed: [], findings: [] };
  const bk = booking || await loadBookingForTip(sb, tip.booking_id).catch(() => null);
  const ref = bk?.ref || `booking ${String(tip.booking_id || '').slice(0, 8)}`;
  const leadName = bk?.assembler_name || 'the Easer';
  const ageMs = now - Date.parse(tip.created_at || 0);
  if (tip.status === TIP_STATUS.PENDING && ageMs < staleMinutes * 60000) return out;

  let intent;
  try {
    intent = await retrieveTipIntent(stripe, tip);
  } catch (err) {
    out.findings.push({ ref, kind: 'tip_unreadable', detail: `The ${money(tip.amount_cents)} tip for ${leadName} could not be read from Stripe: ${err?.message || 'unknown error'}` });
    return out;
  }

  if (!isPlatformTip(tip)) {
    if (intent.status === 'succeeded' && !isSettledTip(tip)) {
      out.findings.push({ ref, kind: 'tip_paid_but_unrecorded', detail: `Stripe took ${money(intent.amount_received || intent.amount)} for a tip to ${leadName} (charged on their own account) but the books still say ${tip.status}` });
    }
    return out;
  }

  // A tip the customer never finished: Stripe says nothing was paid, and a day
  // has passed. Close it so the owner's list and the timeline stop calling it
  // in progress. Nobody is told; nothing was charged.
  if (tip.status === TIP_STATUS.PENDING && UNFINISHED_INTENT_STATUSES.includes(intent.status)
    && ageMs >= ABANDONED_TIP_HOURS * 3600000) {
    const closed = await closeAbandonedTip({ sb, stripe, tip, intent });
    if (closed.closed) { out.closed = true; return out; }
    if (closed.intent) intent = closed.intent;
  }

  if (intent.status === 'succeeded') {
    try {
      const settled = await settleTip({ sb, stripe, tip, intent, booking: bk, source: 'reconciliation' });
      if (settled.promoted) out.fixed.push({ ref, kind: 'tip_recorded_from_stripe', detail: `Recorded the ${money(settled.amountCents)} tip for ${leadName} that Stripe had taken` });
      for (const w of settled.waiting || []) {
        out.findings.push({ ref, kind: 'tip_share_waiting', detail: `${money(w.amountCents - (w.reversedCents || 0))} of the tip is waiting for ${w.name || 'an Easer'}: their Stripe account cannot receive transfers yet` });
      }
      if (settled.transferError) {
        out.findings.push({ ref, kind: 'tip_transfer_unfinished', detail: `The tip for ${leadName} is paid but a share could not be sent yet: ${settled.transferError}` });
      }
    } catch (err) {
      const kind = isSettledTip(tip) ? 'tip_transfer_unfinished' : 'tip_paid_but_unrecorded';
      out.findings.push({ ref, kind, detail: kind === 'tip_paid_but_unrecorded'
        ? `Stripe took ${money(intent.amount_received || intent.amount)} for a tip to ${leadName} but it could not be recorded: ${err?.message || err}`
        : `The tip for ${leadName} is paid but a share could not be sent yet: ${err?.message || err}` });
    }
    const charge = chargeOf(intent);
    const fresh = await findTipByPaymentIntent(sb, tip.stripe_payment_intent_id).catch(() => null) || tip;
    if (charge && (Number(charge.amount_refunded || 0) > 0 || Number(fresh.refunded_cents || 0) > 0)) {
      // Records a refund the books missed and retries any share not taken back
      // yet; Stripe decides both (syncTipRefund, reverseTipShares).
      const synced = await syncTipRefund({ sb, stripe, tip: fresh, charge, source: 'reconciliation', booking: bk });
      if (synced.changed) out.fixed.push({ ref, kind: 'tip_refund_recorded', detail: `Recorded the refund Stripe shows on the tip for ${leadName}` });
      for (const w of synced.reversal?.waiting || []) out.findings.push({ ref, kind: 'tip_reversal_waiting', detail: `${money(w.cents)} of a refunded tip could not be taken back from an Easer yet: ${w.error || 'no reason given'}` });
    }
    if (charge?.disputed || [TIP_STATUS.DISPUTED, TIP_STATUS.DISPUTE_LOST].includes(fresh.status)) {
      try {
        const disputes = await stripe.disputes.list({ charge: charge.id, limit: 10 });
        const latest = (disputes?.data || []).sort((a, b) => Number(b.created || 0) - Number(a.created || 0))[0];
        if (latest) {
          // Read again: the refund step above may have just moved the row.
          const current = await findTipByPaymentIntent(sb, tip.stripe_payment_intent_id).catch(() => null) || fresh;
          const synced = await syncTipDispute({ sb, stripe, tip: current, dispute: latest, source: 'reconciliation', booking: bk });
          if (synced.changed) out.fixed.push({ ref, kind: 'tip_dispute_recorded', detail: `Recorded the bank dispute on the tip for ${leadName} (${latest.status})` });
          for (const w of synced.reversal.waiting || []) out.findings.push({ ref, kind: 'tip_reversal_waiting', detail: `${money(w.cents)} of a disputed tip could not be taken back from an Easer yet` });
        }
      } catch (err) {
        out.findings.push({ ref, kind: 'tip_dispute_unreadable', detail: `The dispute on the tip for ${leadName} could not be read: ${err?.message || err}` });
      }
    }
  }
  return out;
}

/** Stripe statuses that mean the customer has not paid and is not paying. */
const UNFINISHED_INTENT_STATUSES = Object.freeze(['requires_payment_method', 'requires_confirmation', 'requires_action', 'canceled']);
/** How long an unfinished tip stays open before reconciliation closes it. */
export const ABANDONED_TIP_HOURS = 24;

async function closeAbandonedTip({ sb, stripe, tip, intent }) {
  if (intent.status !== 'canceled') {
    try {
      await stripe.paymentIntents.cancel(intent.id);
    } catch {
      // Paid in the meantime, or Stripe did not answer: never mark it failed.
      const again = await retrieveTipIntent(stripe, tip).catch(() => null);
      if (again?.status !== 'canceled') return { closed: false, intent: again };
    }
  }
  const rows = await updateTipRow(sb, tip.id, { status: TIP_STATUS.FAILED }, { fromStatuses: [TIP_STATUS.PENDING] });
  if (rows.length) {
    await logActivity(sb, {
      bookingId: tip.booking_id, eventType: 'tip_abandoned', actorType: 'system', actorName: 'Stripe check',
      description: `The customer did not finish a ${money(tip.amount_cents)} tip. Nothing was charged.`,
      metadata: { tipId: tip.id, paymentIntentId: tip.stripe_payment_intent_id, stripeStatus: intent.status },
    }).catch(() => {});
  }
  return { closed: rows.length > 0 };
}

// ── The owner's view (api/owner/tips.js, api/owner/financial-dashboard.js) ──

const OWNER_TIP_COLUMNS = 'id, booking_id, easer_id, amount_cents, stripe_fee_cents, easer_net_cents, stripe_account_id, stripe_payment_intent_id, status, refunded_cents, customer_email, created_at';

/**
 * Every tip a customer paid or is paying (failed attempts left out), newest
 * first, with the booking ref, each Easer's share and where it stands.
 */
export async function loadOwnerTips(sb, { limit = 1000 } = {}) {
  const { data, error } = await sb.from('booking_tips').select(OWNER_TIP_COLUMNS)
    .neq('status', TIP_STATUS.FAILED)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Tips could not be read: ${error.message || error}`);
  const tips = data || [];
  if (!tips.length) return [];
  const bookingIds = [...new Set(tips.map(t => t.booking_id).filter(Boolean))];
  const refs = new Map();
  const { data: bookings } = await sb.from('bookings').select('id, ref, service, assembler_name, is_test_booking').in('id', bookingIds);
  (bookings || []).forEach(b => refs.set(b.id, b));
  let allocations = new Map();
  try { allocations = await loadTipAllocations(sb, { tipIds: tips.map(t => t.id) }); } catch { allocations = new Map(); }
  const easerIds = new Set(tips.map(t => t.easer_id));
  for (const list of allocations.values()) list.forEach(a => easerIds.add(a.easerId));
  const names = await namesFor(sb, [...easerIds]);
  return tips.map(t => {
    const b = refs.get(t.booking_id) || {};
    const shares = (allocations.get(t.id) || []).map(a => ({
      easerId: a.easerId,
      name: names.get(a.easerId) || 'Easer',
      role: a.role,
      amountCents: a.amountCents,
      reversedCents: a.reversedCents || 0,
      status: a.status,
      statusReason: a.statusReason || null,
      stripeTransferId: a.stripeTransferId || null,
    }));
    return {
      id: t.id,
      bookingId: t.booking_id,
      ref: b.ref || null,
      service: b.service || null,
      isTestBooking: b.is_test_booking === true,
      easerName: names.get(t.easer_id) || b.assembler_name || 'Easer',
      amountCents: Number(t.amount_cents || 0),
      refundedCents: Number(t.refunded_cents || 0),
      stripeFeeCents: t.stripe_fee_cents == null ? null : Number(t.stripe_fee_cents),
      platformCharge: isPlatformTip(t),
      status: t.status,
      paymentIntentId: t.stripe_payment_intent_id,
      createdAt: t.created_at,
      shares,
      canRefund: isPlatformTip(t) && isSettledTip(t) && Number(t.refunded_cents || 0) < Number(t.amount_cents || 0),
    };
  });
}

/**
 * What happened to one tip's money, from its shares when they are recorded:
 *   toEasers        what the Easers hold (sent and not yet taken back) or are
 *                   still owed (a share not sent yet), never what was
 *                   refunded or taken by a lost dispute
 *   disputeLost     what the customer's bank took in a lost dispute
 *   owedBack        what an Easer still has to give back (a reversal that is
 *                   waiting): inside toEasers until it is taken
 * Matches the Easers' own shares and their 1099 figures, which subtract the
 * same reversals.
 */
export function tipMoneyOutcome(t = {}) {
  const amount = Math.max(0, Number(t.amountCents || 0));
  const refunded = Math.min(amount, Math.max(0, Number(t.refundedCents || 0)));
  const shares = Array.isArray(t.shares) ? t.shares : [];
  const reversedTotal = shares.reduce((s, x) => s + Math.min(Math.max(0, Number(x.amountCents || 0)), Math.max(0, Number(x.reversedCents || 0))), 0);
  // Before migration 143 a lost dispute is stored as 'disputed': the shares
  // taken back beyond the refunds say it was lost.
  const lost = t.status === TIP_STATUS.DISPUTE_LOST
    || (t.status === TIP_STATUS.DISPUTED && reversedTotal > refunded);
  const disputeLost = lost ? Math.max(0, amount - refunded) : 0;
  const shouldHold = Math.max(0, amount - refunded - disputeLost);
  const toEasers = shares.length
    ? shares.reduce((s, x) => s + Math.max(0, Number(x.amountCents || 0) - Math.max(0, Number(x.reversedCents || 0))), 0)
    : shouldHold;
  return { amount, refunded, disputeLost, toEasers, owedBack: Math.max(0, toEasers - shouldHold) };
}

/**
 * The owner's money view of tips: what customers paid, what went back (refunds
 * and lost disputes), what the Easers keep, and the Stripe fee WE paid on tips
 * we charged (a platform cost). Tips are never revenue and never taxed. Test
 * bookings are left out.
 */
export function summarizeOwnerTips(tips = []) {
  const paid = tips.filter(t => SETTLED_TIP_STATUSES.includes(t.status) && !t.isTestBooking);
  const outcomes = paid.map(tipMoneyOutcome);
  const platform = paid.filter(t => t.platformCharge);
  return {
    count: paid.length,
    customerPaidCents: outcomes.reduce((s, o) => s + o.amount, 0),
    refundedCents: outcomes.reduce((s, o) => s + o.refunded, 0),
    disputeLostCents: outcomes.reduce((s, o) => s + o.disputeLost, 0),
    paidToEasersCents: outcomes.reduce((s, o) => s + o.toEasers, 0),
    owedBackByEasersCents: outcomes.reduce((s, o) => s + o.owedBack, 0),
    platformFeeCents: platform.reduce((s, t) => s + Number(t.stripeFeeCents || 0), 0),
    platformFeeUnknownCount: platform.filter(t => t.stripeFeeCents == null).length,
    sharesWaitingCount: paid.reduce((s, t) => s + (t.shares || []).filter(x => x.status === TIP_TRANSFER_STATUS.WAITING).length, 0),
  };
}

/** Tips with a share not sent yet (pending, sending or waiting), whatever their age. */
export async function listTipsWithUnsentShares(sb) {
  const open = [TIP_TRANSFER_STATUS.PENDING, TIP_TRANSFER_STATUS.SENDING, TIP_TRANSFER_STATUS.WAITING];
  const { data, error } = await sb.from('booking_tip_transfers').select('tip_id, status').in('status', open);
  if (!error) return [...new Set((data || []).map(r => r.tip_id).filter(Boolean))];
  if (!isMissingTipTransfersTable(error)) throw new Error(`Tip shares could not be read: ${error.message || error}`);
  const { data: rows, error: auditError } = await sb.from('financial_event_audit')
    .select('booking_id, metadata, created_at')
    .eq('event_type', ALLOCATION_EVENT)
    .order('created_at', { ascending: true });
  if (auditError) throw new Error(`Tip shares could not be read: ${auditError.message || auditError}`);
  const latest = new Map();
  for (const row of rows || []) {
    const a = allocationFromAudit(row);
    if (a.tipId && a.easerId) latest.set(`${a.tipId}:${a.easerId}`, a);
  }
  return [...new Set([...latest.values()].filter(a => open.includes(a.status)).map(a => a.tipId))];
}

function isoFromUnix(seconds) {
  return Number.isFinite(Number(seconds)) && Number(seconds) > 0 ? new Date(Number(seconds) * 1000).toISOString() : new Date().toISOString();
}

/** The later of two ISO dates (either may be missing). */
export function laterIso(a, b) {
  const ta = a ? Date.parse(a) : NaN;
  const tb = b ? Date.parse(b) : NaN;
  if (!Number.isFinite(ta)) return Number.isFinite(tb) ? new Date(tb).toISOString() : null;
  if (!Number.isFinite(tb)) return new Date(ta).toISOString();
  return new Date(Math.max(ta, tb)).toISOString();
}

/** Whether an audit row with this key already exists (the "told already" check before migration 143). */
async function tipAuditExists(sb, eventType, idempotencyKey) {
  try {
    const { data, error } = await sb.from('financial_event_audit').select('id')
      .eq('event_type', eventType).eq('idempotency_key', idempotencyKey).limit(1);
    return !error && (data || []).length > 0;
  } catch {
    return false;
  }
}

function numberOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
