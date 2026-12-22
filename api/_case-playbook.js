// How AssembleAtEase handles each kind of case: the company's operating manual
// for the AI case reviewer, in one place (owner, 2026-12-21: "i need this ai to
// act like he works and understand the company to know what to do or say in
// different scenerio").
//
// The AI had rules but no manual. It reviewed a finished, paid job ten times and
// left it open each time because an ask from October ("let me know the
// estimated cost first") had never been answered, and it wrote that the Easer
// "is due $105.00" while the Easer had been paid in October.
//
// This module owns:
//   - CASE_TIMERS: every wait a case close rests on (read by caseCloseCandidate
//     in api/_ai-assist.js and verifyCaseClose in api/_ai-agent.js);
//   - CASE_PLAYBOOK: each scenario, how to recognize it, what "done" means in
//     terms code checks, what we do, what we say, and what is always the
//     owner's call (fed to the case reviewer in api/_ai-agent.js);
//   - the money words: what a booking's customer payment and Easer pay are, in
//     plain true words (customerPaymentState, easerPayState), and
//     correctPayClaims, which drops a sentence the AI wrote that contradicts
//     them;
//   - caseScenario: the scenario code can tell from the records.
//
// Nothing here closes, sends or moves money. What may close is decided in
// api/_ai-assist.js and api/_ai-agent.js; what may send is routineDecision.
import { easerPayoutDueCents, ACTIVE_BOOKING_STATUSES } from './_source-of-truth.js';
import { isPayoutPaused, payoutPauseCategory, easerPauseMessage, PAYOUT_PAUSE_CATEGORIES, PAYOUTS_ACTOR } from './_payout-pause.js';
import { REVIEW_ASK_RULES } from './_review-asks.js';

/** Every wait a case close rests on. One owner; the playbook text reads these. */
export const CASE_TIMERS = Object.freeze({
  minCaseAgeHours: 2,
  answeredHours: 48,
  bookingFinishedHours: 24,
  requestLapsedDays: 14,
  holdReleasedHours: 24,
  staleLeadDays: 21,
  rereviewBackstopDays: 7,
});

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const REQUEST_LAPSED_MS = CASE_TIMERS.requestLapsedDays * DAY_MS;
export const HOLD_RELEASED_MS = CASE_TIMERS.holdReleasedHours * HOUR_MS;
export const REREVIEW_BACKSTOP_MS = CASE_TIMERS.rereviewBackstopDays * DAY_MS;

/** The system actor that writes payout pause and resume outcomes onto a case. */
export { PAYOUTS_ACTOR };

// ── Money in plain, true words ───────────────────────────────────────────────

const money = (cents) => `$${(Math.max(0, Number(cents) || 0) / 100).toFixed(2)}`;
const day = (iso) => {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
};
const OPEN_DISPUTE_DONE = new Set(['won', 'warning_closed', 'prevented']);

/** An open card dispute or the database's dispute hold on the booking. */
export function disputeHolds(booking) {
  if (!booking) return false;
  if (booking.stripe_dispute_hold === true) return true;
  return Boolean(booking.stripe_dispute_id) && !OPEN_DISPUTE_DONE.has(String(booking.stripe_dispute_status || '').toLowerCase());
}

function payoutStatusOf(booking) {
  return String((booking?.status === 'cancelled'
    ? (booking.cancellation_easer_payout_status || booking.payout_status)
    : booking?.payout_status) || '').toLowerCase();
}

/**
 * What the customer was charged, in plain words for the owner and the AI.
 * Returns { state, words }: state is charged, refunded, part_refunded, held,
 * refund_pending, not_charged or unknown.
 */
