import { createHash, timingSafeEqual } from 'crypto';
import { checkLimit, checkLimits, refundLimits } from './_ratelimit.js';
import { findStripeCustomer, normalizedEmail } from './_stripe-customer.js';

/**
 * The one way a customer card setup (a Stripe SetupIntent that saves a card
 * without a charge) is opened, for booking (api/booking/setup-intent.js) and
 * for Account > Add card (api/customer/payment-methods.js).
 *
 * Owner, 2026-12-20: closing the app's card screen twice made two SetupIntents,
 * both left open, and the third Book now tap was refused for minutes. A setup
 * is now handed back, free of any limit, to the caller who already holds it:
 *
 *   - Booking (no sign-in): only when the request carries the setup's client
 *     secret, which only the page or app that opened it has. Never by email
 *     alone. A stranger who types someone's email must never receive that
 *     person's open setup, and must never re-date it (a review on 2026-12-20
 *     showed a hand-back by email let a stranger collect a secret, wait for
 *     its owner to confirm a card on it, and book against that card).
 *   - Account > Add card: the caller is signed in as that email, so the newest
 *     open account setup for it is handed back.
 *
 * Only a newly created setup is counted, per address, per Stripe customer, and
 * (when the Stripe customer is new too) per address per hour and per day: the
 * card-testing limits Stripe recommends, sized so a real customer never meets them.
 */

const SECRET_SHAPE = /^(seti_[A-Za-z0-9]+)_secret_[A-Za-z0-9]+$/;
// Two taps sent at the same moment share one setup through Stripe's
// idempotency key; a key never outlives this bucket, so a later request can
// never be answered with an old setup's reply.
const IDEMPOTENCY_BUCKET_MS = 10 * 60 * 1000;

function sameSecret(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
}

/** True when `si` is still open, for this email and purpose, and `clientSecret` is its own. Pure. */
export function heldSetupIntentMatches(si, clientSecret, { email, source }) {
  return !!si
    && sameSecret(si.client_secret, clientSecret)
    && si.status === 'requires_payment_method'
    && si.usage === 'off_session'
    && si.metadata?.source === source
    && normalizedEmail(si.metadata?.email) === normalizedEmail(email);
}

/** The newest open setup for this email and purpose, or null. Pure. Signed-in callers only. */
export function newestOpenSetupIntent(setupIntents, { email, source }) {
  const e = normalizedEmail(email);
  return (setupIntents || [])
    .filter(si => si && si.status === 'requires_payment_method'
      && si.usage === 'off_session'
      && si.metadata?.source === source
      && normalizedEmail(si.metadata?.email) === e)
    .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0))[0] || null;
}

/** The setup this caller proves it holds, or null. */
async function heldSetupIntent(stripe, clientSecret, { email, source }) {
  const secret = String(clientSecret || '').trim();
  const match = SECRET_SHAPE.exec(secret);
  if (!match) return null;
  try {
    const si = await stripe.setupIntents.retrieve(match[1]);
    return heldSetupIntentMatches(si, secret, { email, source }) ? si : null;
  } catch (error) {
    // Gone, or from another account: a new setup is opened instead.
    if (error?.statusCode === 404 || error?.code === 'resource_missing') return null;
    throw error;
  }
}

/**
 * Hand back a card setup the caller holds, or create one.
 *   heldClientSecret: the client secret of a setup this page or app opened
 *                     earlier and has not finished (booking).
 *   signedIn:         the email is proven by a sign-in (Account > Add card).
 * Returns { ok: true, setupIntent, customer, reused } or
 * { ok: false, limit: { retryAfterSeconds, type, key } } when a creation limit refused.
 */
export async function openCardSetup({
  stripe, ip, email, name = '', source, appointmentDate = null, customerSource = source,
  heldClientSecret = '', signedIn = false, now = () => Date.now(),
}) {
  const e = normalizedEmail(email);

  if (heldClientSecret) {
    const held = await heldSetupIntent(stripe, heldClientSecret, { email: e, source });
    if (held) {
      const customer = { id: typeof held.customer === 'string' ? held.customer : held.customer?.id };
      // A date picked again after going back: the setup follows it, and
      // api/booking.js checks the date against this metadata.
      if (appointmentDate && held.metadata?.appointmentDate !== String(appointmentDate)) {
        const updated = await stripe.setupIntents.update(held.id, { metadata: { appointmentDate: String(appointmentDate) } });
        return { ok: true, setupIntent: updated || held, customer, reused: true };
      }
      return { ok: true, setupIntent: held, customer, reused: true };
    }
  }

  let customer = await findStripeCustomer(stripe, e);
  let seenSetups = 'none';
  if (customer) {
    const listed = await stripe.setupIntents.list({ customer: customer.id, limit: 20 });
    const recent = listed?.data || [];
    if (signedIn) {
      const open = newestOpenSetupIntent(recent, { email: e, source });
      if (open) return { ok: true, setupIntent: open, customer, reused: true };
    }
    // Every setup of this kind the customer already has, order-free: two
    // created in the same second still change the key.
    const ids = recent.filter(si => si?.metadata?.source === source).map(si => si.id).sort();
    if (ids.length) seenSetups = createHash('sha256').update(ids.join(',')).digest('hex').slice(0, 24);
  }

  const spent = [];
  const first = await checkLimits([
    customer ? null : { type: 'card_setup_new_customer', key: ip },
    customer ? null : { type: 'card_setup_new_customer_day', key: ip },
    { type: 'card_setup_create', key: ip },
    customer ? { type: 'card_setup_customer', key: customer.id } : null,
  ]);
  if (!first.ok) return { ok: false, limit: first };
  spent.push(...(first.passed || []));

  if (!customer) {
    customer = await stripe.customers.create({ email: e, name: name || e, metadata: { source: customerSource } });
    const perCustomer = await checkLimit('card_setup_customer', customer.id);
    if (!perCustomer.ok) {
      await refundLimits(spent);
      return { ok: false, limit: perCustomer };
    }
    spent.push({ type: 'card_setup_customer', key: customer.id });
  }

  // Two taps at once see the same setups inside the same ten minutes and send
  // the same key, so Stripe returns one setup for both. A key cannot come back
  // once another setup exists or the bucket has passed, so a later request is
  // never answered with an old setup's reply.
  const bucket = Math.floor(now() / IDEMPOTENCY_BUCKET_MS);
  try {
    const setupIntent = await stripe.setupIntents.create({
      customer: customer.id,
      payment_method_types: ['card'],
      usage: 'off_session',
      metadata: {
        email: e,
        source,
        ...(appointmentDate ? { appointmentDate: String(appointmentDate) } : {}),
      },
    }, { idempotencyKey: `card-setup:${customer.id}:${source}:${appointmentDate || 'none'}:${seenSetups}:${bucket}` });
    return { ok: true, setupIntent, customer, reused: false };
  } catch (error) {
    await refundLimits(spent);
    throw error;
  }
}
