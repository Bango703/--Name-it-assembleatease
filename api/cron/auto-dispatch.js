import { getSupabase } from '../_supabase.js';
import { dispatchBooking } from '../booking/_dispatch-internal.js';
import { sendEmail, ownerEmail } from '../_email.js';
import { logCron } from './_cron-logger.js';
import { STAFFING_PAYMENT_STATUSES, isBookingPaymentReadyForStaffing } from '../_source-of-truth.js';
import { AREA_AUTOMATIC_DISPATCH_OFF } from '../_dispatch-areas.js';

/**
 * GET /api/cron/auto-dispatch
 * Runs every 30 minutes via Vercel cron.
 *
 * Finds confirmed bookings that:
 *   - Have no assembler assigned
 *   - Are not paused
 *   - Are not flagged for manual dispatch
 *   - Have no open (sent) offers in dispatch_offers table
 *
 * Deduplication is now handled by checking dispatch_offers table
 * rather than the legacy 2-hour time window on booking.dispatch_offered_at.
 * Retry/expiry logic is handled by the expire-offers cron (every 10 min).
 */
export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.authorization !== 'Bearer ' + secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const sb = getSupabase();

  // Confirmed, unassigned, not paused, not flagged
  const { data: candidates, error: candidatesError } = await sb
    .from('bookings')
    .select('id, ref, service, date, payment_status, total_price, deposit_amount, stripe_payment_intent_id, stripe_deposit_intent_id, stripe_payment_method_id, confirmed_by, stripe_dispute_id, stripe_dispute_status, gift_card_priority')
    .eq('status', 'confirmed')
    .in('payment_status', STAFFING_PAYMENT_STATUSES)
    .is('assembler_id', null)
    .eq('dispatch_paused', false)
    .eq('needs_manual_dispatch', false);

  if (candidatesError) {
    await logCron('auto-dispatch', { records: 0, status: 'error', error: candidatesError.message || String(candidatesError) });
    return res.status(503).json({ error: 'Automatic dispatch could not verify booking payment state.' });
  }

  const paymentReadyCandidates = (candidates || []).filter(b => isBookingPaymentReadyForStaffing(b));

  if (!paymentReadyCandidates.length) {
    await logCron('auto-dispatch', { status: 'ok', records: 0 });
    return res.status(200).json({ ok: true, dispatched: 0, message: 'Nothing to dispatch' });
  }

  // Filter out bookings that already have open (sent) offers in dispatch_offers table
  const { data: openOffers, error: openOffersError } = await sb
    .from('dispatch_offers')
    .select('booking_id')
    .in('booking_id', paymentReadyCandidates.map(b => b.id))
    .eq('offer_status', 'sent')
    .gt('expires_at', new Date().toISOString());

  if (openOffersError) {
    await logCron('auto-dispatch', { records: 0, status: 'error', error: openOffersError.message || String(openOffersError) });
    return res.status(503).json({ error: 'Automatic dispatch could not verify existing offers.' });
  }

  const bookingsWithOpenOffers = new Set((openOffers || []).map(o => o.booking_id));
  // Move-In Pass priority (migration 127): those bookings are offered to pros
  // first; the rest go soonest appointment first.
  const toDispatch = paymentReadyCandidates
    .filter(b => !bookingsWithOpenOffers.has(b.id))
    .sort((a, b) => (Number(b.gift_card_priority === true) - Number(a.gift_card_priority === true))
      || String(a.date || '').localeCompare(String(b.date || '')));

  if (!toDispatch.length) {
    await logCron('auto-dispatch', { status: 'ok', records: 0 });
    return res.status(200).json({ ok: true, dispatched: 0, message: 'All eligible bookings already have open offers' });
  }

  const results = [];
  const failed  = [];

  for (const booking of toDispatch) {
    try {
      const result = await dispatchBooking(booking.id);
      results.push({ ref: booking.ref, ...result });
      // A job in an area the owner switched off is not a failure; the engine
      // already flagged it and told the owner.
      if (result.dispatched === 0 && !['DISPATCH_PAYMENT_NOT_VERIFIED', AREA_AUTOMATIC_DISPATCH_OFF].includes(result.code)) failed.push(booking);
    } catch (e) {
      console.error('auto-dispatch error for', booking.ref, e.message);
      failed.push(booking);
    }
  }

  // Alert owner about genuine dispatch failures (no Easers available, not just dedup skips).
  // Nobody within travel distance and a job ZIP that cannot be placed on the map
  // are named by code (serviceAreaCheck); each line states the server's reason.
  const NO_EASER_CODES = ['NO_EASER_IN_RANGE', 'JOB_LOCATION_UNKNOWN'];
  const resultFor = b => results.find(r => r.ref === b.ref);
  const noEaserFailed = failed.filter(b => {
    const r = resultFor(b);
    return NO_EASER_CODES.includes(r?.code) || r?.message?.includes('No');
  });
  if (noEaserFailed.length) {
    const list = noEaserFailed.map(b => `• ${b.ref} — ${b.service} on ${b.date}: ${resultFor(b)?.message || 'reason not reported'}`).join('\n');
    await sendEmail({
      to:   ownerEmail(),
      subject: `${noEaserFailed.length} booking(s) need Easer assignment`,
      html: `<div style="font-family:sans-serif;max-width:560px;margin:0 auto;padding:2rem">
        <h2 style="color:#dc2626">No Easers Available</h2>
        <p>${noEaserFailed.length} booking(s) could not be dispatched. The reason is on each line:</p>
        <pre style="background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:1rem;color:#991b1b">${list}</pre>
        <p>Assign an Easer by hand from the dashboard. A job with nobody within travel distance needs an Easer in that area.</p>
        <p><a href="https://www.assembleatease.com/owner/" style="color:#00BFFF">Open Owner Dashboard</a></p>
      </div>`,
    }).catch(() => {});
  }

  const dispatchedCount = results.filter(r => r.dispatched > 0).length;
  console.log('auto-dispatch:', { processed: toDispatch.length, dispatched: dispatchedCount, failed: failed.length });
  await logCron('auto-dispatch', { records: dispatchedCount, status: failed.length ? 'partial' : 'ok' });

  return res.status(200).json({
    ok: true,
    processed: toDispatch.length,
    dispatched: dispatchedCount,
    failed: failed.length,
    results,
  });
}
