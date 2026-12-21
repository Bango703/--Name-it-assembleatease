import { getSupabase } from '../_supabase.js';
import { buildStatusEmail, derivePreheader, esc, sendEmail, verifyOwner } from '../_email.js';
import { greetingFirstName } from '../_person-name.js';
import {
  appendOperationCaseEvent,
  availableOperationCaseActions,
  canTransitionOperationCase,
  isMissingOperationCasesError,
  isOperationCaseStatus,
  operationCaseActionRequiresConfirmation,
  operationCaseActionTarget,
  transitionOperationCase,
} from '../_operation-cases.js';
import { BOOKED_BY_HOUSEHOLD, confirmHouseholdBooking, householdCloseNote } from '../_lead-queue.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BOOKING_REF_RE = /^AAE-[A-Z0-9]{6,20}$/;
// Close reasons a resolve or close may carry. 'booked_by_household': the lead
// queue (api/_lead-queue.js) linked the request to a booking, either exactly
// (the same customer, the same job) or as a hint the owner confirms with this
// tap; the server checks that link again before closing and writes the booking
// into the record. A booking the queue never linked is refused.
export const CASE_CLOSE_REASONS = Object.freeze([BOOKED_BY_HOUSEHOLD]);

export default async function handler(req, res) {
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const input = normalizeCaseAction(req.body || {});
  const validationError = validateCaseAction(input);
  if (validationError) return res.status(400).json({ error: validationError });

  const sb = getSupabase();
  const { data: existing, error: loadError } = await sb
    .from('operations_cases')
    .select('id, case_ref, case_type, source, source_ref, status, severity, subject, description, booking_id, customer_name, customer_email, customer_phone, easer_id, created_by_type, created_by_name, created_at')
    .eq('id', input.caseId)
    .maybeSingle();

  if (loadError) return actionError(res, loadError);
  if (!existing) return res.status(404).json({ error: 'Case not found' });
  if (existing.status !== input.expectedStatus) {
    return res.status(409).json({ error: 'This case changed. Refresh it before saving another update.' });
  }

  try {
    if (input.action === 'send_update') {
      const recipient = await resolveCaseRecipient(sb, existing, input.recipientType);
      const notification = await sendCaseUpdate(existing, recipient, input.publicMessage);
      if (notification.blocked) return res.status(409).json({ error: BLOCKED_RECIPIENT_ERROR, code: 'CASE_RECIPIENT_BLOCKED' });
      if (!notification.providerAccepted) {
        return res.status(502).json({
          error: 'The update was not accepted for delivery. The case was not changed.',
          code: 'CASE_NOTIFICATION_NOT_ACCEPTED',
        });
      }
      await appendOperationCaseEvent(sb, {
        caseId: input.caseId,
        eventType: 'public_update',
        actorType: 'owner',
        actorName: 'Owner',
        publicMessage: input.publicMessage,
        metadata: {
          caseRef: existing.case_ref,
          recipientType: recipient.type,
          recipientEmail: recipient.email,
          providerAccepted: true,
          providerId: notification.providerId || null,
        },
      });
      return res.status(200).json({
        success: true,
        caseId: existing.id,
        caseRef: existing.case_ref,
        status: existing.status,
        availableActions: availableOperationCaseActions(existing.status),
        notification: { providerAccepted: true, deliveryStatus: notification.deliveryStatus },
        moneyMovementCreated: false,
      });
    }

    if (input.action === 'add_note') {
      await appendOperationCaseEvent(sb, {
        caseId: input.caseId,
        eventType: 'internal_note',
        actorType: 'owner',
        actorName: 'Owner',
        note: input.note,
        metadata: { caseRef: existing.case_ref },
      });
      return res.status(200).json({
        success: true,
        caseId: existing.id,
        caseRef: existing.case_ref,
        status: existing.status,
        availableActions: availableOperationCaseActions(existing.status),
        moneyMovementCreated: false,
      });
    }

    const targetStatus = operationCaseActionTarget(input.action);
    if (!targetStatus || !canTransitionOperationCase(existing.status, targetStatus)) {
      return res.status(409).json({ error: 'That action is not available for the case in its current status.' });
    }

    let notification = null;
    if (['wait_customer', 'wait_easer'].includes(input.action)) {
      const expectedRecipientType = input.action === 'wait_customer' ? 'customer' : 'easer';
      const recipient = await resolveCaseRecipient(sb, existing, expectedRecipientType);
      notification = await sendCaseUpdate(existing, recipient, input.publicMessage);
      if (notification.blocked) return res.status(409).json({ error: BLOCKED_RECIPIENT_ERROR, code: 'CASE_RECIPIENT_BLOCKED' });
      if (!notification.providerAccepted) {
        return res.status(502).json({
          error: `The ${expectedRecipientType === 'customer' ? 'customer' : 'Easer'} update was not accepted for delivery. The case status was not changed.`,
          code: 'CASE_NOTIFICATION_NOT_ACCEPTED',
        });
      }
    }
    if (existing.case_type === 'damage'
        && existing.booking_id
        && ['resolved', 'closed'].includes(targetStatus)) {
      const { data: booking, error: bookingError } = await sb
        .from('bookings')
        .select('damage_review_status')
        .eq('id', existing.booking_id)
        .maybeSingle();
      if (bookingError) throw bookingError;
      if (booking?.damage_review_status === 'review_required') {
        return res.status(409).json({
          error: 'Review the linked booking evidence and complete its damage acknowledgment first. The case will close automatically.',
          code: 'BOOKING_DAMAGE_REVIEW_REQUIRED',
        });
      }
    }

    // One-tap close of a request a booking already covers ("Already booked,
    // close"). The link, exact or hint, is decided again here from the
    // database, never taken from the browser, and the booking reference goes
    // into the resolution note itself.
    let household = null;
    let note = input.note;
    if (input.reason === BOOKED_BY_HOUSEHOLD) {
      household = await confirmHouseholdBooking(sb, existing, input.bookingRef);
      if (!household) {
        return res.status(409).json({
          error: `${input.bookingRef} no longer matches this request. Refresh it, or close it with a note.`,
          code: 'HOUSEHOLD_MATCH_NOT_CONFIRMED',
        });
      }
      note = householdCloseNote(household, input.note);
    }

    const updated = await transitionOperationCase(sb, {
      caseId: input.caseId,
      expectedStatus: input.expectedStatus,
      targetStatus,
      actorType: 'owner',
      actorName: 'Owner',
      note,
      publicMessage: input.publicMessage,
      confirmed: input.confirmed,
    });

    let warning = null;
    if (household) {
      try {
        await appendOperationCaseEvent(sb, {
          caseId: input.caseId,
          eventType: 'linkage_updated',
          actorType: 'owner',
          actorName: 'Owner',
          note: `Matched to ${household.booking.ref}.`,
          metadata: {
            caseRef: existing.case_ref,
            closeReason: BOOKED_BY_HOUSEHOLD,
            bookingRef: household.booking.ref,
            bookingId: household.booking.id,
            // 'exact' (the same customer, the same job) or 'hint' (the owner confirmed it).
            matchKind: household.strength,
            evidence: household.evidence,
          },
        });
      } catch (linkError) {
        // The resolution note already names the booking; this event only adds structure.
        console.error('Case household link event failed:', linkError?.message || linkError);
        warning = `Closed. The link to ${household.booking.ref} is in the note; its separate record was not saved.`;
      }
    }

    return res.status(200).json({
      success: true,
      caseId: updated.id,
      caseRef: updated.case_ref,
      status: updated.status,
      availableActions: availableOperationCaseActions(updated.status),
      notification: notification
        ? { providerAccepted: true, deliveryStatus: notification.deliveryStatus }
        : null,
      household: household ? { bookingRef: household.booking.ref, matchKind: household.strength, evidence: household.evidence } : null,
      warning,
      moneyMovementCreated: false,
    });
  } catch (error) {
    return actionError(res, error);
  }
}

