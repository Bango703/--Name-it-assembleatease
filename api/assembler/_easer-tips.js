import {
  SETTLED_TIP_STATUSES,
  TIP_SHARE_BASIS,
  TIP_TRANSFER_STATUS,
  isPlatformTip,
  loadTipAllocations,
  money,
} from '../booking/_tips.js';

/**
 * THE Easer's view of their tips. A tip is not a platform payout and never
 * enters the payout ledger; it is shown beside earnings.
 *
 * Since 2026-12-20 a tip is charged by AssembleAtEase and passed in full to the
 * Easers on the job (api/booking/_tips.js): each Easer sees their OWN share,
 * all of it, and no processing fee (we pay it). A crew member reads "Your share
 * of the $X tip: $Y". Tips charged the old way, on the Easer's own Stripe
 * account, keep their recorded fee and net.
 */

const COUNTED = new Set(SETTLED_TIP_STATUSES);

/** What the Easer keeps from one tip charged the old way, after Stripe's fee and any refund. */
export function tipNetCents(row = {}) {
  const amount = Number(row.amount_cents || 0);
  const refunded = Number(row.refunded_cents || 0);
  const fee = row.stripe_fee_cents == null ? null : Number(row.stripe_fee_cents);
  const net = row.easer_net_cents != null ? Number(row.easer_net_cents) : (fee == null ? amount : amount - fee);
  return Math.max(0, net - refunded);
}

/** Totals over raw booking_tips rows (the owner's and the old per-row view). */
export function summarizeTips(rows = []) {
  const counted = rows.filter(r => COUNTED.has(r.status));
  return {
    count: counted.length,
    amountCents: counted.reduce((sum, r) => sum + Number(r.amount_cents || 0), 0),
    feeCents: counted.reduce((sum, r) => sum + Number(r.stripe_fee_cents || 0), 0),
    refundedCents: counted.reduce((sum, r) => sum + Number(r.refunded_cents || 0), 0),
    netCents: counted.reduce((sum, r) => sum + tipNetCents(r), 0),
    feePending: counted.some(r => r.stripe_fee_cents == null),
  };
}

/**
 * One tip as one Easer sees it. Returns null when this Easer has no part of it.
 *
 * @param tip    the booking_tips row
 * @param alloc  this Easer's share (booking_tip_transfers, or the audit fallback)
 */
export function easerTipView(tip = {}, alloc = null, easerId = null) {
  if (!COUNTED.has(tip.status)) return null;
  const tipAmount = Number(tip.amount_cents || 0);
  if (!isPlatformTip(tip)) {
    if (easerId && tip.easer_id !== easerId) return null;
    const refunded = Number(tip.refunded_cents || 0);
    return {
      platform: false,
      tipAmountCents: tipAmount,
      shareCents: tipAmount,
      reversedCents: refunded,
      keptCents: tipNetCents(tip),
      feeCents: tip.stripe_fee_cents == null ? null : Number(tip.stripe_fee_cents),
      isCrew: false,
      transferStatus: TIP_TRANSFER_STATUS.SENT,
      line: refunded > 0 ? `${money(refunded)} went back to the customer.` : 'Paid to your Stripe account.',
    };
  }
  // A platform tip before its shares are recorded: the lead's, whole.
  const share = alloc ? Number(alloc.amountCents || 0) : (easerId && tip.easer_id !== easerId ? 0 : tipAmount);
  if (share <= 0) return null;
  const reversed = alloc ? Number(alloc.reversedCents || 0) : 0;
  const isCrew = Boolean(alloc && alloc.basis && alloc.basis !== TIP_SHARE_BASIS.SOLO);
  const transferStatus = alloc?.status || TIP_TRANSFER_STATUS.PENDING;
  const statusReason = alloc?.statusReason || null;
  let line;
  if (reversed >= share) line = 'This tip went back to the customer.';
  else if (reversed > 0) line = `${money(reversed)} of your share went back to the customer.`;
  else {
    // "Paid" only once Stripe has the transfer (Rule 5). The payout-setup
    // sentence only when that is the reason it waits; any other wait (a share
    // not sent yet, a request with no answer, a transfer Stripe refused) is on
    // its way, and the daily Stripe check sends it.
    const where = transferStatus === TIP_TRANSFER_STATUS.SENT
      ? 'Paid to your Stripe account.'
      : transferStatus === TIP_TRANSFER_STATUS.WAITING && String(statusReason || '').startsWith('easer_cannot_receive')
        ? 'Paid to your Stripe account when your payout setup is finished.'
        : 'On its way to your Stripe account.';
    line = isCrew
      ? `Your share of the ${money(tipAmount)} tip: ${money(share)}${transferStatus === TIP_TRANSFER_STATUS.SENT ? '' : `. ${where}`}`
      : where;
  }
  return {
    platform: true,
    tipAmountCents: tipAmount,
    shareCents: share,
    reversedCents: reversed,
    keptCents: Math.max(0, share - reversed),
    feeCents: 0,
    isCrew,
    transferStatus,
    statusReason,
    line,
  };
}

