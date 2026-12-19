import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail, esc } from '../_email.js';
import { easerPayoutDueCents } from '../_source-of-truth.js';
import { describeBookingStage, BOOKING_STAGE_FIELDS } from '../booking/_booking-stage.js';
import Stripe from 'stripe';
import { isStripeConnectEnabled } from '../_stripe-connect.js';
import { computeShortfallCents, loadEaserPayInStripe, money, readPlatformBalance } from '../_easer-pay-in-stripe.js';

const LOGO = 'https://www.assembleatease.com/images/logo.jpg';

/**
 * GET /api/cron/daily-summary
 * Runs daily at 8 AM CT. Sends Travis a summary of yesterday's activity.
 * Schedule: 0 13 * * *  (8 AM CT = 13:00 UTC)
 */
export default async function handler(req, res) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || req.headers.authorization !== 'Bearer ' + cronSecret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const sb = getSupabase();

  // Yesterday's date range (UTC)
  const now = new Date();
  const todayStart = new Date(now);
  todayStart.setUTCHours(0, 0, 0, 0);
  const yesterdayStart = new Date(todayStart);
  yesterdayStart.setUTCDate(yesterdayStart.getUTCDate() - 1);

  const yStart = yesterdayStart.toISOString();
  const yEnd = todayStart.toISOString();

  const yesterdayLabel = yesterdayStart.toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', timeZone: 'America/Chicago',
  });

  try {
    // Parallel queries for yesterday's data
    const [
      { data: newBookings },
      { data: completedBookings },
      { data: cancelledBookings },
      { data: pendingAll },
      { data: newApps },
      { data: activeAssemblers },
    ] = await Promise.all([
      sb.from('bookings').select('id, ref, service, customer_name, payment_status, amount_charged').eq('is_test_booking', false)
        .gte('created_at', yStart).lt('created_at', yEnd),
      sb.from('bookings').select('id, ref, service, amount_charged, payment_status').eq('is_test_booking', false)
        .eq('status', 'completed').gte('completed_at', yStart).lt('completed_at', yEnd),
      sb.from('bookings').select('id, ref').eq('is_test_booking', false)
        .eq('status', 'cancelled').gte('cancelled_at', yStart).lt('cancelled_at', yEnd),
      sb.from('bookings').select(['id', ...BOOKING_STAGE_FIELDS].join(', ')).eq('is_test_booking', false).eq('status', 'pending'),
      sb.from('profiles').select('id, full_name, email')
        .eq('role', 'assembler').eq('application_status', 'applied')
        .gte('created_at', yStart).lt('created_at', yEnd),
      sb.from('profiles').select('id')
        .eq('role', 'assembler').in('tier', ['starter', 'professional', 'elite']),
    ]);

    // What the owner OWES. Money is captured on completion but a manual payout
    // only leaves when someone records it, and nothing anywhere was reminding
    // the owner that an Easer is still waiting. An unpaid pro is the fastest way
    // to lose supply, and supply is the platform's only real constraint.
    const { data: owedRows } = await sb
      .from('bookings')
      .select('ref, status, assembler_name, assembler_due, easer_bonus_cents, easer_reimbursement_cents, completed_at, payout_paused_at, payout_mode_snapshot').eq('is_test_booking', false)
      .eq('status', 'completed')
      .eq('payout_status', 'pending')
      .not('assembler_id', 'is', null);
    const owed = (owedRows || []).map(r => ({
      ref: r.ref,
      who: r.assembler_name || 'Easer',
      cents: easerPayoutDueCents(r),
      // Owed, but held by the owner's own pause (api/_payout-pause.js).
      paused: Boolean(r.payout_paused_at),
      connect: r.payout_mode_snapshot === 'stripe_connect',
      daysWaiting: r.completed_at
        ? Math.floor((Date.now() - new Date(r.completed_at).getTime()) / 86400000)
        : null,
    })).filter(r => r.cents > 0).sort((a, b) => (b.daysWaiting || 0) - (a.daysWaiting || 0));
    const owedTotalCents = owed.reduce((sum, r) => sum + r.cents, 0);
    const easerPayInStripe = await easerPayInStripeLine(sb);

    // Revenue: sum captured amounts from yesterday's completed bookings
    const revenueYesterday = (completedBookings || []).reduce((sum, b) => {
      return b.payment_status === 'captured' ? sum + (b.amount_charged || 0) : sum;
    }, 0);

    const revDisplay = revenueYesterday > 0 ? `$${(revenueYesterday / 100).toFixed(2)}` : '$0.00';

    const html = buildDailySummaryEmail({
      date: yesterdayLabel,
      newBookings: newBookings || [],
      completedCount: (completedBookings || []).length,
      cancelledCount: (cancelledBookings || []).length,
      notConfirmed: notConfirmedByStage(pendingAll || []),
      newApps: newApps || [],
      activeAssemblerCount: (activeAssemblers || []).length,
      revenue: revDisplay,
      owed,
      owedTotalCents,
      easerPayInStripe,
    });

    await sendEmail({
      to: ownerEmail(),
      subject: `Daily Summary — ${yesterdayLabel}`,
      html,
      meta: { notificationType: 'daily_summary', recipientType: 'owner' },
    });

    return res.status(200).json({ sent: true, date: yesterdayLabel });
  } catch (err) {
    console.error('Daily summary cron error:', err);
    return res.status(500).json({ error: 'Summary failed' });
  }
}

