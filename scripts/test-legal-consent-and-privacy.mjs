import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  CUSTOMER_TERMS_VERSION,
  PRIVACY_NOTICE_VERSION,
  buildCustomerConsentRecord,
  validateCustomerLegalConsent,
  EARLIER_CUSTOMER_TERMS_VERSIONS,
  EARLIER_PRIVACY_NOTICE_VERSIONS,
} from '../api/_legal-consent.js';
import { CONTRACTOR_AGREEMENT_VERSION } from '../api/_assembler-onboarding.js';

const ROOT = process.cwd();
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

assert.equal(validateCustomerLegalConsent({}).code, 'TERMS_ACCEPTANCE_REQUIRED');
// An update never stops a booking (owner, 2026-11-30): an earlier version is
// booked and recorded as the version the customer saw; a missing or unknown one
// records the version live at that moment.
const earlier = validateCustomerLegalConsent({ termsAccepted: true, termsVersion: '2026-11-26-ai-replies-v1', privacyNoticeVersion: '2026-11-26-ai-replies-v1' });
assert.deepEqual(earlier, { ok: true, termsVersion: '2026-11-26-ai-replies-v1', privacyNoticeVersion: '2026-11-26-ai-replies-v1' });
const unknown = validateCustomerLegalConsent({ termsAccepted: true, termsVersion: 'stale' });
assert.deepEqual(unknown, { ok: true, termsVersion: CUSTOMER_TERMS_VERSION, privacyNoticeVersion: PRIVACY_NOTICE_VERSION });
assert.equal(buildCustomerConsentRecord({ headers: {} }, 'web_book_button_notice', earlier).customer_terms_version, '2026-11-26-ai-replies-v1', 'the record keeps the version they saw');
assert.equal(buildCustomerConsentRecord({ headers: {} }, 'web_book_button_notice').customer_terms_version, CUSTOMER_TERMS_VERSION);
assert.ok(!EARLIER_CUSTOMER_TERMS_VERSIONS.includes(CUSTOMER_TERMS_VERSION) && !EARLIER_PRIVACY_NOTICE_VERSIONS.includes(PRIVACY_NOTICE_VERSION), 'the live version is not in the earlier list');
assert.equal(EARLIER_CUSTOMER_TERMS_VERSIONS.length, new Set(EARLIER_CUSTOMER_TERMS_VERSIONS).size);
for (const rel of ['api/booking.js', 'api/booking/payment-recovery.js', 'api/owner/create-booking.js', 'api/_legal-consent.js']) {
  assert.doesNotMatch(read(rel), /LEGAL_VERSION_CHANGED/, `${rel}: a version change never refuses a booking`);
}
assert.match(read('api/booking.js'), /buildCustomerConsentRecord\(req, consentMethod, legalConsent\)/, 'the booking records the version accepted');
assert.equal(validateCustomerLegalConsent({
  termsAccepted: true,
  termsVersion: CUSTOMER_TERMS_VERSION,
  privacyNoticeVersion: PRIVACY_NOTICE_VERSION,
}).ok, true);
// Both documents are versioned together, and the version carries the date the
// documents themselves display. Hardcoding the literal here is how the
// agreement-version assertion went stale and left the launch gate red, so this
// checks the constant against what the published pages actually say: edit
// terms.html or privacy.html without versioning the change and this fails.
assert.equal(
  CUSTOMER_TERMS_VERSION,
  PRIVACY_NOTICE_VERSION,
  'Terms and Privacy are versioned together',
);
assert.match(
  CUSTOMER_TERMS_VERSION,
  /^\d{4}-\d{2}-\d{2}-[a-z0-9-]+$/,
  'Legal version must be <YYYY-MM-DD>-<slug>',
);
const legalVersionDate = CUSTOMER_TERMS_VERSION.slice(0, 10);
const monthNames = ['January','February','March','April','May','June','July','August','September','October','November','December'];
for (const [name, doc] of [
  ['terms.html', read('terms.html')],
  ['privacy.html', read('privacy.html')],
]) {
  const shown = doc.match(/Last updated: ([A-Z][a-z]+) (\d{1,2}), (\d{4})/);
  assert.ok(shown, `${name} must display a Last updated date`);
  const [, monthName, day, year] = shown;
  const month = String(monthNames.indexOf(monthName) + 1).padStart(2, "0");
  assert.equal(
    `${year}-${month}-${String(day).padStart(2, "0")}`,
    legalVersionDate,
    `${name} shows ${monthName} ${day}, ${year} but the legal version is ${CUSTOMER_TERMS_VERSION}`,
  );
}

