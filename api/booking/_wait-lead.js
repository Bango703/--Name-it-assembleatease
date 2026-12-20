import { randomBytes } from 'crypto';
import { getSupabase } from '../_supabase.js';

/**
 * A customer asked to wait while booking is a lead (owner, 2026-12-20: "this
 * error can cause missed bookings"). The first refusal per person per window
 * (api/_ratelimit.js sendRateLimited) saves who it was to market_requests, the
 * table behind Unbooked Requests, as source booking_wait. A booking made later
 * with that email marks it converted (markRequestLeadsConverted in
 * quote-lead.js), so what stays open is someone who never came back.
 *
 * One open lead per email per day. Needs a name and a valid email; anything
 * less is not a lead and is skipped. Never throws.
 *
 * market_requests holds customer_phone, city and zip_code NOT NULL and
 * requested_date as a DATE (api/migrations/017_market_requests.sql), so a
 * missing value is '' and a date is kept only when it is a real YYYY-MM-DD.
 */
export const WAIT_LEAD_SOURCE = 'booking_wait';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export function waitLeadRow(body = {}, { stage = 'booking', now = Date.now() } = {}) {
  const name = clean(body.name || body.customerName, 120);
  const email = clean(body.email || body.customerEmail, 180).toLowerCase();
  if (!name || !EMAIL_RE.test(email)) return null;
  const services = (Array.isArray(body.services) ? body.services : [])
    .map(s => clean(typeof s === 'string' ? s : (s?.name || s?.service || ''), 120)).filter(Boolean).slice(0, 10);
  const zip = clean(body.zip, 5);
  const date = clean(body.date, 10);
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(`${date}T00:00:00Z`))
    && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
  return {
    status: 'new',
    market_type: 'active',
    source: WAIT_LEAD_SOURCE,
    customer_name: name,
    customer_email: email,
    customer_phone: clean(body.phone, 40),
    city: clean(body.city, 80),
    state: 'TX',
    zip_code: /^\d{5}$/.test(zip) ? zip : '',
    address: clean(typeof body.address === 'string' ? body.address : '', 260) || null,
    requested_service: services.join(', ') || 'Online booking',
    services,
    requested_date: validDate ? date : null,
    desired_time: clean(body.time, 60) || null,
    details: `Asked to wait at ${stage}. ${clean(body.details, 1800)}`.trim(),
    estimated_revenue: 0,
    request_ref: 'BW-' + now.toString(36).toUpperCase() + randomBytes(2).toString('hex').toUpperCase(),
  };
}

export async function recordWaitLead(body, { stage = 'booking', sb = null, now = Date.now() } = {}) {
  const row = waitLeadRow(body, { stage, now });
  if (!row) return false;
  try {
    const db = sb || getSupabase();
    const since = new Date(now - 24 * 3600 * 1000).toISOString();
    const { data: open } = await db.from('market_requests').select('id')
      .eq('source', WAIT_LEAD_SOURCE).eq('status', 'new').eq('customer_email', row.customer_email)
      .gte('created_at', since).limit(1);
    if (open?.length) {
      const { request_ref, ...update } = row;
      await db.from('market_requests').update(update).eq('id', open[0].id);
    } else {
      await db.from('market_requests').insert(row);
    }
    return true;
  } catch (error) {
    console.error('Wait lead not saved:', error?.message || error);
    return false;
  }
}

/** The person booked: their wait lead is converted. Never throws. */
export async function markWaitLeadConverted(sb, email) {
  try {
    await sb.from('market_requests').update({ status: 'converted' })
      .eq('source', WAIT_LEAD_SOURCE).eq('status', 'new').eq('customer_email', String(email || '').trim().toLowerCase());
  } catch (error) {
    console.error('Wait lead conversion not recorded:', error?.message || error);
  }
}
