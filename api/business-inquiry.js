import { upsertContact, addNote } from './_hubspot.js';
import { rateLimit } from './_ratelimit.js';
import { formatUsPhone, normalizeUsPhone } from './_phone.js';
import { sendEmail, ownerEmail, esc as escapeHtml } from './_email.js';
import { createHash } from 'node:crypto';
import { cleanAcquisitionAttribution } from './_attribution.js';
import { getSupabase } from './_supabase.js';
import { checkContactBlock, recordBlockedAttempt } from './_contact-blocks.js';

const esc = value => escapeHtml(String(value || ''));

/**
 * POST /api/business-inquiry
 * Dedicated B2B lead intake — property managers, apartments, realtors, offices,
 * furniture stores. These are recurring, high-LTV opportunities, so they get a
 * distinct, urgent owner alert (scope broken out) and a partnership-grade
 * auto-response — not the generic contact-form treatment.
 *
 * Body: { name, company, email, location, timeline, type, frequency, details, phone? }
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const ip = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  try {
    if (!await rateLimit(ip, 'default')) return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
  } catch (rlErr) { /* fail open if Redis down */ }

  const { name, company, email, phone, location, timeline, type, frequency, details, attribution } = req.body || {};
  const acquisition = cleanAcquisitionAttribution(attribution);
  const rawPhone = typeof phone === 'string' ? phone.trim() : '';
  const cleanPhone = rawPhone ? normalizeUsPhone(rawPhone) : null;
  if (!name || !company || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || !type || !details) {
    return res.status(400).json({ error: 'Missing required fields' });
  }
  if (rawPhone && !cleanPhone) {
    return res.status(400).json({ error: 'Enter a valid 10-digit U.S. phone number', code: 'INVALID_PHONE' });
  }
  const displayPhone = formatUsPhone(cleanPhone);

  const TO = ownerEmail();

  // A sender on the owner's block list (api/_contact-blocks.js) alerts nobody,
  // is not logged as a lead, gets no reply and reaches no CRM. The answer looks
  // like a success but carries no reference, so the page records no lead.
  const block = await checkContactBlock(getSupabase, email, { ownerAddress: TO });
  if (block.blocked) {
    await recordBlockedAttempt(getSupabase, { match: block.match, channel: 'inbound', path: '/api/business-inquiry' });
    return res.status(200).json({ success: true });
  }
  // Retries of the same form during a day reuse one reference and channel key.
  // A different scope/contact is a new inquiry, even for the same company.
  const inquiryKey = createHash('sha256').update(JSON.stringify([
    new Date().toISOString().slice(0, 10),
    ...[name, company, email, cleanPhone, location, timeline, type, frequency, details]
      .map(value => String(value || '').trim().toLowerCase()),
  ])).digest('hex');
  const ref = 'B2B-' + inquiryKey.slice(0, 12).toUpperCase();
  const LOGO = 'https://www.assembleatease.com/images/logo.jpg';
  const SITE = 'https://www.assembleatease.com';

  // Is this likely recurring revenue? Flag it for the owner.
  const recurring = /recurring|ongoing|multi|monthly|weekly|each|every|units|turn|move-?in/i.test(`${frequency} ${type} ${details}`);

  const row = (label, val) => val
    ? `<tr><td style="padding:9px 0;border-bottom:1px solid #f0f0f0;color:#71717a;width:130px;vertical-align:top">${label}</td><td style="padding:9px 0;border-bottom:1px solid #f0f0f0;font-weight:600">${esc(val)}</td></tr>`
    : '';

  const ownerHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1a1a1a">