export function customerPaymentState(booking) {
  if (!booking) return { state: 'unknown', words: 'No booking is linked.' };
  const status = String(booking.payment_status || '').toLowerCase();
  const charged = Number(booking.amount_charged) > 0 ? ` ${money(booking.amount_charged)}` : '';
  const refunded = Number(booking.refund_amount) > 0 ? ` ${money(booking.refund_amount)}` : '';
  if (status === 'captured') return { state: 'charged', words: `Customer charged${charged}.` };
  if (status === 'cancellation_fee_captured') return { state: 'charged', words: `Customer charged a cancellation fee${charged}.` };
  if (status === 'refunded') return { state: 'refunded', words: `Customer refunded${refunded}.` };
  if (status === 'partially_refunded') return { state: 'part_refunded', words: `Customer charged${charged} and refunded${refunded} of it.` };
  if (status === 'offline_recorded') return { state: booking.payment_collected === true ? 'charged' : 'unknown', words: booking.payment_collected === true ? `Customer paid offline${charged}; the owner recorded it.` : 'An offline payment is expected and not recorded as collected.' };
  if (status === 'authorized') return { state: 'held', words: 'A hold is on the customer\'s card; nothing is charged yet.' };
  if (status === 'deposit_paid') return { state: 'held', words: 'The customer paid a deposit; the rest is not charged yet.' };
  if (status === 'refund_pending') return { state: 'refund_pending', words: 'A refund to the customer is being processed.' };
  // The cancel paths write authorization_released (the hold was let go) and
  // not_required (a saved card never charged): money that is settled.
  if (status === 'authorization_released') return { state: 'not_charged', words: 'The hold on the card was released; the customer was not charged.' };
  if (['card_saved', 'not_required', 'pending', 'failed', 'cancelled', 'canceled', 'released', 'voided', 'quote_pending_approval', 'quote_authorization_pending', ''].includes(status)) {
    return { state: 'not_charged', words: 'The customer has not been charged.' };
  }
  // Never a raw status code in a note: the AI and the owner read these words.
  return { state: 'unknown', words: 'The customer payment state is not recognised; check the booking.' };
}

/**
 * The Easer's pay on this booking, in plain words, from payout_status,
 * stripe_transfer_id, paid_out_at, payout_paused_at and the holds. Returns
 * { state, words, cents }: state is paid, owed, on_hold, failed, not_yet, none
 * or unknown. not_yet: the job is not done, so nothing is owed or queued. A paid or transferred payout is paid; pending is owed and waiting;
 * a paused payout is on hold. "Due" is never said of pay that is paid.
 */
export function easerPayState(booking) {
  if (!booking) return { state: 'unknown', words: 'No booking is linked.', cents: 0 };
  const cents = easerPayoutDueCents(booking);
  const amount = money(cents);
  if (!booking.assembler_id && !booking.assembler_name) return { state: 'none', words: 'No Easer is assigned, so no Easer pay is owed.', cents: 0 };
  const status = payoutStatusOf(booking);
  if (isPayoutPaused(booking)) {
    const ground = payoutPauseCategory(booking.payout_pause_category);
    return { state: 'on_hold', cents, words: `On hold: the owner paused the Easer's ${amount} on ${day(booking.payout_paused_at) || 'an unknown date'}${ground ? ` (${ground.label.toLowerCase()})` : ''}. It is not paid until the owner resumes it.` };
  }
  if (status === 'paid') return { state: 'paid', cents, words: `Paid: the Easer's ${amount} was paid${booking.paid_out_at ? ` on ${day(booking.paid_out_at)}` : ''}. Nothing is owed to the Easer on this booking.` };
  if (status === 'transferred' || (booking.stripe_transfer_id && status !== 'failed')) {
    return { state: 'paid', cents, words: `Paid: the Easer's ${amount} was transferred to their payout account${booking.paid_out_at ? ` on ${day(booking.paid_out_at)}` : ''}. Nothing is owed to the Easer on this booking.` };
  }
  if (status === 'failed') return { state: 'failed', cents, words: `Not paid: the last transfer of the Easer's ${amount} failed. The owner sees it in the payout queue.` };
  if (disputeHolds(booking)) return { state: 'on_hold', cents, words: `On hold: the customer disputed the card payment, so the Easer's ${amount} waits until the dispute closes.` };
  if (booking.damage_review_status === 'review_required') return { state: 'on_hold', cents, words: `On hold: a damage review is open, so the Easer's ${amount} waits for the owner.` };
  if (booking.payout_review_status === 'review_required') return { state: 'on_hold', cents, words: `On hold: a refund changed the booking, so the Easer's ${amount} waits for the owner's payout review.` };
  // Pay is owed only once the job is done: a job boost or the assign-time
  // amount on a confirmed job is not in any payout queue.
  if (ACTIVE_BOOKING_STATUSES.includes(String(booking.status || '')) || ['pending', 'pending_payment'].includes(String(booking.status || ''))) {
    return { state: 'not_yet', cents, words: `Nothing is owed yet: the Easer's pay${cents > 0 ? ` (${amount})` : ''} is due once the job is completed.` };
  }
  if (cents <= 0) return { state: 'none', cents: 0, words: 'No Easer pay is owed on this booking.' };
  if (booking.connect_transfer_waiting_since) {
    return { state: 'owed', cents, words: `Owed, not paid yet: the Easer's ${amount} is in the payout queue, waiting for funds since ${day(booking.connect_transfer_waiting_since)}. Live Ops tracks it.` };
  }
  if ((status === 'pending' || !status) && booking.payout_mode_snapshot === 'manual') {
    return { state: 'owed', cents, words: `Owed, not paid yet: the Easer's ${amount} waits for the owner to record the payout from the booking.` };
  }
  if (status === 'pending' || !status) return { state: 'owed', cents, words: `Owed, not paid yet: the Easer's ${amount} is waiting in the payout queue. Live Ops shows when it is sent.` };
  return { state: 'unknown', cents, words: `The Easer pay reads "${status}"; check the payout queue.` };
}