const record = buildCustomerConsentRecord({
  headers: { 'x-forwarded-for': '203.0.113.8, 10.0.0.1', 'user-agent': 'Legal test browser' },
}, 'online_checkout_checkbox');
assert.equal(record.customer_terms_version, CUSTOMER_TERMS_VERSION);
assert.equal(record.customer_privacy_notice_version, PRIVACY_NOTICE_VERSION);
assert.equal(record.customer_terms_acceptance_method, 'online_checkout_checkbox');
assert.match(record.customer_terms_acceptance_ip_hash, /^[a-f0-9]{64}$/);
assert.ok(!JSON.stringify(record).includes('203.0.113.8'), 'Raw IP must not be stored in consent evidence');

const bookingApi = read('api/booking.js');
assert.match(bookingApi, /validateCustomerLegalConsent/);
assert.match(bookingApi, /\.\.\.buildCustomerConsentRecord\(req, consentMethod, legalConsent\)/, 'the consent record says how the customer agreed (2026-10-15) and which version');
assert.match(bookingApi, /LEGAL_CONSENT_MIGRATION_REQUIRED/);
const bookingPage = read('book.html');
assert.match(bookingPage, /fetch\('\/api\/legal-config'/);
// Booking is the agreement, stated beside the button (owner, 2026-10-15).
assert.match(bookingPage, /termsAccepted: true,\s*termsConsentMethod: 'web_book_button_notice'/);
assert.match(bookingPage, /privacyNoticeVersion: legalConfig\.privacyNoticeVersion/);
assert.match(bookingPage, /id="s4-phone"[\s\S]{0,2000}id="s4-sms-consent"/, 'SMS consent must appear directly after the booking phone field');
assert.match(bookingPage, /<input type="checkbox" id="s4-sms-consent"(?![^>]*\bchecked\b)[^>]*>/, 'SMS consent must be unchecked by default');
assert.match(bookingPage, /Optional: Text me appointment and service updates/);
assert.match(bookingPage, /Consent is not a condition of purchase/);
assert.match(bookingPage, /\/terms#sms-terms/);

const customerTerms = read('terms.html');
assert.match(customerTerms, /id="sms-terms"/);
assert.match(customerTerms, /replying <strong>STOP<\/strong>/);
assert.match(customerTerms, /Reply <strong>HELP<\/strong>/);
const privacyNotice = read('privacy.html');
assert.match(privacyNotice, /We do not sell or share mobile phone numbers, SMS opt-in data, or SMS consent/);

const ownerApi = read('api/owner/create-booking.js');
assert.match(ownerApi, /owner_attested_customer_agreement/);
assert.match(ownerApi, /validateCustomerLegalConsent/);
assert.match(ownerApi, /Review and track booking/);
const ownerPage = read('owner/index.html');
assert.match(ownerPage, /id="ocb-customer-terms"/);
assert.match(ownerPage, /customerTermsAcceptedByOwner/);

const migration = read('api/migrations/065_customer_legal_consent.sql');
for (const column of [
  'customer_terms_version',
  'customer_terms_accepted_at',
  'customer_terms_acceptance_method',
  'customer_privacy_notice_version',
  'customer_terms_acceptance_ip_hash',
  'customer_terms_acceptance_user_agent',
]) assert.ok(migration.includes(column), `Migration missing ${column}`);
assert.doesNotMatch(migration, /UPDATE\s+public\.bookings/i, 'Historical bookings must not be backfilled as accepted');
assert.match(migration, /VALUES \(65, 'customer_legal_consent'\)/);

// The required agreement version has exactly one source: the row migration 090
// publishes in agreement_versions. This assertion used to hardcode a literal,
// and when the agreement was bumped to '2026-08-28' the constant moved but this
// test did not - leaving test:launch red on main for a reason unrelated to
// whatever was being shipped. Derive it instead so the two cannot drift.
// The newest migration that publishes an easer_agreement is the one in force
// (090 published 2026-08-28; 113 published 2026-10-18).
const publishing = readdirSync(new URL('../api/migrations/', import.meta.url))
  .filter(f => /^\d{3}_.*\.sql$/.test(f)).sort()
  .map(f => ({ f, v: read(`api/migrations/${f}`).match(/\('easer_agreement',\s*'(\d{4}-\d{2}-\d{2})',\s*'published'/)?.[1] }))
  .filter(x => x.v);
const publishedAgreementVersion = publishing.at(-1)?.v;
assert.ok(publishedAgreementVersion, 'A migration must publish an easer_agreement version');
assert.equal(
  CONTRACTOR_AGREEMENT_VERSION,
  publishedAgreementVersion,
  `CONTRACTOR_AGREEMENT_VERSION must match the version ${publishing.at(-1)?.f} publishes`,
);
// What a migration publishes is the exact agreement file: its stored hash is
// the SHA-256 of assembler/contractor-agreement.html.
{
  const { createHash } = await import('node:crypto');
  const latest = read(`api/migrations/${publishing.at(-1).f}`);
  const stored = latest.replace(/\r\n/g, '\n').match(/^\s*'([0-9a-f]{64})',$/m)?.[1];
  const embeddedAgreement = latest.match(/\$agreement_[a-zA-Z0-9_]+\$([\s\S]*?)\$agreement_[a-zA-Z0-9_]+\$/)?.[1];
  assert.ok(stored, 'the publishing migration stores the agreement hash');
  assert.ok(embeddedAgreement, 'the publishing migration stores the agreement content');
  assert.equal(
    embeddedAgreement.replace(/\r\n/g, '\n'),
    read('assembler/contractor-agreement.html').replace(/\r\n/g, '\n'),
    'the published agreement content must exactly match the agreement file',
  );
  {
    const fileHash = createHash('sha256').update(read('assembler/contractor-agreement.html').replace(/\r\n/g, '\n'), 'utf8').digest('hex');
    assert.equal(stored, fileHash, 'the published agreement hash must be the hash of the agreement file; edit the agreement only with a new version');
  }
}
const agreementMigration = read('api/migrations/066_contractor_agreement_2026_08_16.sql');
assert.match(agreementMigration, /migration_number = 65/);
for (const functionName of [
  'guard_easer_current_agreement_online',
  'guard_booking_easer_closure_assignment',
  'guard_dispatch_offer_easer_readiness',
]) assert.ok(agreementMigration.includes(functionName), `Agreement migration missing ${functionName}`);
assert.match(agreementMigration, /v_new_version CONSTANT TEXT := '2026-08-16'/);
assert.match(agreementMigration, /DISABLE TRIGGER profiles_guard_self_update/);
assert.match(agreementMigration, /ENABLE TRIGGER profiles_guard_self_update/);
assert.match(agreementMigration, /SET is_available = FALSE/);
assert.doesNotMatch(agreementMigration, /application_status\s*=/);
assert.doesNotMatch(agreementMigration, /status\s*=/);

const terms = read('terms.html');
assert.match(terms, /does not calculate a partial service charge for unfinished work/);
assert.doesNotMatch(terms, /you are charged only for the work that was completed/);
assert.match(terms, /AAA\) Consumer Arbitration Rules/);
assert.doesNotMatch(terms, /AAA\) Commercial Arbitration Rules/);
assert.match(terms, /Nothing in these Terms limits a lawful right to dispute a card transaction/);
assert.match(terms, /provide a separate disclosure and obtain the required written authorization/);
assert.match(terms, /Identity verification is not a representation that a full background check has been completed/);
assert.match(terms, /AssembleCash is promotional future-booking credit/);
assert.match(terms, /Direct, On-Site, and Partial Payments/);
assert.match(terms, /eligible individual small-claims action/);

const contractorAgreement = read('assembler/contractor-agreement.html');
assert.match(contractorAgreement, /Identity Verification and Background Requirements/);
assert.match(contractorAgreement, /This Agreement gives notice that screening may be required/);
assert.match(contractorAgreement, /standalone disclosure or authorization required by the Fair Credit Reporting Act/);
assert.match(contractorAgreement, /already earned compensation is not forfeited/);
assert.match(contractorAgreement, /active Texas coverage areas/);
assert.doesNotMatch(contractorAgreement, /Launch services are performed only at customer addresses inside the active Austin/);
assert.match(contractorAgreement, /effective on the date of electronic acceptance through the Easer application or a required account-update process/);
assert.match(contractorAgreement, /By electronically accepting this Agreement through the Easer application or a required account-update process/);
{
  // The date shown is the version in force (api/_agreement-standing.js).
  const [y, m, d] = CONTRACTOR_AGREEMENT_VERSION.split('-').map(Number);
  assert.ok(contractorAgreement.includes(`Last updated: ${monthNames[m - 1]} ${d}, ${y}.`),
    `the contractor agreement must show Last updated for ${CONTRACTOR_AGREEMENT_VERSION}`);
}
assert.match(contractorAgreement, /Services offered through the Platform do not include connecting, extending, or altering line-voltage electrical wiring, gas lines, plumbing, structural elements, or any work that requires a building permit\./);
assert.doesNotMatch(contractorAgreement, /unless the booking expressly includes that work/);
assert.match(contractorAgreement, /The Platform does not calculate or record separate Contractor Earnings for an incomplete booking/);
assert.doesNotMatch(contractorAgreement, /will determine the share of the job&rsquo;s Contractor Earnings/);
assert.match(read('assembler/apply.html'), /Identity verification is required and is not a full criminal background check/);

const privacy = read('privacy.html');
for (const required of [
  'Anthropic',
  'Google Ads conversion measurement',
  'HubSpot',
  'Global Privacy Control',
  'Texas Privacy Appeal',
  'facial identifiers',
  'generally up to 30 days',
  'at least four years',
]) assert.ok(privacy.includes(required), `Privacy Notice missing ${required}`);

// Location on the way to a job (owner, 2026-12-22). The notice says what the
// code does, and each promise is read back from the code that keeps it.
{
  const enRoute = await import('../api/_en-route-location.js');
  for (const required of [
    'never a route or location history',
    'never your location',
    'two hours after you tell us you are on the way',
    'never used to rate or rank Easers',
    'Location is never collected when you are not on the way to a job',
    '<strong>Maps and routing</strong>',
    '<h3>Customers on a booking</h3>',
    '<strong>Easer location:</strong>',
  ]) assert.ok(privacy.includes(required), `Privacy Notice missing: ${required}`);
  assert.ok(!privacy.includes('Location is collected only at that moment, never continuously'),
    'the check-in-only sentence would contradict the sharing paragraph next to it');
  // "two hours after you tell us you are on the way": the cap, counted from On the way.
  assert.equal(enRoute.EN_ROUTE_SHARE_MAX_MS, 2 * 60 * 60 * 1000, 'the notice promises two hours; change both together');
  const onTheWay = '2026-12-22T15:00:00.000Z';
  const booking = { id: 'b', status: 'en_route', assembler_id: 'e', en_route_at: onTheWay };
  const row = { booking_id: 'b', easer_id: 'e', en_route_at: onTheWay, ended_at: null, lat: 30.3, lng: -97.7, recorded_at: onTheWay };
  const at = (ms) => Date.parse(onTheWay) + ms;
  // A phone still sending: its latest point a minute old (a share quiet for 15 minutes ends sooner).
  const sending = { ...row, recorded_at: new Date(at(enRoute.EN_ROUTE_SHARE_MAX_MS - 60000)).toISOString() };
  assert.ok(enRoute.enRouteLocationVerdict(booking, sending, at(enRoute.EN_ROUTE_SHARE_MAX_MS - 1000)), 'shared until the two hours');
  assert.equal(enRoute.enRouteLocationVerdict(booking, sending, at(enRoute.EN_ROUTE_SHARE_MAX_MS)), null, 'and never after');
  // "Sharing stops when you mark yourself arrived, when the job is cancelled or
  // moved to another Easer, when the job is no longer marked on the way, when
  // you turn sharing off": each is an end the code records.
  for (const reason of ['arrived', 'cancelled', 'reassigned', 'status_changed', 'consent_withdrawn', 'time_limit']) {
    assert.ok(enRoute.EN_ROUTE_END_REASONS.includes(reason), `the notice promises sharing stops on ${reason}`);
  }
  assert.equal(enRoute.classifyEnRouteEnd({ ...booking, status: 'arrived' }, row, at(60000)), 'arrived');
  assert.equal(enRoute.classifyEnRouteEnd({ ...booking, status: 'cancelled' }, row, at(60000)), 'cancelled');
  assert.equal(enRoute.classifyEnRouteEnd({ ...booking, assembler_id: 'other' }, row, at(60000)), 'reassigned');
  assert.equal(enRoute.classifyEnRouteEnd({ ...booking, status: 'confirmed' }, row, at(60000)), 'status_changed');
  // "and your position is then deleted": an ended share holds no point.
  const sql = read('api/migrations/148_en_route_location_sharing.sql');
  assert.match(sql, /ended_no_point_check CHECK \(ended_at IS NULL OR \(lat IS NULL AND lng IS NULL AND token_hash IS NULL\)\)/);
  assert.match(sql, /booking_id\s+UUID PRIMARY KEY/, 'one row per booking: only the most recent position, never a route');
  // "the customer sees only an estimate of how many minutes away you are":
  // the customer's words are minutes, never a place.
  const { arrivalEstimateText } = await import('../api/booking/_customer-status.js');
  assert.equal(arrivalEstimateText(14), 'About 15 minutes away.');
  // Optional and versioned: a choice made under an older notice is asked again.
  assert.equal(enRoute.enRouteConsentChoice({ en_route_location_consent_at: onTheWay, en_route_location_consent_version: 'older' }), 'undecided');
  assert.equal(enRoute.enRouteConsentChoice(null), 'undecided', 'nobody shares without saying yes');
  // The notice that describes it is pinned, not the newest Terms: a later,
  // unrelated Terms or Privacy change must never ask every Easer again.
  assert.ok([PRIVACY_NOTICE_VERSION, ...EARLIER_PRIVACY_NOTICE_VERSIONS].includes(enRoute.EN_ROUTE_DISCLOSURE_NOTICE_VERSION),
    'the Privacy Notice that describes sharing on the way has shipped and stays an accepted version');
  assert.ok(enRoute.EN_ROUTE_CONSENT_VERSION.includes(enRoute.EN_ROUTE_DISCLOSURE_NOTICE_VERSION.slice(0, 10)),
    'the Easer consent version and the notice describing it shipped together');
}

const cookies = read('assets/js/cookie-consent.js');
assert.match(cookies, /navigator\.globalPrivacyControl === true/);
assert.match(cookies, /ad_personalization: 'denied'/);
assert.match(cookies, /window\.openCookiePreferences/);
assert.match(cookies, /function initConsent\(\) \{[\s\S]*updateBannerCopy\(\)/);
assert.match(cookies, /cookieConsentBound/);

const chatApi = read('api/chat.js');
assert.match(chatApi, /SITE_CHAT_RETENTION_DAYS = 30/);
assert.match(chatApi, /\.delete\(\)[\s\S]*SITE_CHAT_EVENT_USER/);
assert.match(read('index.html'), /Messages are processed by our AI provider/);

const ignoredDirs = new Set(['.git', 'node_modules', 'tmp']);
const htmlFiles = [];
function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (ignoredDirs.has(name)) continue;
    const path = join(dir, name);
    const stats = statSync(path);
    if (stats.isDirectory()) walk(path);
    else if (name.endsWith('.html')) htmlFiles.push(path);
  }
}
walk(ROOT);
const directHubspot = htmlFiles
  .filter((path) => /id=["']hs-script-loader["']/i.test(readFileSync(path, 'utf8')))
  .map((path) => relative(ROOT, path));
assert.deepEqual(directHubspot, [], `HubSpot must load only after consent; direct loaders remain: ${directHubspot.join(', ')}`);

console.log('PASS legal consent, privacy, identity/background, AI, cookie, and direct-booking checks');
