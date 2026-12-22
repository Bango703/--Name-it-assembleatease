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
 * driver's license, ID card or passport, captured live with the device camera
 * (require_live_capture), and a matching selfie (require_matching_selfie). No ID
 * number is asked. The time is measured: 14 verified checks since Sep 1 took a
 * median of 2.9 minutes, 12 of 14 under 5. The processor is never named.
 */

export const IDENTITY_BUTTON_LABEL = 'Verify my ID';
export const IDENTITY_NEEDS_SENTENCE = "You need your driver's license, state ID or passport (not expired) and a phone with a camera.";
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

/** "This link works until Thursday, Dec 24 at 5:17 AM Central." or '' when unknown. */
export function identityLinkExpiryLine(expiresAt) {
  const expiry = identityLinkExpiry(expiresAt);
  return expiry ? `This link works until ${expiry.day} at ${expiry.time} Central.` : '';
}

/**
 * Why a finished check must be tried again, in the applicant's words, from
 * Stripe's last_error.code (Stripe's own reason text is never shown). The codes
 * are Stripe's documented enum for a VerificationSession.
 */
const RETRY_REASONS = Object.freeze({
  abandoned: 'The check was not finished.',
  document_expired: 'Your ID has expired. Use one that has not expired.',
  document_type_not_supported: "Use a driver's license, state ID or passport.",
  document_unverified_other: "We couldn't read your ID. Take the photo again in good light with the whole ID in view.",
  selfie_document_missing_photo: "We couldn't read your ID. Take the photo again in good light with the whole ID in view.",
  selfie_face_mismatch: "Your selfie didn't match your ID photo. Try again in good light, without a hat or sunglasses.",
  selfie_unverified_other: "Your selfie didn't match your ID photo. Try again in good light, without a hat or sunglasses.",
  device_not_supported: 'Use a phone with a camera and allow camera access.',
  consent_declined: 'You chose not to continue the check.',
});
export const IDENTITY_RETRY_FALLBACK = 'The check could not be completed.';

export function identityRetryReason(code) {
  return RETRY_REASONS[String(code || '').trim()] || IDENTITY_RETRY_FALLBACK;
}

/**
 * The owner's words for each stage (api/_identity-followup.js identityFollowupStage).
 * label: the badge on the Easers list. sentence: the owner email line.
 * A raw stage code never reaches the owner (Article 16).
 */
export const IDENTITY_STAGE_OWNER_WORDS = Object.freeze({
  not_started: { label: 'Not started', sentence: 'Has not opened the ID check.' },
  started_not_finished: { label: 'Started, not finished', sentence: 'Started the ID check and stopped.' },
  check_failed: { label: 'Check did not pass', sentence: 'Finished the ID check, but it did not pass.' },
  in_review: { label: 'Checking', sentence: 'The ID check is still being reviewed.' },
  held_for_review: { label: 'Held for your review', sentence: 'Passed the ID check, but the ID does not establish the account holder. Correct the account name and use Mark ID Verified, or reject.' },
  verified_unrecorded: { label: 'Passed, not recorded', sentence: 'The ID check passed, but the profile does not show it yet.' },
  verified: { label: 'Verified', sentence: 'ID verified.' },
  unknown: { label: 'Could not be read', sentence: 'The ID check could not be read just now.' },
});

export function identityStageOwnerWords(stage) {
  return IDENTITY_STAGE_OWNER_WORDS[stage] || IDENTITY_STAGE_OWNER_WORDS.unknown;
}

/** The sky-blue button every applicant email uses (seat 13: #00BFFF fill, ink text). */
export function identityButtonHtml(url, esc, label = IDENTITY_BUTTON_LABEL) {
  return `<table cellpadding="0" cellspacing="0" style="margin:0 0 18px"><tr><td style="background:#00BFFF;border-radius:8px">
      <a href="${esc(url)}" style="display:inline-block;padding:13px 28px;color:#001f2b;font-size:14px;font-weight:800;text-decoration:none;border-radius:8px">${esc(label)}</a>
    </td></tr></table>`;
}
