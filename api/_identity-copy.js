/**
 * The words for the applicant ID step, in one place (owner, 2026-12-21: the
 * application email's button was the only way in, its expiry was "time-limited",
 * it named the processor, and it never said what the applicant needs).
 *
 * Every email, text and page that asks an applicant to verify their ID reads
 * these: the application email (api/assembler/apply.js), the reminders
 * (api/_identity-followup.js), a replaced link (api/assembler/verification-link.js,
 * api/owner/resend-easer-onboarding.js), a check that must be tried again
 * (api/_identity-outcome.js) and the owner's words for where an applicant stands.
 *
 * What the applicant needs is what the Stripe Identity session asks for
 * (api/_assembler-onboarding.js createIdentityVerificationSession): a
 * driver's license, government ID card or passport (allowed_types
 * driving_license, id_card, passport), captured live with the device camera
 * (require_live_capture), and a matching selfie (require_matching_selfie). No ID
 * number is asked. The time is measured: 14 verified checks since Sep 1 took a
 * median of 2.9 minutes, 12 of 14 under 5. The processor is never named.
 */

export const IDENTITY_BUTTON_LABEL = 'Verify my ID';
export const IDENTITY_NEEDS_SENTENCE = "You need your driver's license, government ID card or passport (not expired) and a phone with a camera.";
export const IDENTITY_STEPS_SENTENCE = 'You take a photo of your ID and a selfie.';
export const IDENTITY_TIME_SENTENCE = 'It takes about 5 minutes.';

/** "You need ... a phone with a camera. You take a photo of your ID and a selfie. It takes about 5 minutes." */
export function identityNeedsLine({ steps = true } = {}) {
  return [IDENTITY_NEEDS_SENTENCE, steps ? IDENTITY_STEPS_SENTENCE : '', IDENTITY_TIME_SENTENCE].filter(Boolean).join(' ');
}

const CENTRAL = 'America/Chicago';

/**
 * When a link stops working, in Central time: { day: 'Thursday, Dec 24', time: '5:17 AM' },
 * or null when the moment is unknown (then no expiry is stated at all).
 */
export function identityLinkExpiry(expiresAt) {
  const ms = expiresAt instanceof Date ? expiresAt.getTime() : Date.parse(expiresAt || '');
  if (!Number.isFinite(ms)) return null;
  const at = new Date(ms);
  const day = new Intl.DateTimeFormat('en-US', { timeZone: CENTRAL, weekday: 'long', month: 'short', day: 'numeric' }).format(at);
  const time = new Intl.DateTimeFormat('en-US', { timeZone: CENTRAL, hour: 'numeric', minute: '2-digit' }).format(at);
  return { day, time };
}

/**
 * "This link works until Thursday, Dec 24 at 5:17 AM Central." or '' when unknown.
 * subject names the link for a reader who is not looking at it (the owner's
 * toast after a resend: "The link works until ...").
 */
export function identityLinkExpiryLine(expiresAt, { subject = 'This link' } = {}) {
  const expiry = identityLinkExpiry(expiresAt);
  return expiry ? `${subject} works until ${expiry.day} at ${expiry.time} Central.` : '';
}

/** Easers must be this old. The age rule (api/_identity-outcome.js identityDocumentCheck) and the words both read it. */
export const MINIMUM_EASER_AGE = 18;
export const IDENTITY_AGE_SENTENCE = `Easers must be ${MINIMUM_EASER_AGE} or older.`;

/**
 * Why a finished check must be tried again, in the applicant's words, from
 * Stripe's last_error.code (Stripe's own reason text is never shown). Every code
 * in Stripe's enum (stripe SDK Identity VerificationSession LastError.Code) is
 * either here or in IDENTITY_NOT_ASKED_CODES; scripts/test-applicant-id-step.mjs
 * reads the installed SDK and fails on a code that is in neither.
 */
const RETRY_REASONS = Object.freeze({
  abandoned: 'The check was not finished.',
  document_expired: 'Your ID has expired. Use one that has not expired.',
  document_type_not_supported: "Use a driver's license, government ID card or passport.",
  document_unverified_other: "We couldn't read your ID. Take the photo again in good light with the whole ID in view.",
  country_not_supported: "This ID can't be used. Use a U.S. driver's license, state ID or passport.",
  selfie_document_missing_photo: "We couldn't read your ID. Take the photo again in good light with the whole ID in view.",
  selfie_face_mismatch: "Your selfie didn't match your ID photo. Try again in good light, without a hat or sunglasses.",
  selfie_unverified_other: "Your selfie didn't match your ID photo. Try again in good light, without a hat or sunglasses.",
  selfie_manipulated: "We couldn't check your selfie. Take it again in good light, facing the camera.",
  device_not_supported: 'Use a phone with a camera and allow camera access.',
  consent_declined: 'You chose not to continue the check.',
  under_supported_age: IDENTITY_AGE_SENTENCE,
});
export const IDENTITY_RETRY_FALLBACK = 'The check could not be completed.';

/**
 * Codes for checks our session never asks for (email, phone, ID number): they
 * cannot occur on a document check, and get the fallback sentence if they do.
 */
export const IDENTITY_NOT_ASKED_CODES = Object.freeze([
  'email_unverified_other', 'email_verification_declined',
  'id_number_insufficient_document_data', 'id_number_mismatch', 'id_number_unverified_other',
  'phone_unverified_other', 'phone_verification_declined',
]);