/**
 * Why the booking's money is not settled, or null when it is: the customer was
 * charged, refunded, or (on a cancelled or declined booking) never charged; the
 * Easer's pay is not paused; no card dispute, damage review, payout review,
 * reconciliation or payment operation is open. request_lapsed and
 * hold_released never close a case while this returns a reason.
 */
export function bookingMoneyOpen(booking) {
  if (!booking) return 'No booking is linked.';
  const payment = customerPaymentState(booking);
  if (payment.state === 'held') return 'A hold is still on the customer\'s card.';
  if (payment.state === 'refund_pending') return 'A refund to the customer is still being processed.';
  if (payment.state === 'unknown') return `The customer payment is not settled. ${payment.words}`;
  if (payment.state === 'not_charged' && !['cancelled', 'declined'].includes(booking.status)) return 'The customer has not been charged for the work.';
  if (isPayoutPaused(booking)) return 'The Easer\'s pay is on hold.';
  if (payoutStatusOf(booking) === 'failed') return 'The last transfer of the Easer\'s pay failed.';
  if (booking.status === 'completed' && booking.return_visit_required === true) return 'A return visit is still open.';
  if (disputeHolds(booking)) return 'A card dispute is open.';
  if (booking.damage_review_status === 'review_required') return 'A damage review is open.';
  if (booking.payout_review_status === 'review_required') return 'A payout review is open.';
  if (booking.financial_reconciliation_required_at || booking.cancellation_reconciliation_required_at) return 'The payment needs reconciling.';
  if (booking.financial_operation_key) return 'A payment action is running on the booking.';
  return null;
}

