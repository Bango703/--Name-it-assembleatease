import { getSupabase } from '../_supabase.js';
import { logCron } from './_cron-logger.js';
import { isUnfinishedCheckout } from '../booking/_pending-payment-recovery.js';
import { sendPaymentContinuation } from '../owner/send-payment-continuation.js';

/**
 * GET /api/cron/checkout-followup — every 10 minutes.
 *
 * A checkout the customer left before paying gets one email with a secure link
 * to finish. Live, 2026-12-03: a Grand Prairie booking for the next day went to
 * Klarna and stopped there. Every booking email waits for the payment to go
 * through, so nobody heard anything; the owner found it and wrote by hand half
 * an hour later.
 *
 * - After FOLLOW_UP_AFTER_MINUTES: time to finish Klarna or a bank check without
 *   an email arriving mid-checkout.
 * - Once per booking: never if a payment link (from here or the owner's button)
 *   was already sent.
 * - The email and link are the owner's button's own (sendPaymentContinuation):
 *   the same locks, token rotation and rollback.
 * - Thumbtack bookings are left alone: those conversations stay in Thumbtack.
 * - Older than FOLLOW_UP_WITHIN_HOURS, or an appointment already passed: the
 *   owner's stranded-booking alert covers it; a late email helps nobody.
 */
export const FOLLOW_UP_AFTER_MINUTES = 15;
export const FOLLOW_UP_WITHIN_HOURS = 48;
export const CONTINUATION_TYPE = 'payment_continuation';

function chicagoToday(now) {
  return new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}

/** Should this booking get the automatic follow-up now? */
export function needsCheckoutFollowUp(booking, { now = Date.now(), alreadySent = false } = {}) {
  if (!booking || booking.is_test_booking === true || alreadySent) return false;
  if (!isUnfinishedCheckout(booking.status, booking.payment_status)) return false;
  if (!booking.stripe_payment_intent_id || !booking.customer_email) return false;
  if (booking.external_platform) return false;
  const created = Date.parse(booking.created_at || '');
  if (!Number.isFinite(created)) return false;
  const age = now - created;
  if (age < FOLLOW_UP_AFTER_MINUTES * 60 * 1000 || age > FOLLOW_UP_WITHIN_HOURS * 3600 * 1000) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(booking.date || '')) && booking.date < chicagoToday(now)) return false;
  return true;
}

export function createCheckoutFollowUp({
  getSb = getSupabase,
  send = sendPaymentContinuation,
  log = logCron,
  now = () => Date.now(),
} = {}) {
  return async function handler(req, res) {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret || req.headers.authorization !== 'Bearer ' + cronSecret) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const startedAt = now();
    const results = [];
    try {
      const sb = getSb();
      const newest = new Date(startedAt - FOLLOW_UP_AFTER_MINUTES * 60 * 1000).toISOString();
      const oldest = new Date(startedAt - FOLLOW_UP_WITHIN_HOURS * 3600 * 1000).toISOString();
      const { data: bookings, error } = await sb.from('bookings')
        .select('id, ref, status, payment_status, stripe_payment_intent_id, customer_email, external_platform, is_test_booking, date, created_at')
        .eq('status', 'pending')
        .in('payment_status', ['pending', 'failed'])
        .lte('created_at', newest)
        .gte('created_at', oldest)
        .order('created_at', { ascending: true })
        .limit(25);
      if (error) throw error;

      const ids = (bookings || []).map(b => b.id);
      let sent = new Set();
      if (ids.length) {
        const { data: prior, error: priorError } = await sb.from('notification_log')
          .select('booking_id')
          .eq('notification_type', CONTINUATION_TYPE)
          .in('booking_id', ids);
        // Unknown history means no email: a duplicate payment request is worse than a late one.
        if (priorError) throw priorError;
        sent = new Set((prior || []).map(r => r.booking_id));
      }

      for (const booking of bookings || []) {
        if (!needsCheckoutFollowUp(booking, { now: startedAt, alreadySent: sent.has(booking.id) })) continue;
        const result = await send({ sb, bookingId: booking.id, actor: 'system' })
          .catch(err => ({ status: 500, body: { error: err?.message || String(err) } }));
        results.push({
          ref: booking.ref,
          status: result.status,
          emailDelivered: result.body?.emailDelivered === true,
          emailQueued: result.body?.emailQueued === true,
          code: result.body?.code || null,
        });
      }

      const delivered = results.filter(r => r.emailDelivered).length;
      // A queued email resends itself from notification-retries; only a real failure is one.
      const failed = results.filter(r => !r.emailDelivered && !r.emailQueued);
      await log('checkout-followup', {
        status: failed.length ? 'partial' : 'ok',
        records: delivered,
        errorText: failed.length ? failed.map(r => `${r.ref}: ${r.code || r.status}`).join('; ') : null,
        duration: now() - startedAt,
      }).catch(() => {});
      return res.status(200).json({ ok: true, due: results.length, sent: delivered, results });
    } catch (err) {
      await log('checkout-followup', { status: 'error', error: err, errorText: err?.message || String(err), duration: now() - startedAt }).catch(() => {});
      return res.status(500).json({ error: 'Checkout follow-up failed', results });
    }
  };
}

export default createCheckoutFollowUp();