export function normalizeCaseAction(body = {}) {
  return {
    caseId: String(body.caseId || '').trim(),
    expectedStatus: String(body.expectedStatus || '').trim().toLowerCase(),
    action: String(body.action || '').trim().toLowerCase(),
    note: String(body.note || '').trim().slice(0, 4001),
    publicMessage: String(body.publicMessage || '').trim().slice(0, 2001),
    recipientType: String(body.recipientType || '').trim().toLowerCase(),
    confirmed: body.confirmed === true,
    reason: String(body.reason || '').trim().toLowerCase(),
    bookingRef: String(body.bookingRef || '').trim().toUpperCase().slice(0, 40),
  };
}

export function validateCaseAction(input) {
  if (!UUID_RE.test(input.caseId)) return 'A valid caseId is required.';
  if (!isOperationCaseStatus(input.expectedStatus)) return 'A valid expectedStatus is required.';
  if (!operationCaseActionTarget(input.action) && !['add_note', 'send_update'].includes(input.action)) return 'A valid case action is required.';
  if (input.note.length > 4000) return 'The internal note must be 4,000 characters or fewer.';
  if (input.publicMessage.length > 2000) return 'The external message must be 2,000 characters or fewer.';
  if (input.action === 'add_note' && input.note.length < 2) return 'Enter an internal note.';
  if (input.action === 'send_update') {
    if (!['customer', 'easer'].includes(input.recipientType)) return 'Choose the customer or Easer.';
    if (input.publicMessage.length < 5) return 'Enter the update to send.';
  }
  const reason = String(input.reason || '');
  if (reason) {
    if (!CASE_CLOSE_REASONS.includes(reason)) return 'That close reason is not available.';
    if (!['resolve', 'close'].includes(input.action)) return 'A booked request is closed with Resolve or Close.';
    if (!BOOKING_REF_RE.test(String(input.bookingRef || ''))) return 'A valid booking reference is required.';
  }
  // A booked-by-household close writes its own note naming the booking.
  if (['resolve', 'close', 'reopen'].includes(input.action) && input.note.length < 10 && reason !== BOOKED_BY_HOUSEHOLD) {
    return 'A note of at least 10 characters is required for this action.';
  }
  if (['wait_customer', 'wait_easer'].includes(input.action) && input.note.length < 5) {
    return 'Add a short note explaining what is needed.';
  }
  if (['wait_customer', 'wait_easer'].includes(input.action) && input.publicMessage.length < 5) {
    return 'Enter the message the recipient needs before changing the case status.';
  }
  if (operationCaseActionRequiresConfirmation(input.action) && !input.confirmed) {
    return `Confirmation is required to ${input.action} this case.`;
  }
  return null;
}