// Sentences that claim the Easer was paid, or that pay is still owed or held.
// "Sent", "released", "went out" and "received" claim payment only beside a
// money word, so "Phil was sent the photo request" is never read as pay.
const CLAIMS_PAID = /\b(?:was|were|has been|have been|got|been|is|already)\s+(?:fully\s+)?(?:paid|transferred)\b|\bpaid\s+(?:out|in full)\b|\breceived\s+(?:his|her|their|the)\s+(?:pay|payout|money)\b/i;
const CLAIMS_MOVED = /\b(?:was|were|has been|have been|got|been|is|already)\s+(?:sent|released|deposited)\b|\bwent\s+out\b|\breceived\b/i;
const MONEY_WORD = /\$\s?\d|\b(?:pay|payout|payment|earnings?|money|funds|transfer\w*)\b/i;
const CLAIMS_OWED = /\b(?:is|are|remains?|still)\s+(?:still\s+)?(?:due|owed)\b|\b(?:due|owed)\s+\$\d|\bnot\s+(?:yet\s+)?(?:been\s+)?paid\b|\bunpaid\b|\bawaiting\s+(?:his|her|their)\s+(?:pay|payout)\b|\bpending\b|\boutstanding\b|\b(?:needs?|yet)\s+to\s+(?:be\s+paid|receive)\b|\bwaiting\s+for\s+(?:his|her|their)\b/i;
const CLAIMS_HELD = /\b(?:is|are|remains?|stays?|still)\s+(?:still\s+)?(?:on hold|paused|held)\b|\bhas been (?:on hold|paused|held) since\b|\bheld since\b/i;
// A clause about the customer's side of the money: never read as the Easer's pay.
const CUSTOMER_SIDE = /\b(?:customer|client|booking|card|charged|refund\w*)\b/i;
const EASER_WORD = /\b(?:easer|pro|payout|earnings?|pay)\b/i;
const PRONOUN = /\b(?:he|she|they|him|his|her|their|them)\b/i;
const ABBREVIATION = /(?:^|[\s(])(?:[A-Z]|Dr|Mr|Mrs|Ms|St|Jr|Sr|U\.S)$/;

/**
 * A note split into sentences, each with its own end mark and leading space,
 * so joining them gives the text back. A line break ends a sentence. An
 * initial ("Phil H."), a title ("Mr.", "Dr.", "U.S.") or an amount ("$105.00")
 * does not.
 */
export function sentencesOf(text) {
  const out = [];
  const parts = String(text || '').split(/(\n+)/);
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    const brk = parts[i + 1] || '';
    const pieces = [];
    const end = /[.!?]+(?=\s+["'(]?[A-Z0-9$]|\s*$)/g;
    let start = 0;
    let m;
    while ((m = end.exec(line))) {
      if (m[0] === '.' && ABBREVIATION.test(line.slice(start, m.index))) continue;
      const stop = m.index + m[0].length;
      pieces.push(line.slice(start, stop));
      start = stop;
    }
    if (start < line.length) pieces.push(line.slice(start));
    if (!pieces.length && brk && out.length) { out[out.length - 1] += brk; continue; }
    if (pieces.length) pieces[pieces.length - 1] += brk;
    out.push(...pieces);
  }
  return out.filter((s) => s.trim());
}

/**
 * Drop each sentence of an AI note that contradicts the booking's Easer pay
 * (2026-12-21: "Phil Hawkins is due $105.00" on a payout paid in October; "the
 * payout of $352.37 has been on hold" after the owner resumed it). Each clause
 * is read on its own, so "the customer paid in full and the payout is queued"
 * keeps its true half. Returns { text, removed }. When something was removed,
 * the true line is added, unless appendTruth is false (a note that already
 * states the pay).
 */
export function correctPayClaims(text, booking, { appendTruth = true } = {}) {
  const original = String(text || '').trim();
  if (!original || !booking) return { text: original, removed: 0 };
  const pay = easerPayState(booking);
  // Every part of the Easer's name: "Hawkins" and "Mr. Hawkins" name him too.
  const tokens = String(booking.assembler_name || '').trim().split(/\s+/)
    .map((t) => t.replace(/[^\p{L}'-]/gu, '')).filter((t) => t.length >= 2);
  const namesEaser = tokens.length ? new RegExp(`(?:^|[^\\p{L}])(?:${tokens.join('|')})(?:$|[^\\p{L}])`, 'iu') : null;
  const aboutEaser = (clause) => {
    if (CUSTOMER_SIDE.test(clause) && !EASER_WORD.test(clause) && !(namesEaser && namesEaser.test(clause))) return false;
    return EASER_WORD.test(clause) || Boolean(namesEaser && namesEaser.test(clause))
      || (PRONOUN.test(clause) && MONEY_WORD.test(clause)) || /\$\s?\d/.test(clause);
  };
  const paid = (clause) => CLAIMS_PAID.test(clause) || (CLAIMS_MOVED.test(clause) && MONEY_WORD.test(clause));
  const wrongClause = (clause) => {
    if (!aboutEaser(clause)) return false;
    if (pay.state === 'paid') return CLAIMS_OWED.test(clause) || CLAIMS_HELD.test(clause);
    if (pay.state === 'owed') return paid(clause) || CLAIMS_HELD.test(clause);
    if (pay.state === 'on_hold' || pay.state === 'failed') return paid(clause);
    if (pay.state === 'not_yet') return paid(clause) || CLAIMS_HELD.test(clause);
    if (pay.state === 'none') return CLAIMS_OWED.test(clause) || CLAIMS_HELD.test(clause);
    return false;
  };
  // A sentence is wrong when any clause of it is. A clause that names nobody
  // ("and paid in full") reads with the sentence's subject before it.
  const wrong = (sentence) => {
    const clauses = sentence.split(/,|;|\s+(?:and|but|while|so)\s+/i).map((c) => c.trim()).filter(Boolean);
    let subject = '';
    return clauses.some((clause) => {
      const named = CUSTOMER_SIDE.test(clause) || EASER_WORD.test(clause) || Boolean(namesEaser && namesEaser.test(clause)) || PRONOUN.test(clause);
      const read = named ? clause : `${subject} ${clause}`;
      if (named) subject = clause;
      return wrongClause(read);
    });
  };
  const sentences = sentencesOf(original);
  const kept = sentences.filter((s) => !wrong(s));
  const removed = sentences.length - kept.length;
  if (!removed) return { text: original, removed: 0 };
  const rest = kept.join('').trim();
  if (!appendTruth) return { text: rest, removed };
  return { text: `${rest} Easer pay (from the booking): ${pay.words}`.trim(), removed };
}

// ── The playbook ─────────────────────────────────────────────────────────────

const T = CASE_TIMERS;

export const CASE_PLAYBOOK = Object.freeze([
  Object.freeze({
    key: 'easer_job_question',
    name: 'An Easer asks about a job: access, timing, a return visit, who to contact',
    recognize: 'An Easer opened the case from the job (source easer_report) or wrote to us on the booking. They ask how to get in, when to come, whether to come back, or who to contact.',
    done: `The booking is completed, cancelled or declined and the Easer has not written since (booking_finished, ${T.bookingFinishedHours} hours after), or we answered and ${T.answeredHours / 24} days passed with no reply (answered). A question about a job that has since finished is settled.`,
    weDo: 'Answer from the booking record: the address, the time, the items, the return visit date. The Easer reaches us through the job\'s messages or Contact Support, never by a personal phone or email.',
    weSay: 'To the Easer, short and practical: what to do next. Example: "You can reach us right here. Work until 3:30 today, then tell us here what is left, and we will set the return visit with the customer."',
    owner: 'Anything about pay, a hold, a change to the work or the price.',
  }),
  Object.freeze({
    key: 'we_asked_no_reply',
    name: 'We asked someone for something (a cost, photos, details, a receipt) and they went quiet',
    recognize: 'Our last message on the case asks the customer or the Easer for something (or the case is waiting on them), and they have not answered: not on the case, not in the booking messages, not by text, not with a new case. A message that promises a next step from us ("we will confirm the date here") is not an ask: we owe them.',
    done: `The booking is finished; its money is settled (the customer was charged, refunded or never charged; the Easer's pay is not on hold and its last transfer did not fail; no return visit, card dispute, damage review or payout review is open); our ask is the last word on the case; and ${T.requestLapsedDays} days have passed (request_lapsed). The ask has lapsed: nothing is owed on it. Email replies and phone calls cannot be read here, so never say none came that way. If they come back later, the owner reopens the case, and the AI never closes it again.`,
    weDo: 'Before closing, open the booking (get_booking) and read its messages, and read their texts (get_texts) when a phone is known. If they answered anywhere, keep it open and say where. Otherwise close it with a note naming what we asked, when, and that nothing came back.',
    weSay: 'Nothing. Closing sends no message.',
    owner: 'A cost, receipt or reimbursement the person did send; anything on a booking whose money is not settled.',
  }),
  Object.freeze({
    key: 'complaint_pay_hold',
    name: 'A customer complains about the work and the Easer\'s pay is on hold',
    recognize: 'The booking\'s Easer pay is on hold (the owner paused it), or its timeline shows payout_paused or payout_resumed.',
    done: `The owner lifted a pause on the pay (payout_paused, then payout_resumed in the booking timeline, the resume after the case opened) and the resume left no other hold; the booking is completed and the customer was charged; no hold, dispute, damage review or payout review remains; we had answered the person and promised nothing more; ${T.holdReleasedHours} hours have passed; and nobody wrote on the case, in the booking messages or by text since (hold_released). The owner decided it. The Easer's pay then goes through the payout queue, and Live Ops shows when it is sent. A case on the same booking about something else is not settled by the resume.`,
    weDo: 'While the pay is on hold, keep the case open: the owner decides. After the resume, close it with a note that says how the owner resolved it and where the Easer\'s pay stands now. Say the Easer was paid only when the booking shows the pay paid or transferred.',
    weSay: `To the Easer while it is on hold: "${easerPauseMessage(PAYOUT_PAUSE_CATEGORIES[0].key)}" To the customer: we are looking into it and will reply here. Never promise a refund, a redo, a credit or a date for the Easer's pay.`,
    owner: 'Pausing, resuming, refunding, a redo, damage: always.',
  }),
  Object.freeze({
    key: 'lead',
    name: 'A quote or service request (a lead)',
    recognize: 'A contact-form or phone request for work with no booking linked.',
    done: `We answered it, and ${T.staleLeadDays} days passed after our last answer with no reply and no booking by the person or their household (stale_lead). Or the owner confirms on the Leads board that the household booked it. A request nobody on our team answered never closes, however old.`,
    weDo: 'Find the person (phone, then email, then name) and any booking by the same household. The Leads board keeps the reply clock.',
    weSay: 'To the customer: the price from our catalog or the owner\'s quote, and how to book. A reply with a price always waits for the owner.',
    owner: 'The price of a custom job; whether a household booking is the same job.',
  }),
  Object.freeze({
    key: 'spam',
    name: 'Spam or a sales pitch to us',
    recognize: 'An advertisement, phishing, a pitch to sell us something, gibberish, or a message that asks AssembleAtEase for nothing.',
    done: 'The intake check held it on a hard signal, it is a pitch from a repeat sender, or the owner called this sender spam before (spam). A pitch nothing proved stays open for the owner. A real question about our services, prices or availability is never spam: that is a lead.',
    weDo: 'Close it silently. The owner can block the sender from the case.',
    weSay: 'Nothing.',
    owner: 'Anything the records do not prove spam.',
  }),
  Object.freeze({
    key: 'contact_sharing',
    name: 'An Easer tried to share contact details with a customer',
    recognize: 'The message guard blocked an Easer\'s message with a phone number, an email or a payment app (a critical case, source reference relay-contact).',
    done: 'Never by the AI. Zero tolerance: Section 11 of the Contractor Agreement forbids taking customers met through AssembleAtEase off the platform. The owner decides a written warning or removal from the platform.',
    weDo: 'Count every blocked attempt by this Easer (later attempts on this case and cases on other bookings), read the booking messages for any other move off the platform, and give the owner one recommendation. Never call it minor, never suggest no action, never suggest closing it.',
    weSay: 'To the Easer, after the owner decides: what happened and what is expected, in two or three sentences. Example for a warning: "A message you sent on this booking included personal contact details and was not delivered. Keep all messages and photos with customers in the app. This is a written warning under your Contractor Agreement." No justification.',
    owner: 'Warning or removal; reassigning the Easer\'s other jobs.',
  }),
  Object.freeze({
    key: 'owner_only',
    name: 'Damage, safety, payment, dispute, no-show or work-quality cases, and anything high or critical',
    recognize: 'The case type is damage, quality, payment, dispute, safety or no_show, or its severity is high or critical.',
    done: 'Only the owner closes these.',
    weDo: 'Research once and give the owner one recommendation: what happened, what is already done, the single decision needed, and a ready message when one is needed.',
    weSay: 'To the customer: we are looking into it and will reply here. Never promise a refund, a credit, a redo, a time or an outcome.',
    owner: 'Every decision.',
  }),
  Object.freeze({
    key: 'test_booking',
    name: 'Raised on a test booking',
    recognize: 'The linked booking is marked as a test.',
    done: 'Always (test).',
    weDo: 'Close it silently.',
    weSay: 'Nothing.',
    owner: 'Nothing.',
  }),
  Object.freeze({
    key: 'duplicate',
    name: 'A duplicate of an earlier case',
    recognize: 'An earlier case of the same type on the same booking, or from the same email or phone within a day while the earlier one is still open.',
    done: 'Always, naming the earlier case (duplicate). A request a booking may cover stays for the owner.',
    weDo: 'Close it and name the earlier case.',
    weSay: 'Nothing.',
    owner: 'Nothing.',
  }),
  Object.freeze({
    key: 'thanks_or_review',
    name: 'A customer says thanks or asks for a review link',
    recognize: 'Thanks, or a question about where to leave a review.',
    done: `We answered and ${T.answeredHours / 24} days passed with no reply (answered), or the booking finished (booking_finished).`,
    weDo: `Thanks gets a short, warm line. A review link goes by email: the owner sends it with Request Review on the booking (at most ${REVIEW_ASK_RULES.MAX_TOTAL} asks per booking).`,
    weSay: 'To the customer: "Thank you. We will email you the link to leave a review." Never paste a link in a reply.',
    owner: 'Pressing Request Review.',
  }),
]);

/** The playbook entry for a key. */
export function playbookEntry(key) {
  return CASE_PLAYBOOK.find((entry) => entry.key === key) || null;
}

const NEVER_CLOSE_TYPES = new Set(['damage', 'quality', 'payment', 'dispute', 'safety', 'no_show']);

/** A case the message guard opened for a blocked contact share. */
export function isContactShareCase(operationCase) {
  const c = operationCase || {};
  return /^relay-contact:/.test(String(c.source_ref || '')) || c.metadata?.guard === 'relay_contact';
}

/**
 * The scenario code can tell from the records, or null. Only what the records
 * prove: the AI reads the whole playbook and decides the rest.
 */
export function caseScenario({ operationCase, booking = null, payoutEvents = [] } = {}) {
  const c = operationCase || {};
  if (isContactShareCase(c)) return 'contact_sharing';
  if (booking?.is_test_booking === true) return 'test_booking';
  if (NEVER_CLOSE_TYPES.has(c.case_type) || ['high', 'critical'].includes(c.severity)) return 'owner_only';
  if (booking && (isPayoutPaused(booking) || payoutEvents.length)) return 'complaint_pay_hold';
  if (!c.booking_id && ['contact_form', 'system'].includes(c.source) && c.created_by_type !== 'owner') return 'lead';
  if (c.source === 'easer_report' || c.created_by_type === 'easer') return 'easer_job_question';
  return null;
}

const MONEY_WORDS = [
  'Money words (say exactly what the booking shows):',
  '- Customer charged: the payment is captured. A hold on the card is not a charge.',
  '- Easer paid: the Easer pay is paid or transferred. Nothing is owed to them on that booking; never call it due or owed.',
  '- Owed and waiting: the Easer pay is pending, in the payout queue. Live Ops tracks it.',
  '- On hold: the owner paused the Easer pay (or a dispute, damage review or payout review holds it). It is not paid until that ends.',
  '- Read these from the "customer_payment" and "easer_pay" lines of get_booking, never from an old timeline entry such as "Easer due".',
];

const COPY_RULES = [
  'How we write to a customer or an Easer:',
  '- As the business: "we", never "I", never a person\'s name as the sender. No emojis.',
  '- Say what happened and the one next step. Never explain why a rule exists.',
  '- No internal words: no status codes, no payout queue, no payment processor, no column names.',
  '- Never promise money, a refund, a credit, a time or an outcome the records do not show.',
];

/** The whole playbook, for the case reviewer's task. */
export function casePlaybookText() {
  const scenarios = CASE_PLAYBOOK.map((entry) => [
    `## ${entry.name} [${entry.key}]`,
    `Recognize: ${entry.recognize}`,
    `Done when: ${entry.done}`,
    `We do: ${entry.weDo}`,
    `We say: ${entry.weSay}`,
    `Always the owner's call: ${entry.owner}`,
  ].join('\n'));
  return ['How AssembleAtEase handles cases (the company playbook):', '', ...scenarios, '', ...MONEY_WORDS, '', ...COPY_RULES].join('\n');
}

/** The short version for the message assistant's system prompt. */
export function playbookSummaryLines() {
  return [
    'How we handle things:',
    '- An Easer asking about a job gets the facts from the booking: address, time, items, return visit. They reach us through the job messages or Contact Support.',
    '- A customer complaint about the work, a hold on an Easer\'s pay, damage, safety, refunds and disputes are always the team\'s call. Say we are looking into it and will reply here.',
    '- An Easer who tries to share a phone number, email or payment app with a customer is never answered by you: the team decides.',
    '- A quote or service request gets the price and how to book; a reply with a price waits for the team.',
    '- A review link is sent by email from the booking; a reply never carries a link.',
    '- Customer charged means the payment is captured; an Easer is paid only when their pay shows paid or transferred.',
  ];
}