<div style="max-width:600px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;border:1px solid #e4e4e7;border-top:4px solid #0099CC"><tr><td style="padding:24px">
    <p style="margin:0 0 4px;font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:0.5px;color:#0099CC">New Business Lead${recurring ? ' &bull; likely recurring revenue' : ''} &bull; ${ref}</p>
    <p style="margin:0 0 18px;font-size:22px;font-weight:700;color:#111">${esc(company)}</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;margin-bottom:18px">
      ${row('Contact', name)}
      ${row('Email', email).replace(esc(email), `<a href="mailto:${esc(email)}" style="color:#00BFFF;text-decoration:none">${esc(email)}</a>`)}
      ${cleanPhone ? row('Phone', displayPhone).replace(esc(displayPhone), `<a href="tel:${esc(cleanPhone)}" style="color:#00BFFF;text-decoration:none">${esc(displayPhone)}</a>`) : ''}
      ${row('Location', location)}
      ${row('Type of work', type)}
      ${row('Frequency', frequency)}
      ${row('Timeline', timeline)}
      ${row('Recorded source', acquisition.source + ' / ' + acquisition.channel)}
      ${row('Campaign', acquisition.utmCampaign)}
      ${row('Partner / link', acquisition.utmContent)}
    </table>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin-bottom:18px"><tr><td style="padding:16px 18px">
      <p style="margin:0 0 6px;font-size:11px;font-weight:700;text-transform:uppercase;color:#71717a;letter-spacing:0.5px">Project Details</p>
      <p style="margin:0;font-size:14px;color:#1a1a1a;line-height:1.7;white-space:pre-line">${esc(details)}</p>
    </td></tr></table>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:6px"><tr><td style="padding:14px 18px">
      <p style="margin:0;font-size:13px;color:#065f46;line-height:1.6"><strong>Why this matters:</strong> business accounts are recurring, low-acquisition-cost revenue. Aim to reply within a few hours. Reply straight to this email.</p>
    </td></tr></table>
  </td></tr></table>
