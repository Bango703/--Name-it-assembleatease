import Stripe from 'stripe';
import { clientIp, limitOrRespond, sendRateLimited } from '../_ratelimit.js';
import { openCardSetup } from '../_card-setup.js';
import { guardCustomerFacing } from '../_customer-error-alert.js';
import { needsScheduledAuthorization, validateBookingWindowDate } from './_booking-window.js';
import { recordWaitLead } from './_wait-lead.js';

/**
 * POST /api/booking/setup-intent
 * Saves a card off-session without a charge, for quote requests and for
 * appointments outside the immediate card window. Quotes still need the
 * customer's approval before /api/owner/quote-approve may hold a final amount;
 * future priced bookings are held by the scheduled worker five days out.
 *
 * Owner, 2026-12-20: closing the card screen twice locked a customer out of
 * booking for minutes. The body is checked first; a card setup the caller
 * already holds (setupClientSecret, the clientSecret this route returned to
 * that page or app) is handed back and costs nothing (api/_card-setup.js);
 * only a new one is counted, against limits sized for card testing. An open
 * setup is never found by email alone.
 *
 * Body: { name, email, purpose?, date?, setupClientSecret? }
 * Returns: { clientSecret, customerId, reused }
 */
export default async function handler(req, res, deps = {}) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  guardCustomerFacing(req, res, 'booking card setup');

  const { name, email, purpose, date, setupClientSecret } = req.body || {};
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizedEmail)) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }
  if (String(name || '').length > 120) {
    return res.status(400).json({ error: 'Use a name of 120 characters or fewer.' });
  }

  const normalizedPurpose = purpose === 'future_booking' ? 'future_booking' : 'quote_booking';
  if (normalizedPurpose === 'future_booking') {
    const dateCheck = validateBookingWindowDate(date);
    if (!dateCheck.ok || !needsScheduledAuthorization(date)) {
      // Our timing, not the customer's: the page or app re-reads how this
      // date is paid and carries on (code), and never needs these words.
      return res.status(409).json({
        error: 'Tap Book now again to finish booking.',
        code: 'FUTURE_BOOKING_SETUP_NOT_ALLOWED',
      });
    }
  }

  const ip = clientIp(req);
  const lead = () => recordWaitLead(req.body || {}, { stage: 'card_setup' });
  if (!(await limitOrRespond(req, res, [{ type: 'card_setup_lookup', key: ip }], {
    route: '/api/booking/setup-intent', note: 'Nothing was charged.', onRefused: lead,
  }))) return;

  const secret = deps.stripe ? 'injected' : process.env.STRIPE_SECRET_KEY;
  if (!secret) {
    return res.status(503).json({ error: 'Card payments are not available right now. Try again in a minute.' });
  }

  try {
    const stripe = deps.stripe || new Stripe(process.env.STRIPE_SECRET_KEY);
    const opened = await openCardSetup({
      stripe,
      ip,
      email: normalizedEmail,
      name,
      source: normalizedPurpose,
      appointmentDate: normalizedPurpose === 'future_booking' ? String(date) : null,
      heldClientSecret: typeof setupClientSecret === 'string' ? setupClientSecret.slice(0, 200) : '',
    });
    if (!opened.ok) {
      return sendRateLimited(req, res, {
        ...opened.limit, route: '/api/booking/setup-intent', note: 'Nothing was charged.', onRefused: lead,
      });
    }
    return res.status(200).json({
      clientSecret: opened.setupIntent.client_secret,
      customerId: opened.customer.id,
      reused: opened.reused,
    });
  } catch (err) {
    console.error('setup-intent error:', err?.type || '', err?.message || err);
    return res.status(500).json({ error: 'The card screen could not open. Try again.' });
  }
}
