import crypto from 'crypto';

export const CUSTOMER_TERMS_VERSION = '2026-12-24-priced-by-size-v1';
export const PRIVACY_NOTICE_VERSION = '2026-12-24-priced-by-size-v1';

// Every earlier version, oldest first. An update to the Terms or Privacy Notice
// never stops a booking (owner, 2026-11-30: "this update shouldnt pause any
// booking, thats not how business work"): a customer who accepted an earlier
// version on a page opened before the update is booked, and the record keeps
// the version they saw. When a version changes, move the old one here.
export const EARLIER_CUSTOMER_TERMS_VERSIONS = Object.freeze([
  '2026-08-16-customer-v2', '2026-08-27-sms-v1', '2026-09-08-ai-voice-v1', '2026-10-15-consent-mode-v1',
  '2026-10-18-easer-responsibility-v1', '2026-10-20-job-photos-v1', '2026-10-24-gift-cards-v1',
  '2026-11-09-private-calls-v1', '2026-11-09-three-numbers-v1', '2026-11-10-amounts-owed-v1',
  '2026-11-22-identity-provider-v1', '2026-11-26-ai-replies-v1', '2026-11-30-ai-research-v1',
  '2026-12-23-en-route-location-v1',
]);
export const EARLIER_PRIVACY_NOTICE_VERSIONS = Object.freeze([
  '2026-08-16-v2', '2026-08-27-sms-v1', '2026-09-08-ai-voice-v1', '2026-10-15-consent-mode-v1',
  '2026-10-18-easer-responsibility-v1', '2026-10-20-job-photos-v1', '2026-10-24-gift-cards-v1',
  '2026-11-09-private-calls-v1', '2026-11-09-three-numbers-v1', '2026-11-10-amounts-owed-v1',
  '2026-11-22-identity-provider-v1', '2026-11-26-ai-replies-v1', '2026-11-30-ai-research-v1',
  '2026-12-23-en-route-location-v1',
]);

/** The version to record: the one the customer saw when we know it, otherwise the one live now. */
function acceptedVersion(value, current, earlier) {
  const version = String(value || '').trim();
  return version === current || earlier.includes(version) ? version : current;
}

function normalizedHeader(value, maxLength = 500) {
  return String(Array.isArray(value) ? value[0] : (value || ''))
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, maxLength) || null;
}

/**
 * The key every consent record hashes an address with (HMAC), so a stored
 * hash cannot be reversed by hashing every IPv4 address. null when no secret
 * is set. Also read by api/_topup-bank-mandate.js (the owner's bank-pull OK).
 */
export function consentHashSecret() {
  return process.env.LEGAL_CONSENT_HASH_SECRET
    || process.env.GUEST_ACCESS_TOKEN_SECRET
    || process.env.OWNER_SESSION_SECRET
    || process.env.STRIPE_WEBHOOK_SECRET
    || process.env.STRIPE_SECRET_KEY
    || null;
}

/**
 * Did the customer agree? Agreement is required; the version is never a reason
 * to refuse a booking. Returns { ok, termsVersion, privacyNoticeVersion }: the
 * versions to record (buildCustomerConsentRecord).
 */
export function validateCustomerLegalConsent(input = {}) {
  if (input.termsAccepted !== true) {
    return { ok: false, status: 400, code: 'TERMS_ACCEPTANCE_REQUIRED', error: 'Review and accept the current Terms before continuing.' };
  }
  return {
    ok: true,
    termsVersion: acceptedVersion(input.termsVersion, CUSTOMER_TERMS_VERSION, EARLIER_CUSTOMER_TERMS_VERSIONS),
    privacyNoticeVersion: acceptedVersion(input.privacyNoticeVersion, PRIVACY_NOTICE_VERSION, EARLIER_PRIVACY_NOTICE_VERSIONS),
  };
}

/**
 * How the customer agreed, as a fixed set. Owner, 2026-10-15: "stop creating
 * friction"; the checkout states that tapping the book button is agreement, with
 * the Terms and Privacy links beside it, instead of a separate checkbox or switch.
 * The record says which one the customer saw.
 */
export const CONSENT_METHODS = Object.freeze([
  'online_checkout_checkbox',
  'web_book_button_notice',
  'app_book_button_notice',
]);

export function normalizeConsentMethod(value) {
  const method = String(value || '');
  return CONSENT_METHODS.includes(method) ? method : 'online_checkout_checkbox';
}

export function buildCustomerConsentRecord(req, method = 'online_checkout_checkbox', accepted = {}) {
  const forwardedFor = normalizedHeader(req?.headers?.['x-forwarded-for'], 300);
  const rawIp = (forwardedFor || normalizedHeader(req?.socket?.remoteAddress, 100) || 'unknown')
    .split(',')[0]
    .trim();
  const secret = consentHashSecret();
  const ipHash = secret
    ? crypto.createHmac('sha256', String(secret)).update(rawIp).digest('hex')
    : crypto.createHash('sha256').update(rawIp).digest('hex');

  return {
    customer_terms_version: accepted.termsVersion || CUSTOMER_TERMS_VERSION,
    customer_terms_accepted_at: new Date().toISOString(),
    customer_terms_acceptance_method: String(method || 'online_checkout_checkbox').slice(0, 80),
    customer_privacy_notice_version: accepted.privacyNoticeVersion || PRIVACY_NOTICE_VERSION,
    customer_terms_acceptance_ip_hash: ipHash,
    customer_terms_acceptance_user_agent: normalizedHeader(req?.headers?.['user-agent'], 500),
  };
}
