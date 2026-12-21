// When the AI account stops working for everyone (out of credit, or the key
// is rejected), the owner hears once every six hours, from whichever job hit
// it first. One email for the whole platform: partner outreach
// (api/cron/partner-outreach.js), AI assist (api/cron/ai-assist.js) and the
// quote agent (api/cron/quote-agent.js) all send it from here, so the subject
// and body never differ by caller and the send governor's six-hour window
// (meta.dedupeWindowMin) holds across them.
//
// The error codes come from aiServiceError (api/_ai-assist.js). A busy or
// unreachable service is not an outage: it retries on its own.

import { sendEmail, ownerEmail, esc } from './_email.js';

export const AI_OUTAGE_CODES = Object.freeze(['AI_CREDIT_EXHAUSTED', 'AI_AUTH_FAILED']);
export const AI_OUTAGE_DEDUPE_MINUTES = 360;

/** Is this error (or { code }) one that stops every AI call until the owner acts? */
export function isAiOutage(error) {
  return AI_OUTAGE_CODES.includes(String(error?.code || ''));
}

const PAUSED = `<ul><li>Partner outreach does not research or write to new partners. Emails already written still go out on schedule.</li>
            <li>The website chat answers every question with "email or call us".</li>
            <li>A partner reply is passed to you instead of answered, and that partner's follow-ups stop.</li>
            <li>Message suggestions, automatic replies and AI case reviews stop. Open cases stay open for you.</li>
            <li>The quote agent prepares no new drafts. Every request stays on the Leads board with its reply deadline.</li>
            <li>The other AI helpers (call summaries, the Monday blog draft) pause too.</li></ul>`;

/**
 * The owner email for an outage: { subject, html, meta }, or null when the
 * error is not an outage. Depends only on the error, never on the caller.
 */
export function aiOutageEmail(error) {
  if (!isAiOutage(error)) return null;
  const said = esc(String(error?.message || '').slice(0, 300));
  if (error.code === 'AI_CREDIT_EXHAUSTED') {
    return {
      subject: 'AI credit is used up',
      html: `<p>The AI account (Anthropic) is out of credit. The AI service said: ${said}</p>
            <p>Until credit is added:</p>
            ${PAUSED}
            <p>Add credit in the Anthropic Console under Plans &amp; Billing. Turning on auto-reload there keeps it from running out again. Nothing else is needed: everything resumes on its own.</p>`,
      meta: { notificationType: 'ai_credit_exhausted', recipientType: 'owner', dedupeWindowMin: AI_OUTAGE_DEDUPE_MINUTES },
    };
  }
  return {
    subject: 'The AI key was rejected',
    html: `<p>The AI service (Anthropic) rejected our API key. The AI service said: ${said}</p>
            <p>Until the key works:</p>
            ${PAUSED}
            <p>Check the key in the Anthropic Console under API Keys, then set it as ANTHROPIC_API_KEY in Vercel. Nothing else is needed: everything resumes once the key works.</p>`,
    meta: { notificationType: 'ai_auth_failed', recipientType: 'owner', dedupeWindowMin: AI_OUTAGE_DEDUPE_MINUTES },
  };
}

/**
 * Tell the owner about an outage. Never throws. Returns
 * { notified: boolean, result?, reason? }. `notify` receives { subject, html, meta }
 * and sends it to the owner only.
 */
export async function notifyAiOutage(error, { notify = (message) => sendEmail({ ...message, to: ownerEmail() }) } = {}) {
  const email = aiOutageEmail(error);
  if (!email) return { notified: false, reason: 'Not an outage.' };
  try {
    const result = await notify(email);
    return { notified: true, result };
  } catch (sendError) {
    return { notified: false, reason: String(sendError?.message || sendError).slice(0, 200) };
  }
}