/**
 * Codes a new check cannot change: Stripe does not verify anyone under the age
 * of majority. Such a check is final (stage under_age): no button, no
 * reminders, and no new check may start (api/_assembler-onboarding.js).
 */
export const IDENTITY_FINAL_CODES = Object.freeze(['under_supported_age']);

export function isFinalIdentityCode(code) {
  return IDENTITY_FINAL_CODES.includes(String(code || '').trim());
}

/** The codes RETRY_REASONS words (for the guard). */
export const IDENTITY_WORDED_CODES = Object.freeze(Object.keys(RETRY_REASONS));

export function identityRetryReason(code) {
  return RETRY_REASONS[String(code || '').trim()] || IDENTITY_RETRY_FALLBACK;
}

/**
 * The owner's words for each stage (api/_identity-followup.js identityFollowupStage).
 * label: the badge on the Easers list. sentence: the owner email line.
 * A raw stage code never reaches the owner (Article 16). A held check gets its
 * words from identityHoldOwnerWords, by the reason it is held.
 */
export const IDENTITY_STAGE_OWNER_WORDS = Object.freeze({
  not_started: { label: 'Not started', sentence: 'Has not opened the ID check.' },
  started_not_finished: { label: 'Started, not finished', sentence: 'Started the ID check and stopped.' },
  check_failed: { label: 'Check did not pass', sentence: 'Finished the ID check, but it did not pass.' },
  under_age: { label: 'Under age', sentence: 'The ID check did not pass: Stripe read the ID as under the age of majority.', action: 'Reject the application.' },
  in_review: { label: 'Checking', sentence: 'The ID check is still being reviewed.' },
  held_for_review: { label: 'Held for your review', sentence: 'Passed the ID check, but it is held for your review.' },
  verified_unrecorded: { label: 'Passed, not recorded', sentence: 'The ID check passed, but the profile does not show it yet.' },
  verified: { label: 'Verified', sentence: 'ID verified.' },
  unknown: { label: 'Could not be read', sentence: 'The ID check could not be read just now.' },
});

export function identityStageOwnerWords(stage) {
  return IDENTITY_STAGE_OWNER_WORDS[stage] || IDENTITY_STAGE_OWNER_WORDS.unknown;
}

/** The owner's button that sets the account name to the legal name on the ID and runs the check again (api/_identity-recheck.js). */
export const USE_ID_NAME_LABEL = 'Use the name on the ID';

/**
 * The owner's words for a check that passed but is held, by the reason the
 * account-holder rule gave (api/_identity-outcome.js identityDocumentCheck):
 * fact (what the rule found) and action (what the owner does). Mark ID
 * Verified is offered only where the person may be the account holder: never
 * for an ID under the minimum age. name_now_matches: the account name was
 * corrected after the hold and the same rule now passes; the daily re-check
 * (api/cron/identity-followup.js) records it. A reason that could not be read
 * gets neutral words, never a guessed one.
 */
const IDENTITY_HOLD_OWNER_WORDS = Object.freeze({
  name_mismatch: {
    fact: 'The name on the ID does not match the account name.',
    action: `If it is the same person, press ${USE_ID_NAME_LABEL}: the account name becomes the legal name on the ID and the check runs again. If not, reject the application.`,
  },
  name_unreadable: {
    fact: 'The name on the ID could not be read.',
    action: 'Compare the ID photo with the legal name the applicant replies with. If they match, use Mark ID Verified. If not, reject the application.',
  },
  name_now_matches: {
    fact: 'The account name now matches the name on the ID.',
    action: `The daily ID re-check marks it verified and emails the Easer. To finish it now, press ${USE_ID_NAME_LABEL}.`,
  },
  under_minimum_age: {
    fact: `The date of birth on the ID is under ${MINIMUM_EASER_AGE}.`,
    action: 'Reject the application.',
  },
});

/** Hold reasons the owner can settle with Use the name on the ID: the ID's name was read. */
export const USE_ID_NAME_REASONS = Object.freeze(['name_mismatch', 'name_now_matches']);
const IDENTITY_HOLD_UNKNOWN_WORDS = Object.freeze({
  fact: 'Why it is held could not be read just now.',
  action: 'Look at the ID check before you decide.',
});

/** { reason, fact, action, sentence } for a held check; reason null when unknown. */
export function identityHoldOwnerWords(reason) {
  const known = IDENTITY_HOLD_OWNER_WORDS[reason];
  const words = known || IDENTITY_HOLD_UNKNOWN_WORDS;
  return {
    reason: known ? reason : null,
    fact: words.fact,
    action: words.action,
    sentence: `${IDENTITY_STAGE_OWNER_WORDS.held_for_review.sentence} ${words.fact}`,
  };
}

/** The sky-blue button every applicant email uses (seat 13: #00BFFF fill, ink text). */
export function identityButtonHtml(url, esc, label = IDENTITY_BUTTON_LABEL) {
  return `<table align="center" cellpadding="0" cellspacing="0" style="margin:0 auto 18px"><tr><td style="background:#00BFFF;border-radius:8px">
      <a href="${esc(url)}" style="display:inline-block;padding:13px 28px;color:#001f2b;font-size:14px;font-weight:800;text-decoration:none;border-radius:8px">${esc(label)}</a>
    </td></tr></table>`;
}