async function resolveCaseRecipient(sb, operationCase, recipientType) {
  if (recipientType === 'customer') {
    if (!operationCase.customer_email) {
      const error = new Error('This case has no customer email. Add or verify the booking contact before sending an update.');
      error.status = 409;
      error.code = 'CASE_CUSTOMER_EMAIL_MISSING';
      throw error;
    }
    return {
      type: 'customer',
      id: null,
      name: operationCase.customer_name || 'Customer',
      email: operationCase.customer_email,
    };
  }

  if (recipientType === 'easer' && operationCase.easer_id) {
    const { data, error: profileError } = await sb.from('profiles')
      .select('id, full_name, email')
      .eq('id', operationCase.easer_id)
      .eq('role', 'assembler')
      .maybeSingle();
    if (profileError) throw profileError;
    if (data?.email) {
      return { type: 'easer', id: data.id, name: data.full_name || 'Easer', email: data.email };
    }
  }

  const error = new Error('This case has no linked Easer email. Link the correct Easer before sending an update.');
  error.status = 409;
  error.code = 'CASE_EASER_EMAIL_MISSING';
  throw error;
}

// sendEmail answers suppressed/blocked for an address on the owner's block list
// (api/_contact-blocks.js). Say so instead of a generic delivery failure.
const BLOCKED_RECIPIENT_ERROR = 'This address is blocked. Unblock it under Blocked senders to email them. The case was not changed.';