/**
 * Totals over one Easer's tip views. amountCents is the Easer's own shares;
 * feePending stays true for tips we charge, so an app build that still reads it
 * says "Paid to your Stripe account." and never shows a fee deduction.
 */
export function summarizeEaserTipViews(views = []) {
  const list = views.filter(Boolean);
  const one = list.length === 1 ? list[0] : null;
  return {
    count: list.length,
    amountCents: list.reduce((s, v) => s + v.shareCents, 0),
    feeCents: list.reduce((s, v) => s + Number(v.feeCents || 0), 0),
    refundedCents: list.reduce((s, v) => s + v.reversedCents, 0),
    netCents: list.reduce((s, v) => s + v.keptCents, 0),
    feePending: list.some(v => v.platform || v.feeCents == null),
    // One tip on one job: its own sentence. Several: the plain fact.
    line: one ? one.line : 'Tips are yours in full and are paid to your Stripe account.',
    tipAmountCents: one ? one.tipAmountCents : list.reduce((s, v) => s + v.tipAmountCents, 0),
    shareCents: one ? one.shareCents : list.reduce((s, v) => s + v.shareCents, 0),
    isCrew: list.some(v => v.isCrew),
  };
}

/**
 * The sentence on the Easer's earnings and tax pages. Only what is settled:
 * which form carries tips, and whether one is filed below the threshold, wait
 * for the CPA (backlog TIP-1099-CPA D2, D3), so no form is named here.
 */
export const EASER_TIP_TAX_SENTENCE = 'Tips are yours in full and count as your income.';

const TIP_COLUMNS = 'id, booking_id, easer_id, amount_cents, stripe_fee_cents, easer_net_cents, stripe_account_id, refunded_cents, status, created_at';

/**
 * Every tip this Easer has a part of, as their views. A helper's tips are
 * found through their shares; a lead's also through booking_tips.easer_id.
 */
export async function loadEaserTipViews(sb, easerId, { bookingIds = null } = {}) {
  let leadQuery = sb.from('booking_tips').select(TIP_COLUMNS).eq('easer_id', easerId);
  if (bookingIds) leadQuery = leadQuery.in('booking_id', bookingIds);
  const { data: leadRows, error } = await leadQuery.order('created_at', { ascending: false }).limit(200);
  if (error) throw error;
  const rows = new Map((leadRows || []).map(r => [r.id, r]));

  let mine = new Map();
  try { mine = await loadTipAllocations(sb, { easerId }); } catch { mine = new Map(); }
  const otherIds = [...mine.keys()].filter(id => !rows.has(id));
  if (otherIds.length) {
    let q = sb.from('booking_tips').select(TIP_COLUMNS).in('id', otherIds);
    if (bookingIds) q = q.in('booking_id', bookingIds);
    const { data: helperRows } = await q;
    (helperRows || []).forEach(r => rows.set(r.id, r));
  }

  const out = [];
  for (const tip of rows.values()) {
    const alloc = (mine.get(tip.id) || []).find(a => a.easerId === easerId) || null;
    const view = easerTipView(tip, alloc, easerId);
    if (view) out.push({ tip, view });
  }
  out.sort((a, b) => String(b.tip.created_at || '').localeCompare(String(a.tip.created_at || '')));
  return out;
}

/** Every tip this Easer has received, newest first, with the job it was for. */
export async function loadEaserTips(sb, easerId) {
  const entries = await loadEaserTipViews(sb, easerId);
  const bookingIds = [...new Set(entries.map(e => e.tip.booking_id).filter(Boolean))];
  const refs = new Map();
  if (bookingIds.length) {
    const { data: bookings } = await sb.from('bookings').select('id, ref, service, date').in('id', bookingIds);
    (bookings || []).forEach(b => refs.set(b.id, b));
  }
  const summary = summarizeEaserTipViews(entries.map(e => e.view));
  summary.line = EASER_TIP_TAX_SENTENCE;
  return {
    summary,
    items: entries.map(({ tip, view }) => ({
      id: tip.id,
      bookingId: tip.booking_id,
      ref: refs.get(tip.booking_id)?.ref || null,
      service: refs.get(tip.booking_id)?.service || null,
      date: refs.get(tip.booking_id)?.date || null,
      // The Easer's own share, in full.
      amountCents: view.shareCents,
      tipAmountCents: view.tipAmountCents,
      feeCents: view.feeCents,
      refundedCents: view.reversedCents,
      netCents: view.keptCents,
      isCrew: view.isCrew,
      transferStatus: view.transferStatus,
      line: view.line,
      status: tip.status,
      createdAt: tip.created_at,
    })),
  };
}