/**
 * Bookings not confirmed yet, by where they stand (booking/_booking-stage.js):
 * an unpaid checkout is the customer's move, an open quote is a quote, and the
 * rest are new. One number used to cover all three (owner, 2026-12-03).
 */
export function notConfirmedByStage(rows = []) {
  const groups = new Map();
  for (const row of rows) {
    const stage = describeBookingStage(row);
    const group = groups.get(stage.key) || { key: stage.key, label: stage.label, count: 0 };
    group.count += 1;
    groups.set(stage.key, group);
  }
  return { total: rows.length, stages: [...groups.values()].sort((a, b) => b.count - a.count) };
}

/**
 * Stripe Connect payouts leave by themselves; what the owner needs to know is
 * whether Stripe has the money for them. The numbers come from
 * api/_easer-pay-in-stripe.js. Null when Connect is off or nothing waits.
 */
export async function easerPayInStripeLine(sb, { stripe = null, now } = {}) {
  if (!isStripeConnectEnabled() || (!stripe && !process.env.STRIPE_SECRET_KEY)) return null;
  try {
    const client = stripe || new Stripe(process.env.STRIPE_SECRET_KEY);
    const owed = await loadEaserPayInStripe(sb, client, { now });
    if (!owed.ok) return `Easer pay waiting in Stripe could not be read: ${owed.error}.`;
    if (!owed.rows.length) return null;
    const n = owed.rows.length;
    // The refs make the count openable: it is not the owed list above it,
    // which counts completed jobs only.
    const refs = owed.rows.slice(0, 10).map(r => r.ref).join(', ') + (n > 10 ? ` and ${n - 10} more` : '');
    let balance = null;
    try { balance = await readPlatformBalance(client); } catch { balance = null; }
    const shortfall = computeShortfallCents(owed.rows, balance ? balance.availableCents : null, { now });
    const shortText = shortfall == null
      ? '; the Stripe balance could not be read'
      : (shortfall > 0 ? `; Stripe is short ${money(shortfall)}` : '');
    return `${n} Easer payout${n === 1 ? ' waits' : 's wait'} in Stripe (${money(owed.owedCents)}): ${refs}${shortText}.`;
  } catch (err) {
    return `Easer pay waiting in Stripe could not be read: ${err?.message || err}.`;
  }
}

