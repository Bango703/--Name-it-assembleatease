// The engagement emails as the reader gets them (api/_engagement-builders.js):
// transactional mail carries no unsubscribe, account mail the preference link,
// commercial mail the preference link, a one-click category unsubscribe and
// the RFC 8058 header; every footer carries the LLC and the postal address;
// prices are the catalog's; AssembleCash amounts are the balance rule's. Also
// locks the registry to the notification inventory, the marketing list, the
// activity labels, the retry worker and migration 147. Invented people only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

process.env.UNSUBSCRIBE_SECRET = 'engagement-emails-test-secret';
delete process.env.ENGAGEMENT_EMAILS_ENABLED;

const {
  buildCareCheckIn, buildAssembleCashExpiring, buildSeasonalNote, buildWinBack, pricedRows, bundleRows, proShortName,
  customerItemName, joinItems, careServicesFor, winBackIdeaFor, winBackIdeasFor,
} = await import('../api/_engagement-builders.js');
const { winBackCredit } = await import('../api/_engagement.js');
const { SEASONAL_NOTES, BLOCK_SPECS, resolveBlock, photosInUse } = await import('../api/_engagement-content.js');
const {
  ENGAGEMENT_PROGRAMS, ENGAGEMENT_NOTIFICATION_TYPES, ENGAGEMENT_TEST_TYPE, findProgram,
} = await import('../api/_engagement.js');
const { engagementMessage } = await import('../api/_engagement-run.js');
const { NOT_BUILT_PROGRAMS } = await import('../api/owner/engagement.js');
const { isMarketingNotificationType } = await import('../api/_email.js');
const { catalogItemFor } = await import('../api/_pricing.js');
const { footerPostalAddress, LEGAL_NAME } = await import('../api/_email-layout.js');
const { verifyScopedToken, categoryUnsubscribeScope, EMAIL_PREFERENCES_SCOPE } = await import('../api/_broadcast.js');
const { PREFERENCE_CATEGORIES, PREFERENCE_SOURCES } = await import('../api/_email-preferences.js');
const { findCustomerLanguageViolations, findJustifyingCopy } = await import('../api/_customer-language.js');
const { hardwarePromisesIn } = await import('../api/_quote-agent.js');
const { notificationRetryEligibility } = await import('../api/_notification-retry-eligibility.js');

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const count = (text, needle) => text.split(needle).length - 1;