</div></body></html>`;

  const bizHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1a1a1a">
<div style="max-width:600px;margin:0 auto;padding:24px 16px">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px 8px 0 0;border-bottom:1px solid #e4e4e7"><tr><td style="padding:20px 24px;text-align:center">
    <img src="${LOGO}" alt="AssembleAtEase" width="44" height="44" style="border-radius:50%;display:inline-block"/>
    <p style="margin:8px 0 0;font-size:17px;font-weight:700;color:#1a1a1a">AssembleAtEase</p>
  </td></tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fff;border-left:1px solid #e4e4e7;border-right:1px solid #e4e4e7"><tr><td style="padding:32px 24px 24px">
    <p style="margin:0 0 8px;font-size:23px;font-weight:700;color:#1a1a1a">Thanks, ${esc((name||'').split(' ')[0])}. We received your request for ${esc(company)}.</p>
    <p style="margin:0 0 18px;font-size:15px;color:#52525b;line-height:1.7">Our team will review the scope and reply by email with the next steps for assembly, mounting, or setup work.</p>
    <p style="margin:0 0 12px;font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:0.5px;color:#71717a">What happens next</p>
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:22px">
      <tr><td style="width:26px;vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#0099CC;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">1</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">A real person reviews your scope</strong> &mdash; usually within a few hours, and within 24 hours at the latest.</td></tr>
      <tr><td style="vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#0099CC;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">2</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">We send a tailored quote</strong> &mdash; volume pricing for recurring or multi-unit work, and a single point of contact.</td></tr>
      <tr><td style="vertical-align:top;padding:6px 0"><div style="width:22px;height:22px;background:#0099CC;border-radius:50%;text-align:center;line-height:22px;font-size:11px;font-weight:700;color:#fff">3</div></td><td style="padding:6px 0 6px 10px;font-size:14px;color:#52525b;line-height:1.6"><strong style="color:#1a1a1a">We become your go-to</strong> &mdash; reliable, identity-verified pros and a partner who makes your residents and clients happy.</td></tr>
    </table>
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px"><tr><td style="padding:14px 18px;font-size:13px;color:#52525b;line-height:1.6">
      <strong style="color:#1a1a1a">Reference:</strong> ${ref}. Need to add anything else? Reply to this email.
    </td></tr></table>
  </td></tr></table>
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-top:none;border-radius:0 0 8px 8px"><tr><td style="padding:16px 24px;text-align:center;font-size:11px;color:#a1a1aa">
    AssembleAtEase &bull; Serving businesses across Texas &bull; <a href="${SITE}/business" style="color:#71717a">assembleatease.com/business</a>
  </td></tr></table>
</div></body></html>`;

  try {
    const ownerResp = await sendEmail({
        to: TO,
        subject: `New Business Lead - ${company}${recurring ? ' (recurring?)' : ''}`,
        html: ownerHtml,
        replyTo: email,
        meta: {
          notificationType: 'business_inquiry_owner', recipientType: 'owner',
          notificationKey: `business-inquiry:${inquiryKey}:owner`,
        },
    });
    if (!ownerResp?.ok) {
      console.error('Business inquiry owner email failed:', ownerResp?.reason || ownerResp?.error);
      return res.status(503).json({ error: 'Your request could not be sent yet. Please try again shortly.', ref });
    }

    // Reuse the existing primary key for this inquiry, including suppressed
    // email retries. ON CONFLICT DO NOTHING preserves the first evidence and
    // prevents concurrent retries from creating duplicate received leads.
    try {
      const digest = createHash('sha256').update('business_inquiry_received:' + ref).digest('hex');
      const logId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
      const { error } = await getSupabase().from('activity_logs').upsert({
        id: logId, booking_id: null, event_type: 'business_inquiry_received',
        actor_type: 'customer', description: 'Business inquiry received.',
        metadata: { inquiryRef: ref, attribution: acquisition, evidenceCapturedOnRetry: ownerResp.suppressed === true },
      }, { onConflict: 'id', ignoreDuplicates: true });
      if (error) throw error;
    } catch (error) {
      console.error('Business inquiry attribution reporting incomplete; source remains in the owner email. Retry can repair the missing record.', error?.message);
    }

    // Partnership-grade auto-response to the business (non-blocking on failure)
    const bizResp = await sendEmail({
        to: email,
        subject: `We received your request - ${company}`,
        html: bizHtml,
        replyTo: TO,
        meta: {
          notificationType: 'business_inquiry_received', recipientType: 'customer',
          notificationKey: `business-inquiry:${inquiryKey}:customer`,
        },
    });
    if (!bizResp?.ok) console.error('Business inquiry acknowledgement failed:', bizResp?.reason || bizResp?.error);

    // HubSpot — tag as a business lead with structured detail
    if (process.env.HUBSPOT_ACCESS_TOKEN) {
      try {
        const contactId = await upsertContact({ email, name, phone: cleanPhone || null, lifecycleStage: 'lead' });
        if (contactId) {
          const noteLines = [
            `<strong>BUSINESS LEAD</strong> (${ref})`,
            `Company: ${esc(company)}`,
            `Type: ${esc(type)}`,
            `Frequency: ${esc(frequency || 'n/a')}`,
            `Timeline: ${esc(timeline || 'n/a')}`,
            `Location: ${esc(location || 'n/a')}`,
            `Recorded source: ${esc(acquisition.source)} / ${esc(acquisition.channel)}`,
          ];
          if (acquisition.utmCampaign) noteLines.push(`Campaign: ${esc(acquisition.utmCampaign)}`);
          if (acquisition.utmContent) noteLines.push(`Partner / link: ${esc(acquisition.utmContent)}`);
          if (displayPhone) noteLines.push(`Phone: ${esc(displayPhone)}`);
          noteLines.push('', esc(details));
          await addNote({ contactId, body: noteLines.join('<br>') });
        }
      } catch (err) { console.error('HubSpot business lead error:', err); }
    }

    return res.status(200).json({ success: true, ref });
  } catch (e) {
    console.error('business-inquiry error:', e);
    return res.status(500).json({ error: 'Failed' });
  }
}