function buildDailySummaryEmail({ date, newBookings, completedCount, cancelledCount, notConfirmed = { total: 0, stages: [] }, newApps, activeAssemblerCount, revenue, owed = [], owedTotalCents = 0, easerPayInStripe = null }) {
  const bookingRows = newBookings.length
    ? newBookings.map(b => `
      <tr>
        <td style="padding:8px 10px;border-bottom:1px solid #f0f0f0;font-size:13px;font-weight:600">${b.ref}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #f0f0f0;font-size:13px">${b.service}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #f0f0f0;font-size:13px">${b.customer_name}</td>
      </tr>`).join('')
    : `<tr><td colspan="3" style="padding:12px 10px;font-size:13px;color:#71717a;text-align:center">No new bookings yesterday</td></tr>`;

  const appRows = newApps.length
    ? newApps.map(a => `<li style="padding:3px 0;font-size:13px">${a.full_name} — ${a.email}</li>`).join('')
    : '';

  return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1a1a1a">
<div style="max-width:640px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px 8px 0 0;border-bottom:3px solid #00BFFF"><tr>
    <td style="padding:20px 24px"><table cellpadding="0" cellspacing="0"><tr>
      <td><img src="${LOGO}" alt="AssembleAtEase" width="36" height="36" style="border-radius:50%;display:block"/></td>
      <td style="padding-left:12px;font-size:16px;font-weight:700;color:#1a1a1a">AssembleAtEase</td>
    </tr></table></td>
    <td style="padding:20px 24px;text-align:right;font-size:12px;color:#71717a">Daily Summary</td>
  </tr></table>

  <table width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;border-left:1px solid #e4e4e7;border-right:1px solid #e4e4e7"><tr><td style="padding:28px 24px">
    <p style="margin:0 0 4px;font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:0.5px;color:#71717a">Daily Briefing</p>
    <p style="margin:0 0 24px;font-size:22px;font-weight:700;color:#1a1a1a">${date}</p>

    <!-- KPIs -->
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px">
      <tr>
        <td style="width:25%;padding:0 6px 0 0">
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px"><tr><td style="padding:14px 16px;text-align:center">
            <p style="margin:0 0 4px;font-size:11px;color:#71717a;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">New Bookings</p>
            <p style="margin:0;font-size:24px;font-weight:700;color:#00BFFF">${newBookings.length}</p>
          </td></tr></table>
        </td>
        <td style="width:25%;padding:0 6px">
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px"><tr><td style="padding:14px 16px;text-align:center">
            <p style="margin:0 0 4px;font-size:11px;color:#71717a;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Completed</p>
            <p style="margin:0;font-size:24px;font-weight:700;color:#065f46">${completedCount}</p>
          </td></tr></table>
        </td>
        <td style="width:25%;padding:0 6px">
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px"><tr><td style="padding:14px 16px;text-align:center">
            <p style="margin:0 0 4px;font-size:11px;color:#71717a;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Revenue</p>
            <p style="margin:0;font-size:24px;font-weight:700;color:#065f46">${revenue}</p>
          </td></tr></table>
        </td>
        <td style="width:25%;padding:0 0 0 6px">
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px"><tr><td style="padding:14px 16px;text-align:center">
            <p style="margin:0 0 4px;font-size:11px;color:#71717a;font-weight:600;text-transform:uppercase;letter-spacing:0.5px">Cancelled</p>
            <p style="margin:0;font-size:24px;font-weight:700;color:${cancelledCount > 0 ? '#dc2626' : '#1a1a1a'}">${cancelledCount}</p>
          </td></tr></table>
        </td>
      </tr>
    </table>

    ${owed.length > 0 ? `
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff7ed;border:1px solid #fdba74;border-radius:6px;margin-bottom:14px"><tr><td style="padding:14px 16px">
      <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#9a3412">You owe ${owed.length} Easer payout${owed.length === 1 ? '' : 's'} &mdash; $${(owedTotalCents / 100).toFixed(2)}</p>
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px;color:#7c2d12">
        ${owed.slice(0, 8).map(r => `<tr>
          <td style="padding:3px 0">${esc(r.who)} &bull; ${esc(r.ref)}${r.paused ? ' &bull; <strong>Paused by you</strong>' : ''}</td>
          <td style="padding:3px 0;text-align:right;font-weight:600">$${(r.cents / 100).toFixed(2)}${r.daysWaiting != null ? ` <span style="font-weight:400">(${r.daysWaiting}d)</span>` : ''}</td>
        </tr>`).join('')}
      </table>
      ${owed.some(r => !r.connect) ? '<p style="margin:8px 0 0;font-size:12px;color:#9a3412">Money is captured on completion, but a manual payout only leaves when you record it.</p>' : ''}
    </td></tr></table>` : ''}

    ${easerPayInStripe ? `
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff7ed;border:1px solid #fdba74;border-radius:6px;margin-bottom:14px"><tr><td style="padding:10px 16px">
      <p style="margin:0;font-size:12px;color:#9a3412">${esc(easerPayInStripe)}</p>
    </td></tr></table>` : ''}

    <!-- Status row -->
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin-bottom:24px"><tr><td style="padding:14px 18px">
      <table width="100%" cellpadding="0" cellspacing="0" style="font-size:13px">
        <tr>
          <td style="padding:4px 0;color:#71717a;width:50%">Not confirmed yet</td>
          <td style="padding:4px 0;font-weight:600">${notConfirmed.total}</td>
        </tr>
        ${notConfirmed.stages.map(stage => `<tr>
          <td style="padding:2px 0 2px 12px;color:#71717a">${esc(stage.label)}</td>
          <td style="padding:2px 0">${stage.count}</td>
        </tr>`).join('')}
        <tr>
          <td style="padding:4px 0;color:#71717a">Active Easers</td>
          <td style="padding:4px 0;font-weight:600">${activeAssemblerCount}</td>
        </tr>
        ${newApps.length > 0 ? `<tr><td style="padding:4px 0;color:#71717a">New Applications</td><td style="padding:4px 0;font-weight:600;color:#00BFFF">${newApps.length} new</td></tr>` : ''}
      </table>
    </td></tr></table>

    <!-- New bookings table -->
    <p style="margin:0 0 10px;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:#71717a">Yesterday's New Bookings</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e4e4e7;border-radius:6px;overflow:hidden;margin-bottom:24px">
      <tr style="background:#fafafa">
        <th style="padding:8px 10px;font-size:11px;font-weight:600;text-align:left;color:#71717a;border-bottom:1px solid #e4e4e7">Ref</th>
        <th style="padding:8px 10px;font-size:11px;font-weight:600;text-align:left;color:#71717a;border-bottom:1px solid #e4e4e7">Service</th>
        <th style="padding:8px 10px;font-size:11px;font-weight:600;text-align:left;color:#71717a;border-bottom:1px solid #e4e4e7">Customer</th>
      </tr>
      ${bookingRows}
    </table>

    ${newApps.length > 0 ? `
    <!-- New assembler applications -->
    <p style="margin:0 0 10px;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:#71717a">New Easer Applications</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:6px;margin-bottom:24px"><tr><td style="padding:14px 18px">
      <ul style="margin:0;padding-left:16px">${appRows}</ul>
    </td></tr></table>` : ''}

  </td></tr></table>

  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-top:none;border-radius:0 0 8px 8px"><tr><td style="padding:14px 24px;text-align:center;font-size:11px;color:#a1a1aa">
    AssembleAtEase &bull; Texas Operations &bull; Daily automated summary
  </td></tr></table>
</div></body></html>`;
}