const dana = { email: 'dana.whitfield@example.net', name: 'Dana Whitfield', firstName: 'Dana' };
const footerCheck = (built, label) => {
  for (const text of [built.renderedHtml, built.text]) {
    assert.ok(text.includes(LEGAL_NAME), `${label}: the LLC`);
    assert.ok(text.includes(footerPostalAddress()), `${label}: the postal address`);
    assert.ok(text.includes('232-5139'), `${label}: the phone number`);
    assert.equal(count(text, 'Best regards'), 1, `${label}: one sign-off`);
    assert.ok(!text.includes('Travis'), `${label}: business voice`);
  }
  assert.deepEqual(findCustomerLanguageViolations(built.text), [], `${label}: customer words`);
  assert.deepEqual(hardwarePromisesIn(built.text), [], `${label}: tools only`);
  assert.ok(!/\p{Extended_Pictographic}/u.test(built.renderedHtml), `${label}: no emoji`);
  assert.ok(built.subject.length <= 120 && built.preheader.length <= 120, `${label}: subject and preview line fit`);
};
const commercialCheck = (built, label) => {
  assert.equal(built.category, 'customer_updates');
  assert.ok(isMarketingNotificationType(built.notificationType), `${label}: marketing type`);
  const url = new URL(built.listUnsubscribe);
  assert.equal(url.pathname, '/api/unsubscribe');
  assert.equal(url.searchParams.get('c'), 'customer_updates');
  assert.ok(verifyScopedToken(dana.email, categoryUnsubscribeScope('customer_updates'), url.searchParams.get('t')), `${label}: signed category link`);
  assert.ok(built.renderedHtml.includes(built.listUnsubscribe.replace(/&/g, '&amp;')), `${label}: the footer carries the same one-click link`);
  assert.match(built.renderedHtml, />Email preferences</);
  assert.match(built.renderedHtml, />Unsubscribe</);
  assert.equal(count(built.renderedHtml, '/api/unsubscribe'), 1, `${label}: one unsubscribe link, no second footer`);
  const prefs = built.renderedHtml.match(/\/api\/email-preferences\?e=[^"]+/)[0].replace(/&amp;/g, '&');
  assert.ok(verifyScopedToken(dana.email, EMAIL_PREFERENCES_SCOPE, new URL(`https://x${prefs}`).searchParams.get('t')));
};

// 1. C1 care check-in: transactional, no unsubscribe, the 7-day guarantee date.
const job = {
  id: '00000000-0000-4000-8000-000000000101', ref: 'AAE-TESTCARE1', status: 'completed', payment_status: 'captured',
  customer_email: dana.email, service: 'Furniture Assembly', completed_at: '2026-12-10T19:00:00Z', assembler_name: 'Marcus Reed',
};
const tips = slug => resolveBlock([], 'customer_care_check_in', `tips:${slug}`);
const care = buildCareCheckIn({ person: dana, booking: job, tipsBlock: tips('furniture'), crew: false, manageUrl: 'https://www.assembleatease.com/track?ref=AAE-TESTCARE1#bookingCommunication', recipientEmail: dana.email });
footerCheck(care, 'C1');
assert.equal(care.category, 'transactional');
assert.equal(care.listUnsubscribe, null);
assert.ok(!care.renderedHtml.includes('/api/unsubscribe') && !care.renderedHtml.includes('email-preferences'), 'C1: no unsubscribe or preference link');
assert.ok(!isMarketingNotificationType(care.notificationType));
assert.equal(care.subject, 'How is your new furniture holding up?');
assert.equal(care.deadline, '2026-12-17');
assert.match(care.preheader, /Thu, Dec 17, 2026/);
assert.match(care.text, /Marcus R\. completed your furniture assembly on Thursday, December 10/);
assert.match(care.text, /Report it by Thursday, December 17, within 7 days of your service/);
assert.match(care.renderedHtml, /\/terms#guarantee/);
assert.match(care.renderedHtml, /#bookingCommunication/);
assert.match(buildCareCheckIn({ person: dana, booking: job, tipsBlock: tips('furniture'), crew: true, manageUrl: 'https://x', recipientEmail: dana.email }).text, /Your pros completed/);
assert.match(buildCareCheckIn({ person: dana, booking: job, tipsBlock: tips('furniture'), crew: null, manageUrl: 'https://x', recipientEmail: dana.email }).text, /We completed/,
  'crew unreadable: no one is named');
const mixed = careServicesFor({ service: 'Furniture Assembly, Mounting & Hanging' });
assert.deepEqual(mixed.map(s => s.slug), ['furniture', 'mounting']);
assert.equal(buildCareCheckIn({ person: dana, booking: { ...job, service: 'Furniture Assembly, Mounting & Hanging' }, tipsBlock: tips('general'), manageUrl: 'https://x', recipientEmail: dana.email }).subject,
  'How is everything holding up?');
assert.deepEqual(careServicesFor({ service: 'Something New' }).map(s => s.slug), ['general']);
// Mounting names a TV only when the job's items include one; three services read as one list.
const tvGroups = [{ label: 'Mounting & Hanging', items: [{ name: 'TV 56"–65" (standard wall)' }] }];
const shelfGroups = [{ label: 'Mounting & Hanging', items: [{ name: 'Floating shelf' }] }];
assert.deepEqual(careServicesFor(job, tvGroups).map(s => s.slug), ['tv-mounting']);
assert.deepEqual(careServicesFor(job, shelfGroups).map(s => s.slug), ['mounting']);
const shelfCare = buildCareCheckIn({ person: dana, booking: { ...job, service: 'Mounting & Hanging' }, itemGroups: shelfGroups, tipsBlock: tips('mounting'), crew: false, manageUrl: 'https://x', recipientEmail: dana.email });
assert.ok(!/\bTV\b/.test(shelfCare.text.split('Best regards')[0]), 'a shelf job is never told about a TV');
assert.match(shelfCare.text, /completed your wall mounting/);
assert.match(buildCareCheckIn({ person: dana, booking: { ...job, service: 'Mounting & Hanging' }, itemGroups: tvGroups, tipsBlock: tips('tv-mounting'), crew: false, manageUrl: 'https://x', recipientEmail: dana.email }).text,
  /completed your TV mounting/);
const threeGroups = [{ label: 'Furniture Assembly', items: [{ name: 'Dresser (up to 6 drawers)' }] }, ...tvGroups, { label: 'Smart Home', items: [{ name: 'Video doorbell' }] }];
assert.match(buildCareCheckIn({ person: dana, booking: job, itemGroups: threeGroups, tipsBlock: tips('general'), crew: false, manageUrl: 'https://x', recipientEmail: dana.email }).text,
  /completed your furniture assembly, TV mounting and smart home setup on/, 'one "and" in a list of services');
assert.equal(proShortName('Marcus Reed'), 'Marcus R.');
assert.equal(proShortName(''), '');
assert.throws(() => buildCareCheckIn({ person: dana, booking: { ...job, completed_at: null }, tipsBlock: tips('furniture'), manageUrl: 'https://x', recipientEmail: dana.email }), err => err.code === 'not_completed');

// 2. C2 AssembleCash: account mail, the preference link only, amounts as given.
const credit = buildAssembleCashExpiring({ person: dana, due: [{ expiresAt: '2027-01-21T18:00:00Z', expiringCents: 1840 }], balanceCents: 2600, recipientEmail: dana.email });
footerCheck(credit, 'C2');
assert.equal(credit.category, 'account');
assert.equal(credit.subject, '$18.40 of AssembleCash expires on January 21');
assert.equal(credit.listUnsubscribe, null);
assert.ok(!credit.renderedHtml.includes('/api/unsubscribe'), 'C2: no marketing unsubscribe');
assert.match(credit.renderedHtml, /\/api\/email-preferences\?e=/);
assert.match(credit.text, /\$26\.00/, 'the whole balance is shown when larger');
assert.match(credit.text, /no cash value/);
// The checkout steps are the checkout's own: book with this address, then the button names on /book.
assert.match(credit.text, /Book with this email address\. At checkout, choose "Have AssembleCash\? Apply credit", then "Email me a code"/);
assert.ok(!/enter the email you booked with/i.test(credit.text), 'there is no email field at checkout');
const bookPage = read('book.html');
assert.ok(bookPage.includes('Have AssembleCash? Apply credit') && bookPage.includes('>Email me a code<'), 'the steps name the buttons /book shows');
assert.match(credit.renderedHtml, /utm_source=account&amp;utm_medium=email&amp;utm_campaign=assemblecash_expiring&amp;utm_content=\d{4}-\d{2}/, 'account mail is tagged account, with its month');
assert.ok(!isMarketingNotificationType(credit.notificationType));
const range = buildAssembleCashExpiring({ person: dana, due: [{ expiresAt: '2027-01-21T18:00:00Z', expiringCents: 500 }, { expiresAt: '2027-02-02T18:00:00Z', expiringCents: 700 }], balanceCents: 1200, recipientEmail: dana.email });
assert.equal(range.subject, '$12.00 of AssembleCash expires between January 21 and February 2');
assert.throws(() => buildAssembleCashExpiring({ person: dana, due: [{ expiresAt: '2027-01-21', expiringCents: 0 }], recipientEmail: dana.email }), err => err.code === 'nothing_expiring');

// 3. C3 seasonal notes: every note builds, prices are the catalog's, the photo is real.
for (const [key, note] of Object.entries(SEASONAL_NOTES)) {
  const block = resolveBlock([], 'customer_seasonal', `note:${key}`, 2027);
  const built = buildSeasonalNote({ person: dana, noteKey: key, year: 2027, noteBlock: block, usedPhotos: photosInUse([], 2027, key), recipientEmail: dana.email });
  footerCheck(built, key);
  commercialCheck(built, key);
  assert.ok(built.renderedHtml.includes(`/${note.photo}`), `${key}: its photo`);
  assert.ok(built.renderedHtml.includes(`utm_campaign=newsletter_seasonal_${key}`), `${key}: tagged link`);
  assert.match(built.renderedHtml, /utm_content=\d{4}-\d{2}/, `${key}: the send month tells each year's run apart`);
  assert.ok(!/\{[a-z_]+\}/.test(built.text), `${key}: every placeholder filled`);
  for (const row of note.rows) {
    const item = catalogItemFor(row.service, row.item);
    assert.ok(item, `${key}: "${row.item}" is in the catalog`);
    assert.equal(Number(item.price), Number(row.approvedPrice),
      `${key}: "${row.label}" is $${item.price} in the catalog and the note was approved at $${row.approvedPrice}. Update approvedPrice in api/_engagement-content.js after reading the note again.`);
  }
  assert.equal(pricedRows(key).length, note.rows.length);
  if (note.bundles?.length) assert.ok(bundleRows(key).every(b => b.items.length > 0), `${key}: bundles list their items`);
}
assert.match(buildSeasonalNote({ person: dana, noteKey: 'big_game', year: 2027, noteBlock: resolveBlock([], 'customer_seasonal', 'note:big_game', 2027), recipientEmail: dana.email }).text,
  /Sunday, February 14/, 'the Super Bowl date is filled in');
assert.equal(customerItemName('Bed frame — queen'), 'Bed frame (queen)');
assert.equal(customerItemName('TV stand / media console'), 'TV stand or media console');
assert.equal(joinItems(['TV mount', 'Desk', 'Shelf']), 'TV mount, desk and shelf');
assert.throws(() => buildSeasonalNote({ person: dana, noteKey: 'big_game', year: 2027,
  noteBlock: { programKey: 'customer_seasonal', blockKey: 'note:big_game', fields: { ...resolveBlock([], 'customer_seasonal', 'note:big_game', 2027).fields, body: 'A 20% off week.' } },
  recipientEmail: dana.email }), err => err.code === 'copy_check', 'saved text that fails the checks is never sent');

// 4. C5 / C6 win-back: the month's idea, credit only when it is worth naming, no offer at 180 days.
const idea = winBackIdeaFor(11);
assert.equal(idea, 'holiday_hosting');
const winBack = (stage, creditArg) => buildWinBack({
  person: dana, stage, introBlock: resolveBlock([], 'customer_win_back', `intro:${stage}`), ideaKey: idea,
  ideaBlock: resolveBlock([], 'customer_seasonal', `note:${idea}`, 2026), year: 2026, credit: creditArg, recipientEmail: dana.email,
});
const w90 = winBack(90, { balanceCents: 1250, firstExpiresAt: '2027-05-03', firstExpiringCents: 1250 });
footerCheck(w90, 'C5');
commercialCheck(w90, 'C5');
assert.match(w90.text, /You have \$12\.50 of AssembleCash/);
assert.match(w90.text, /It expires on May 3, 2027/);
assert.match(w90.text, /Book with this email address and it comes off your next booking/);
// The amount named is the loader's balance, never a part of it called the whole (one balance, one amount).
{
  const expiry = { balanceCents: 2000, lots: [
    { lotId: 'a', amountCents: 500, expiresAt: '2027-03-05T18:00:00Z' },
    { lotId: 'b', amountCents: 1500, expiresAt: '2027-06-10T18:00:00Z' },
  ] };
  const named = winBackCredit(expiry);
  assert.deepEqual(named, { balanceCents: 2000, firstExpiresAt: '2027-03-05', firstExpiringCents: 500 });
  const part = winBack(90, named);
  assert.match(part.text, /You have \$20\.00 of AssembleCash/, 'the whole balance, as /track shows it');
  assert.match(part.text, /\$5\.00 of it expires on March 5, 2027/, 'the part that expires first is named as a part');
  assert.equal(part.creditCents, 2000);
}
assert.ok(w90.renderedHtml.includes('utm_campaign=newsletter_win_back_90'));
assert.ok(!w90.renderedHtml.includes('images/real-'), 'a win-back carries no photo');
assert.ok(!/AssembleCash/.test(winBack(90, { balanceCents: 50, firstExpiresAt: null, firstExpiringCents: 0 }).text.replace(/AssembleAtEase/g, '')), 'under $1 is not named');
// The season's idea is chosen by date: an event's idea ends on its day.
assert.equal(winBackIdeaFor('2026-12-24'), 'gift_assembly');
assert.equal(winBackIdeaFor('2026-12-28'), 'new_year_setup', 'no gift note after Christmas');
assert.equal(winBackIdeaFor('2027-11-26'), 'gift_assembly', 'no hosting note after Thanksgiving');
assert.equal(winBackIdeaFor('2027-02-15'), 'spring_outdoor', 'no big-game note after the game');
assert.deepEqual(winBackIdeasFor('2027-12-10'), ['gift_assembly', 'new_year_setup'], 'the next idea, for an address that already had this one');
{
  const idea28 = winBackIdeaFor('2026-12-28');
  const late = buildWinBack({ person: dana, stage: 180, introBlock: resolveBlock([], 'customer_win_back', 'intro:180'), ideaKey: idea28,
    ideaBlock: resolveBlock([], 'customer_seasonal', `note:${idea28}`, 2026), year: 2026, credit: null, recipientEmail: dana.email, now: new Date('2026-12-28T16:00:00Z') });
  assert.ok(!/gift|out of sight of children/i.test(late.text), 'a win-back on Dec 28 is not a holiday gift note');
  assert.match(late.renderedHtml, /utm_campaign=newsletter_win_back_180&amp;utm_content=2026-12/);
}
const w180 = winBack(180, null);
footerCheck(w180, 'C6');
commercialCheck(w180, 'C6');
assert.ok(!/% off|percent|discount|promo|offer|coupon|deal\b/i.test(w180.text), 'C6 carries no offer');
assert.equal(w180.subject, 'A project idea for this season');
assert.throws(() => buildWinBack({ person: dana, stage: 120, introBlock: resolveBlock([], 'customer_win_back', 'intro:90'), ideaKey: idea, year: 2026, recipientEmail: dana.email }), err => err.code === 'unknown_stage');
for (const built of [care, credit, w90, w180]) assert.deepEqual(findJustifyingCopy(built.text.split('Best regards')[0]), [], `${built.notificationType}: no reasons`);

// 5. The message sendEmail receives.
const careProgram = findProgram('customer_care_check_in');
const seasonal = findProgram('customer_seasonal');
const careMessage = engagementMessage(careProgram, { email: dana.email, notificationPeriod: job.id, periodKeys: [job.id], bookingId: job.id }, care);
assert.equal(careMessage.meta.notificationKey, `engagement:customer_care_check_in:${job.id}:${dana.email}`);
assert.equal(careMessage.meta.bookingId, job.id);
assert.equal(careMessage.meta.routine, true);
assert.equal(careMessage.meta.timeZone, 'America/Chicago');
assert.equal(careMessage.meta.priority, undefined, 'the care check-in is not bulk mail');
assert.equal(careMessage.meta.listUnsubscribe, undefined);
assert.equal(careMessage.replyTo, 'service@assembleatease.com');
const noteBuilt = buildSeasonalNote({ person: dana, noteKey: 'spring_outdoor', year: 2027, noteBlock: resolveBlock([], 'customer_seasonal', 'note:spring_outdoor', 2027), recipientEmail: dana.email });
const noteMessage = engagementMessage(seasonal, { email: dana.email, notificationPeriod: 'spring_outdoor:2027', periodKeys: ['spring_outdoor:2027'] }, noteBuilt);
assert.equal(noteMessage.meta.listUnsubscribe, noteBuilt.listUnsubscribe);
assert.equal(noteMessage.meta.priority, 'bulk');
assert.equal(noteMessage.meta.bookingId, undefined);
assert.equal(noteMessage.meta.notificationType, 'customer_seasonal');

// 6. Registry parity: inventory, marketing list, activity labels, retry worker, migration 147.
const inventory = new Set(read('docs/platform/12-NOTIFICATION-TYPE-INVENTORY.txt').split('\n').map(s => s.trim()).filter(Boolean));
const activity = read('api/booking/activity.js');
for (const type of [...ENGAGEMENT_NOTIFICATION_TYPES, ENGAGEMENT_TEST_TYPE]) {
  assert.ok(inventory.has(type), `${type} is in the notification inventory`);
  assert.match(activity, new RegExp(`\\b${type}:\\s*'`), `${type} has an activity label`);
}
for (const program of ENGAGEMENT_PROGRAMS) {
  assert.equal(isMarketingNotificationType(program.notificationType), program.commercial, `${program.key}: marketing exactly when commercial`);
  assert.equal(program.capped, program.category === 'customer_updates', `${program.key}: capped exactly when customer_updates`);
}
assert.equal(isMarketingNotificationType(ENGAGEMENT_TEST_TYPE), false, 'the owner test copy is not marketing');
const retried = await notificationRetryEligibility({}, { notification_type: 'customer_seasonal', recipient_email: dana.email }, { meta: {} }, null, new Date());
assert.deepEqual(retried, { ok: false, reason: 'engagement_switched_off' }, 'the retry worker asks the engagement rules');

const migration = read('api/migrations/147_engagement_email_program.sql');
const seeded = [...migration.matchAll(/\('([a-z_]+)', '(easer|customer)', '([a-z_]+)'\)/g)].map(m => ({ key: m[1], audience: m[2], category: m[3] }));
assert.equal(seeded.length, 15, '15 program rows');
assert.deepEqual(seeded.map(s => s.key).sort(), [...ENGAGEMENT_PROGRAMS.map(p => p.key), ...NOT_BUILT_PROGRAMS.map(p => p.key)].sort(),
  'every seeded program is built or listed as not built');
for (const program of ENGAGEMENT_PROGRAMS) {
  assert.equal(seeded.find(s => s.key === program.key).category, program.category, `${program.key}: the database category is the registry's`);
}
const checkList = (column, table) => {
  const block = migration.slice(migration.indexOf(`CREATE TABLE IF NOT EXISTS public.${table}`));
  const m = block.match(new RegExp(`${column}\\s+TEXT[^\\n]*?CHECK \\(${column} IN \\(([^)]*)\\)`));
  assert.ok(m, `${table}.${column} has a CHECK`);
  return [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]).sort();
};
assert.deepEqual(checkList('category', 'email_preferences'), Object.keys(PREFERENCE_CATEGORIES).sort());
assert.deepEqual(checkList('mode', 'engagement_programs'), ['live', 'off', 'shadow']);
assert.ok(ENGAGEMENT_PROGRAMS.every(p => checkList('category', 'engagement_sends').includes(p.category)));
const sourceCheck = migration.match(/CHECK \(source IN \(([^)]*)\)\)/);
assert.deepEqual([...sourceCheck[1].matchAll(/'([^']+)'/g)].map(x => x[1]).sort(), [...PREFERENCE_SOURCES].sort());
assert.match(migration, /mode\s+TEXT NOT NULL DEFAULT 'off'/, 'every program starts off');
assert.match(migration, /INSERT INTO public\.platform_schema_state[^;]*147[^;]*'engagement_email_program'/, 'the migration records itself');
assert.ok(migration.trimEnd().includes('COMMIT;'), 'one transaction');
for (const spec of Object.values(BLOCK_SPECS).flat()) assert.ok(spec.key.length <= 80, `${spec.key} fits block_key`);

// 7. The expiring-lots function spends exactly what the balance spends (migration 037, word for word).
const norm = s => s.replace(/\s+/g, ' ').trim();
const balance = read('api/migrations/037_owner_easer_workflow_completion.sql');
const balanceFilter = balance.match(/SUM\(ledger\.amount_earned_cents\) FILTER \(\s*WHERE ([\s\S]*?)\n\s*\), 0\)/);
assert.ok(balanceFilter, 'the balance filter is readable in migration 037');
const lotsFilter = migration.match(/WHERE ledger\.customer_email = LOWER\(BTRIM\(COALESCE\(p_email, ''\)\)\)\s*AND ([\s\S]*?)\n\s*\), balance AS/);
assert.ok(lotsFilter, 'the lot filter is readable in migration 147');
assert.equal(norm(lotsFilter[1]), norm(balanceFilter[1]), 'the lot filter is the balance filter');
assert.match(migration, /public\.assemblecash_available_balance\(p_email\)/, 'the balance comes from the one balance function');

console.log(`engagement emails: PASS (C1 transactional, C2 account, ${Object.keys(SEASONAL_NOTES).length} seasonal notes and both win-backs commercial with signed links and the LLC address; registry matches inventory, marketing list, retry worker and migration 147; lot filter = balance filter)`);
