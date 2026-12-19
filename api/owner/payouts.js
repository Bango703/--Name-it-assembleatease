import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { classifyOutstandingPayout, loadLedgerFirstFinanceRows, summarizeFinanceRows } from './_finance-ledger.js';
import { formatUsPhone } from '../_phone.js';

export { classifyOutstandingPayout } from './_finance-ledger.js';

/**
 * GET /api/owner/payouts
 * Owner-only. Returns per-Easer payout ledger from completed bookings and
 * fee-bearing cancellations that created canonical Easer earnings.
 *
 * Each row:
 *   assembler_id, assembler_name, assembler_tier,
 *   jobs:          count of completed jobs
 *   total_charged: sum of amount_charged (actual captured, cents)
 *   total_owed:    sum of assembler_due (what the platform owes them, cents)
 *   total_paid:    sum where payout_status='paid' (cents)
 *   total_pending: unpaid, non-refunded canonical earnings (cents)
 *   total_pending_manual: the part of total_pending paid by hand (not Stripe
 *                  Connect). Connect pay is drawn from the Stripe balance; what
 *                  Stripe is short of it comes from /api/owner/easer-pay-in-stripe.
 *   last_job_date: most recent completed_at
 *
 * Also returns a summary of unpaid jobs (with booking refs) for quick action.
 */
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const sb = getSupabase();
  let finance;
  try {
    finance = await loadLedgerFirstFinanceRows(sb);
  } catch (error) {
    console.error('Payouts ledger-first load error:', error);
    return res.status(500).json({ error: 'Failed to load payout data' });
  }

  // Test bookings (including App Review demo jobs) owe nobody anything, as on
  // every other owner money panel.
  const earningsRows = (finance.rows || []).filter(r => r.assemblerId && r.isTestBooking !== true);

  // Aggregate per Easer
  const byEaser = {};
  for (const b of earningsRows || []) {
    const id = b.assemblerId;
    if (!byEaser[id]) {
      byEaser[id] = {
        assembler_id:   id,
        assembler_name: b.assemblerName || 'Unknown',
        assembler_tier: b.assemblerTier || null,
        jobs:           0,
        cancellation_earnings: 0,
        total_charged:  0,
        total_owed:     0,
        total_paid:     0,
        total_pending:  0,
        total_pending_manual: 0,
        total_payable:  0,
        total_connect_pending: 0,
        total_on_hold:  0,
        unpaid_jobs:    [],
        last_job_date:  null,
        last_earning_date: null,
        legacy_rows:    0,
      };
    }
    const e = byEaser[id];
    const charged = Number(b.netCharged || 0);
    const owed    = Number(b.owed || 0);
    const paid    = b.paidOut ? Number(b.payoutAmount || 0) : 0;

    if (b.status === 'completed') e.jobs++;
    if (b.cancellationEarnings) e.cancellation_earnings++;
    e.total_charged += charged;
    e.total_owed    += owed;
    e.total_paid    += paid;
    if (b.legacyDerived) e.legacy_rows++;

    if (!b.paidOut && ['pending', 'transferred', 'on_hold'].includes(b.payoutDisposition) && owed > 0) {
      e.total_pending += owed;
      if (b.payoutMode !== 'stripe_connect') e.total_pending_manual += owed;
      const payoutQueue = classifyOutstandingPayout(b);
      if (payoutQueue === 'on_hold') e.total_on_hold += owed;
      else if (payoutQueue === 'connect_pending') e.total_connect_pending += owed;
      else if (payoutQueue === 'payable') e.total_payable += owed;
      const eventMs = Date.parse(b.eventAt || b.date || '');
      const ageDays = Number.isFinite(eventMs)
        ? Math.max(0, Math.floor((Date.now() - eventMs) / 86400000))
        : null;
      e.unpaid_jobs.push({
        id: b.bookingId,
        ref: b.ref,
        service: b.service,
        date: b.date,
        event_type: b.eventType,
        event_at: b.eventAt,
        payout_status: b.payoutStatus,
        owed,
        disposition: b.payoutDisposition,
        review_status: b.payoutReviewStatus,
        review_notes: b.payoutReviewNotes,
        payout_mode: b.payoutMode,
        hold_reasons: b.payoutHoldReasons || [],
        hold_codes: b.payoutHoldCodes || [],
        // Owner words for a Connect payout waiting on Stripe funds, else null.
        owner_label: b.ownerPayoutLabel || null,
        waiting_since: b.connectWaitingSince || null,
        age_days: ageDays,
        source: b.legacyDerived ? 'legacy' : 'ledger',
      });
    }
    if (b.status === 'completed' && (!e.last_job_date || (b.completedAt && b.completedAt > e.last_job_date))) {
      e.last_job_date = b.completedAt || b.date;
    }
    if (!e.last_earning_date || (b.eventAt && b.eventAt > e.last_earning_date)) {
      e.last_earning_date = b.eventAt || b.date;
    }
  }

  const easerIds = Object.keys(byEaser);
  if (easerIds.length) {
    const { data: profiles, error: profileError } = await sb
      .from('profiles')
      // Connect readiness comes along so the payout column can say how this
      // Easer is actually paid. Without it the table showed a red
      // "Not selected" beside a live automatic transfer, because
      // payout_method_preference only ever describes a MANUAL payout.
      .select('id, email, phone, tier, payout_method_preference, account_closure_status, stripe_connect_account_id, stripe_connect_payouts_enabled, stripe_connect_onboarding_complete')
      .in('id', easerIds);
    if (profileError) {
      console.error('Payout contact lookup error:', profileError);
      return res.status(503).json({
        error: 'Payout amounts loaded, but Easer payment contacts could not be verified.',
        code: 'PAYOUT_CONTACT_TRUTH_UNAVAILABLE',
      });
    }
    (profiles || []).forEach(profile => {
      const easer = byEaser[profile.id];
      if (!easer) return;
      // The Easer's level today. A booking keeps the level from when it was
      // assigned, which showed an Easer as Professional months after a change.
      if (profile.tier) easer.assembler_tier = profile.tier;
      easer.email = profile.email || null;
      easer.phone = formatUsPhone(profile.phone);
      easer.payout_method_preference = profile.payout_method_preference || null;
      easer.account_closure_status = profile.account_closure_status || null;
      // Ready means Stripe will actually move the money without the owner
      // doing anything. Onboarded but payouts disabled is NOT ready, and the
      // table has to say so rather than imply either extreme.
      easer.connect_onboarded = profile.stripe_connect_onboarding_complete === true
        && !!profile.stripe_connect_account_id;
      easer.connect_payouts_ready = easer.connect_onboarded
        && profile.stripe_connect_payouts_enabled === true;
    });
  }

  const easers = Object.values(byEaser)
    .sort((a, b) => b.total_pending - a.total_pending); // most owed first

  const totals = easers.reduce((acc, e) => ({
    jobs:          acc.jobs          + e.jobs,
    cancellation_earnings: acc.cancellation_earnings + e.cancellation_earnings,
    total_charged: acc.total_charged + e.total_charged,
    total_owed:    acc.total_owed    + e.total_owed,
    total_paid:    acc.total_paid    + e.total_paid,
    total_pending: acc.total_pending + e.total_pending,
    total_pending_manual: acc.total_pending_manual + e.total_pending_manual,
    total_payable: acc.total_payable + e.total_payable,
    total_connect_pending: acc.total_connect_pending + e.total_connect_pending,
    total_on_hold: acc.total_on_hold + e.total_on_hold,
  }), {
    jobs: 0,
    cancellation_earnings: 0,
    total_charged: 0,
    total_owed: 0,
    total_paid: 0,
    total_pending: 0,
    total_pending_manual: 0,
    total_payable: 0,
    total_connect_pending: 0,
    total_on_hold: 0,
  });

  const financeTotals = summarizeFinanceRows(finance.rows || []);

  return res.status(200).json({
    easers,
    totals,
    finance_totals: financeTotals,
    reconciliation: finance.reconciliation,
  });
}
