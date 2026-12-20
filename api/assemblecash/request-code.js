import { getSupabase } from '../_supabase.js';
import { sendEmail, ownerEmail, esc, EMAIL_SIGN_OFF_SLOT } from '../_email.js';
import { limitCodeSend } from '../_ratelimit.js';
import { isValidPromoEmail } from '../_promotions.js';
import { normalizeEmail, generateAndStoreCode, hasOpenCode, hashCode, ASSEMBLECASH } from '../_assemblecash.js';

/**
 * POST /api/assemblecash/request-code  { email }
 * Emails a one-time 6-digit code so the customer can prove they own the inbox
 * before any AssembleCash balance is shown or spent. Always returns a generic
 * success so an email's balance status can never be enumerated from this route.
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const email = normalizeEmail((req.body || {}).email);
  if (!isValidPromoEmail(email)) return res.status(400).json({ error: 'Enter a valid email address.' });

  // An inbox past its hourly allowance whose last code still works: the
  // answer stays "sent" and nothing more is emailed (api/_ratelimit.js).
  const sb = getSupabase();
  const sendable = await limitCodeSend(req, res, {
    scope: 'ac-code', email, route: '/api/assemblecash/request-code',
    hasOpenCode: () => hasOpenCode(sb, email, 'assemblecash'),
  });
  if (!sendable) return;
  if (sendable === 'quiet') return res.status(200).json({ ok: true });

  let code = null;
  try {
    code = await generateAndStoreCode(sb, email, 'assemblecash');
  } catch (e) {
    // Stored for any email, so a failure reveals nothing about bookings. The
    // page must not say a code was sent when none was (owner, 2026-12-20).
    console.error('AssembleCash request-code error:', e && (e.message || e));
    return res.status(503).json({ error: 'We could not send a code. Try again in a minute, or call (979) 232-5139.' });
  }

  let sent = null;
  try {
    sent = await sendEmail({
      to: email,
      subject: `Your AssembleCash code: ${code}`,
      meta: { notificationType: 'assemblecash_access_code', recipientType: 'customer',
        verificationCodeHash: hashCode(code), expiresAt: new Date(Date.now() + 5 * 60000).toISOString() },
      replyTo: ownerEmail(),
      html: `<!DOCTYPE html><html><head><meta charset="utf-8"/></head>
<body style="margin:0;background:#f4f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0d2430">
<div style="max-width:480px;margin:0 auto;padding:28px 18px">
  <div style="background:#fff;border:1px solid #e5edf0;border-radius:14px;padding:28px 26px;text-align:center">
    <p style="margin:0 0 6px;font-size:13px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#0099cc">AssembleCash</p>
    <p style="margin:0 0 18px;font-size:15px;color:#5b6b73">Use this code to view or apply your AssembleCash balance:</p>
    <div style="font-size:34px;font-weight:800;letter-spacing:7px;color:#0d2430;background:#f6fafb;border:1px solid #e5edf0;border-radius:10px;padding:14px 0">${esc(code)}</div>
    <p style="margin:18px 0 0;font-size:13px;color:#73828a">This code expires in ${ASSEMBLECASH.CODE_TTL_MIN} minutes. If you didn't request it, you can ignore this email.</p>
    ${EMAIL_SIGN_OFF_SLOT}
  </div>
  <p style="text-align:center;margin:14px 0 0;font-size:12px;color:#9aa7ad">AssembleCash is future-booking credit. It has no cash value and cannot be withdrawn.</p>
</div></body></html>`,
    });
  } catch (e) {
    console.error('AssembleCash code email error:', e && (e.message || e));
  }
  // A send queued for a retry still arrives; only a send that went nowhere is refused.
  if (!sent || (sent.ok === false && !sent.deferred && !sent.retryScheduled)) return res.status(503).json({ error: 'We could not send a code. Try again in a minute, or call (979) 232-5139.' });

  return res.status(200).json({ ok: true });
}