const CASE_TEXT_STYLE = 'margin:0 0 16px;font-size:15px;color:#3f3f46;line-height:1.7';
const CASE_LINK_STYLE = 'color:#0099CC;text-decoration:underline';
// Smart quotes never belong inside an address, so they end it.
const URL_RE = /https?:\/\/[^\s<>"‘’“”]+/g;
const TRAILING_PUNCTUATION = /[.,;:!?'…\]]$/;

// Sentence punctuation and a closing quote after an address are not part of
// it. A closing parenthesis is, when the address opened one ("Foo_(bar)").
function trimUrl(raw) {
  let url = raw;
  for (;;) {
    if (TRAILING_PUNCTUATION.test(url)) { url = url.slice(0, -1); continue; }
    if (url.endsWith(')') && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) { url = url.slice(0, -1); continue; }
    return url;
  }
}

function findUrls(text) {
  return [...String(text || '').matchAll(URL_RE)].map(match => ({ index: match.index, url: trimUrl(match[0]) }));
}

// esc() leaves single quotes alone; inside an href they also cut the address
// short in the plain-text copy, so they are encoded here.
function escAttr(value) {
  return esc(value).replace(/'/g, '&#39;');
}

function shortLinkLabel(url) {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, '');
    return `${parsed.host.replace(/^www\./, '')}${path}`;
  } catch {
    return url;
  }
}

function linkifyLine(line) {
  let html = '';
  let last = 0;
  for (const { index, url } of findUrls(line)) {
    html += esc(line.slice(last, index));
    html += `<a href="${escAttr(url)}" style="${CASE_LINK_STYLE}">${esc(shortLinkLabel(url))}</a>`;
    last = index + url.length;
  }
  return html + esc(line.slice(last));
}

// A bare greeting line only ("Hi Mark,"), never a sentence ("Hi, your Easer is on the way.").
const OPENING_LINE = /^(hi|hello|hey|dear|good (morning|afternoon|evening))(\s+[\p{L}'.-]+){0,3}\s*[,!]?$/iu;
const CLOSING_LINE = /^(thanks|thank you|many thanks|best|best regards|kind regards|warm regards|regards|sincerely|cheers)[,.!]?$/i;

// The email adds its own greeting and sign-off, so one the owner (or the AI
// suggestion) typed is dropped rather than shown twice.
export function caseMessageBody(message) {
  const lines = String(message || '').replace(/\r\n?/g, '\n').split('\n');
  while (lines.length && !lines[0].trim()) lines.shift();
  if (lines.length > 1 && OPENING_LINE.test(lines[0].trim())) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  for (let back = 1; back <= 3 && back <= lines.length; back += 1) {
    const at = lines.length - back;
    const tail = lines.slice(at + 1);
    if (CLOSING_LINE.test(lines[at].trim()) && tail.every(line => line.trim().length <= 40) && at > 0) {
      lines.length = at;
      break;
    }
  }
  return lines.join('\n').trim();
}

// The owner types the update as plain text. A blank line starts a new
// paragraph, a single line break stays a line break, and web addresses become
// short links, so an itemized quote reads the way it was written.
export function caseMessageHtml(message) {
  const text = caseMessageBody(message);
  if (!text) return '';
  return text.split(/\n\s*\n/).map(block => {
    const lines = block.split('\n').map(line => linkifyLine(line.trim()));
    return `<p style="${CASE_TEXT_STYLE}">${lines.join('<br/>')}</p>`;
  }).join('\n');
}

function greetingName(recipient) {
  return greetingFirstName(recipient?.name, '');
}

// A single booking link in the update becomes the email's button. With two or
// more (two options to choose from) the button stays Contact Us, so the big
// button never quietly picks one of them.
function bookingButton(message) {
  const links = new Set();
  for (const { url } of findUrls(caseMessageBody(message))) {
    try {
      const parsed = new URL(url);
      if (/^(www\.)?assembleatease\.com$/i.test(parsed.hostname) && !parsed.port && !parsed.username
        && /^\/book\/?$/.test(parsed.pathname)) {
        links.add(`https://www.assembleatease.com${parsed.pathname}${parsed.search}`);
      }
    } catch { /* not a link */ }
  }
  return links.size === 1 ? { href: [...links][0], label: 'Book now' } : undefined;
}

export function buildCaseUpdateEmail(operationCase, recipient, publicMessage) {
  const name = greetingName(recipient);
  const body = caseMessageBody(publicMessage);
  return {
    subject: `An update from AssembleAtEase - ${operationCase.case_ref}`,
    html: buildStatusEmail({
      customerName: name || 'there',
      ref: operationCase.case_ref,
      refLabel: 'Reference',
      status: 'Update',
      statusColor: '#0369a1',
      statusBg: '#e0f2fe',
      headline: 'An update from AssembleAtEase',
      // The preview line is the owner's own first line, without link markup.
      preheader: derivePreheader(`<p>${esc(body)}</p>`),
      button: bookingButton(publicMessage),
      bodyHtml: `<p style="${CASE_TEXT_STYLE}">${name ? `Hello ${esc(name)},` : 'Hello,'}</p>
${caseMessageHtml(publicMessage)}`,
      // sendEmail adds the team sign-off after this line (api/_email.js).
      closingHtml: `<p style="${CASE_TEXT_STYLE}">If you have any questions, reply to this email and we will be glad to help.</p>`,
    }),
  };
}

async function sendCaseUpdate(operationCase, recipient, publicMessage) {
  const email = buildCaseUpdateEmail(operationCase, recipient, publicMessage);
  const result = await sendEmail({
    to: recipient.email,
    subject: email.subject,
    html: email.html,
    meta: {
      bookingId: operationCase.booking_id || null,
      operationCaseId: operationCase.id,
      notificationType: `case_update_${recipient.type}`,
      recipientType: recipient.type,
      recipientUserId: recipient.id || null,
      disableDedupe: true,
    },
  }).catch(error => ({ ok: false, error: error?.message || String(error) }));
  return {
    blocked: result?.suppressed === true && result?.reason === 'blocked',
    providerAccepted: result?.ok === true && result?.suppressed !== true,
    providerId: result?.providerId || null,
    deliveryStatus: result?.deliveryStatus || (result?.ok ? 'provider_accepted' : 'failed'),
  };
}

function actionError(res, error) {
  console.error('Operations case action failed:', error);
  if (isMissingOperationCasesError(error)) {
    return res.status(503).json({
      error: 'Operations Cases requires migration 053.',
      setupNeeded: true,
      requiredMigration: 53,
    });
  }
  if (error?.code === 'P0002') return res.status(404).json({ error: 'Case not found' });
  if (error?.code === '40001') return res.status(409).json({ error: 'This case changed. Refresh it and try again.' });
  if (error?.code === '22023') return res.status(409).json({ error: error.message || 'Invalid case update' });
  if (error?.code === '42501') return res.status(403).json({ error: 'This case update is not authorized.' });
  if (error?.status === 409) return res.status(409).json({ error: error.message, code: error.code || 'CASE_CONTACT_MISSING' });
  if (error?.status === 503) return res.status(503).json({ error: error.message, code: 'CASE_MATCH_UNAVAILABLE' });
  return res.status(500).json({ error: 'Failed to update the case' });
}
