/**
 * The customer engagement emails, built through the professional layout
 * (api/_email-layout.js). One builder per program; each returns
 *   { subject, preheader, html, renderedHtml, text, category, notificationType, listUnsubscribe }
 * html is the document sendEmail() receives (it carries the sign-off slot);
 * renderedHtml and text are exactly what the reader gets (renderEmail()).
 *
 * Builders decide what an email says, never who gets it (api/_engagement.js).
 * They never compute money: prices are read from the catalog by item name
 * (and a note refuses when a price differs from the one its text was approved
 * at), AssembleCash amounts arrive from api/_assemblecash.js. A builder that
 * cannot say something true throws EngagementBuildError, and the email is not
 * sent.
 *
 * Footers (design section 4): transactional mail carries no unsubscribe;
 * account mail carries the preference link; commercial mail carries the
 * preference link, a one-click category unsubscribe and the RFC 8058 header.
 * Every footer carries the LLC and the postal address (the layout).
 */
import {
  renderEmailDocument, eyebrow, h1, greeting, p, small, callout, button, bullets, photo, moneyTable, steps,
  money, esc, strong, link, SITE,
} from './_email-layout.js';
import { renderEmail } from './_email.js';
import { catalogItemFor, getBookingCatalog } from './_pricing.js';
import { categoryUnsubscribeUrl, emailPreferencesUrl } from './_broadcast.js';
import { formatLongDate, formatShortDate, addCalendarDays, centralDay, resolveEvent } from './_engagement-calendar.js';
import { ASSEMBLECASH } from './_assemblecash.js';
import { greetingFirstName, normalizePersonName } from './_person-name.js';
import {
  SEASONAL_NOTES, CARE_SERVICES, CARE_GENERAL, CARE_TV_MOUNTING, ENGAGEMENT_PHOTOS, WIN_BACK_IDEA_BY_MONTH,
  fillTokens, renderBodyMarkdown, EngagementBuildError, checkEngagementCopy, findBlockSpec,
} from './_engagement-content.js';

const COMMERCIAL_CATEGORY = 'customer_updates';
const COMMERCIAL_FOOTER = 'You are receiving this as an AssembleAtEase customer.';
const ACCOUNT_FOOTER = 'You are receiving this about your AssembleCash balance.';
const BOOKING_FOOTER = 'You are receiving this about your booking with AssembleAtEase.';
// Campaign tags (a recorded change from seasonal-calendar.md section 4:
// utm_medium=email puts these in GA4's Email channel, where lifecycle would be
// Unassigned). utm_content is the send's month, so each year's run of a note
// is told apart. Account mail is tagged account, never newsletter.
const UTM = (campaign, { source = 'newsletter', content = null } = {}) =>
  `utm_source=${source}&utm_medium=email&utm_campaign=${campaign}${content ? `&utm_content=${encodeURIComponent(content)}` : ''}`;
const sendMonth = (now = new Date()) => centralDay(now).slice(0, 7);

const withQuery = (path, query) => `${SITE}${path}${path.includes('?') ? '&' : '?'}${query}`;

/* ---------- shared pieces ---------- */

/** A catalog item name as a customer reads it: "Bed frame — queen" becomes "Bed frame (queen)", "a / b" becomes "a or b". */
export function customerItemName(name) {
  let s = String(name || '').replace(/\s+/g, ' ').trim().replace(/\s*–\s*/g, ' to ');
  const split = s.match(/^(.*?)\s+—\s+(.*)$/);
  if (split) s = split[1].includes('(') ? `${split[1]}, ${split[2]}` : `${split[1]} (${split[2]})`;
  return s.replace(/\s*—\s*/g, ', ').replace(/\s+\/\s+/g, ' or ');
}

/** "a, b and c", keeping a leading acronym ("TV") capitalised. */
export function joinItems(items) {
  const words = items.map((item, i) => (i === 0 || /^[A-Z]{2}/.test(item) ? item : item.charAt(0).toLowerCase() + item.slice(1)));
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

const priceText = (price, from) => {
  const n = Number(price);
  const shown = Number.isInteger(n) ? n.toLocaleString('en-US') : n.toFixed(2);
  return `${from ? 'From ' : ''}$${shown}`;
};

/**
 * A note's price rows, read from the catalog now. Refuses, naming the item,
 * when an item is gone or its price is not the one the text was approved at.
 */
export function pricedRows(noteKey) {
  const note = SEASONAL_NOTES[noteKey];
  if (!note) throw new EngagementBuildError('unknown_note', `There is no seasonal note called ${noteKey}.`);
  return note.rows.map(row => {
    const item = catalogItemFor(row.service, row.item);
    if (!item) {
      throw new EngagementBuildError('item_missing', `"${row.label}" is no longer in the catalog (${row.service}: ${customerItemName(row.item)}). The note was not sent.`, row.item);
    }
    if (Number(item.price) !== Number(row.approvedPrice)) {
      throw new EngagementBuildError('price_changed',
        `"${row.label}" is ${priceText(item.price)} in the catalog, and this note was approved at ${priceText(row.approvedPrice)}. The note was not sent; its price row needs updating first.`, row.item);
    }
    return { label: row.label, text: priceText(item.price, row.from), price: Number(item.price), item: row.item, service: row.service };
  });
}

/** A note's Room-Ready bundles, with what each includes, read from the catalog now. */
export function bundleRows(noteKey) {
  const note = SEASONAL_NOTES[noteKey];
  const catalog = getBookingCatalog();
  return (note?.bundles || []).map(slug => {
    const bundle = (catalog.bundles || []).find(b => b.slug === slug);
    if (!bundle) throw new EngagementBuildError('bundle_missing', `The ${slug} bundle is no longer in the catalog. The note was not sent.`, slug);
    const items = (bundle.included || []).map(line => {
      if (!catalogItemFor(line.service, line.name)) {
        throw new EngagementBuildError('item_missing', `${bundle.name} includes ${customerItemName(line.name)}, which is no longer in the catalog. The note was not sent.`, line.name);
      }
      return customerItemName(line.name);
    });
    if (!items.length) throw new EngagementBuildError('bundle_empty', `${bundle.name} has no items in the catalog. The note was not sent.`, slug);
    return { slug, name: bundle.name, items };
  });
}

/** The dates a note may name, for its year (the owner's Super Bowl date included). */
export function noteTokenValues(year, overrides = []) {
  return {
    super_bowl_long: formatLongDate(resolveEvent('super_bowl', year, overrides).date),
    thanksgiving_long: formatLongDate(resolveEvent('thanksgiving', year, overrides).date),
  };
}

/** Throws when saved text no longer passes the copy checks (a row edited outside the panel). */
function assertCopy(programKey, block, { usedPhotos } = {}) {
  const spec = findBlockSpec(programKey, block.blockKey);
  if (!spec) return;
  const problems = checkEngagementCopy(block.fields, {
    tokens: spec.tokens, required: spec.required, bulletsOnly: spec.bulletsOnly, usedPhotos: usedPhotos || new Map(),
  });
  if (problems.length) throw new EngagementBuildError('copy_check', `${spec.label}: ${problems[0].message}`, problems);
}

function commercialFooter(recipientEmail) {
  const unsubscribe = categoryUnsubscribeUrl(recipientEmail, COMMERCIAL_CATEGORY);
  return {
    footerNote: COMMERCIAL_FOOTER,
    footerLinks: [
      { label: 'Email preferences', href: emailPreferencesUrl(recipientEmail) },
      { label: 'Unsubscribe', href: unsubscribe },
    ],
    listUnsubscribe: unsubscribe,
  };
}

function finish({ subject, preheader, body, footerNote, footerLinks = [], category, notificationType, recipientEmail, listUnsubscribe = null }) {
  const html = renderEmailDocument({ title: subject, preheader, body, footerNote, footerLinks });
  const rendered = renderEmail({ html, recipientType: 'customer', recipientEmail, notificationType, preheader });
  return { subject, preheader, html, renderedHtml: rendered.html, text: rendered.text, category, notificationType, listUnsubscribe };
}

function priceTable(rows) {
  return moneyTable({ rows: rows.map(r => ({ label: r.label, text: r.text })) });
}

function bundleList(rows) {
  return bullets(rows.map(r => `${strong(r.name)}: ${esc(joinItems(r.items))}`));
}

/* ---------- C1: care check-in (transactional) ---------- */

/**
 * The services a job covered, from its line items (or the booking's service).
 * Mounting reads as TV mounting only when a TV is among the job's items.
 */
export function careServicesFor(booking, itemGroups = []) {
  const names = itemGroups.length ? itemGroups.map(g => g.label) : String(booking?.service || '').split(',');
  const hasTv = itemGroups.some(g => (g.items || []).some(item => /\bTVs?\b/.test(`${item?.name || ''} ${item?.addOnName || ''}`)));
  const known = [...new Set(names.map(n => String(n || '').trim()).filter(Boolean))]
    .map(n => Object.entries(CARE_SERVICES).find(([name]) => name.toLowerCase() === n.toLowerCase()))
    .filter(Boolean)
    .map(([, service]) => (service.slug === 'mounting' && hasTv ? CARE_TV_MOUNTING : service));
  return known.length ? [...new Map(known.map(s => [s.slug, s])).values()] : [CARE_GENERAL];
}

/** "Marcus R." from "Marcus Reed"; empty when no name was recorded. */
export function proShortName(fullName) {
  const parts = normalizePersonName(fullName || '').split(' ').filter(Boolean);
  const first = greetingFirstName(parts[0] || '', '');
  if (!first) return '';
  const initial = parts.length > 1 ? `${parts[parts.length - 1].charAt(0).toUpperCase()}.` : '';
  return initial ? `${first} ${initial}` : first;
}

/**
 * booking: the completed job; itemGroups: loadBookingItems() groups for it;
 * tipsBlock: the resolved care tips for its service; crew: more than one pro
 * (null when that could not be read);
 * manageUrl: the customer's own manage link (the owner's test copy passes /track).
 */
export function buildCareCheckIn({ person, booking, itemGroups = [], tipsBlock, crew = false, manageUrl, recipientEmail }) {
  if (!booking?.completed_at) throw new EngagementBuildError('not_completed', 'The job has no completion time.');
  if (!booking.ref) throw new EngagementBuildError('no_ref', 'The job has no booking reference.');
  if (!manageUrl) throw new EngagementBuildError('no_link', 'The booking link could not be made.');
  assertCopy('customer_care_check_in', tipsBlock);
  const services = careServicesFor(booking, itemGroups);
  const completedDay = centralDay(booking.completed_at);
  const deadline = addCalendarDays(completedDay, 7);
  // crew null: how many pros came could not be read, so no one is named.
  const pro = crew === null ? 'We' : crew ? 'Your pros' : (proShortName(booking.assembler_name) || 'Your pro');
  const nouns = joinItems(services.map(s => s.noun));
  const subject = services.length === 1 ? services[0].subject : CARE_GENERAL.subject;
  const preheader = `A few care tips, and how to reach us by ${formatShortDate(deadline)} if anything needs attention.`;
  const body = [
    eyebrow(`Your service · ${booking.ref}`),
    h1('How is everything holding up?'),
    greeting(person.firstName || 'there'),
    p(`${esc(pro)} completed your ${esc(nouns)} on ${esc(formatLongDate(completedDay))}. Here are a few care tips for the weeks ahead.`),
    renderBodyMarkdown(tipsBlock.fields.body),
    callout({
      title: 'If anything needs attention',
      body: `Report it by ${esc(formatLongDate(deadline))}, within 7 days of your service, and we will review it under our ${link('Workmanship Guarantee', `${SITE}/terms#guarantee`)}.`,
    }),
    p('If everything looks right, there is nothing you need to do.'),
    button('Report an issue', manageUrl),
  ].join('');
  return {
    ...finish({ subject, preheader, body, footerNote: BOOKING_FOOTER, category: 'transactional', notificationType: 'customer_care_check_in', recipientEmail }),
    deadline, completedDay, services: services.map(s => s.slug),
  };
}

/* ---------- C2: AssembleCash expiring (account) ---------- */

/**
 * due: [{ expiresAt, expiringCents }] (api/_engagement.js creditDue), the
 * credit this reminder is about; balanceCents: the whole balance.
 */
export function buildAssembleCashExpiring({ person, due = [], balanceCents = 0, recipientEmail, now = new Date() }) {
  const byDay = new Map();
  for (const lot of due) {
    const cents = Math.max(0, Math.round(Number(lot.expiringCents) || 0));
    if (!cents) continue;
    const day = centralDay(lot.expiresAt);
    byDay.set(day, (byDay.get(day) || 0) + cents);
  }
  const days = [...byDay.keys()].sort();
  const total = [...byDay.values()].reduce((a, b) => a + b, 0);
  if (!total) throw new EngagementBuildError('nothing_expiring', 'No AssembleCash is expiring.');
  const short = day => formatLongDate(day, { weekday: false });
  const subject = days.length === 1
    ? `${money(total)} of AssembleCash expires on ${short(days[0])}`
    : `${money(total)} of AssembleCash expires between ${short(days[0])} and ${short(days[days.length - 1])}`;
  const preheader = `Use it on your next booking, up to ${money(ASSEMBLECASH.MAX_REDEEM_CENTS)} per booking.`;
  const balance = Math.max(0, Math.round(Number(balanceCents) || 0));
  const rows = days.map(day => ({ label: `Expires ${formatShortDate(day)}`, amount: byDay.get(day) }));
  if (balance > total) rows.push({ label: 'Your AssembleCash balance', amount: balance });
  rows.push({ label: 'Use per booking', text: `Up to ${money(ASSEMBLECASH.MAX_REDEEM_CENTS)}` });
  const body = [
    eyebrow('AssembleCash'),
    h1(subject),
    greeting(person.firstName || 'there'),
    p('Here is the AssembleCash on your account and when it expires.'),
    moneyTable({ rows }),
    steps([
      { title: 'Book any service', body: 'Choose your service and time as usual.' },
      { title: 'Apply your credit at checkout', body: `Book with this email address. At checkout, choose "Have AssembleCash? Apply credit", then "Email me a code", and enter the code. Your credit comes off the total.` },
    ]),
    small('AssembleCash is booking credit. It has no cash value and cannot be withdrawn.', { bottom: 20 }),
    button('Book and use your credit', withQuery('/book', UTM('assemblecash_expiring', { source: 'account', content: sendMonth(now) }))),
  ].join('');
  return {
    ...finish({
      subject, preheader, body, footerNote: ACCOUNT_FOOTER,
      footerLinks: [{ label: 'Email preferences', href: emailPreferencesUrl(recipientEmail) }],
      category: 'account', notificationType: 'customer_assemblecash_expiring', recipientEmail,
    }),
    totalCents: total,
  };
}

/* ---------- C3: seasonal note (customer_updates) ---------- */

/** noteBlock: the resolved note:<key> block; usedPhotos: photos other notes use this year. */
export function buildSeasonalNote({ person, noteKey, year, noteBlock, overrides = [], usedPhotos = new Map(), recipientEmail, now = new Date() }) {
  const note = SEASONAL_NOTES[noteKey];
  if (!note) throw new EngagementBuildError('unknown_note', `There is no seasonal note called ${noteKey}.`);
  assertCopy('customer_seasonal', noteBlock, { usedPhotos });
  const f = noteBlock.fields;
  if (!Object.hasOwn(ENGAGEMENT_PHOTOS, f.photo)) throw new EngagementBuildError('photo_missing', `${note.label} has no photo, so it was not sent.`);
  const values = noteTokenValues(year, overrides);
  const rows = note.rows.length ? pricedRows(noteKey) : [];
  const bundles = note.bundles?.length ? bundleRows(noteKey) : [];
  const subject = fillTokens(f.subject, values);
  const preheader = fillTokens(f.preheader, values);
  const footer = commercialFooter(recipientEmail);
  const body = [
    f.eyebrow ? eyebrow(fillTokens(f.eyebrow, values)) : '',
    h1(fillTokens(f.headline, values)),
    greeting(person.firstName || 'there'),
    renderBodyMarkdown(fillTokens(f.body, values)),
    photo(`${SITE}/${f.photo}`, ENGAGEMENT_PHOTOS[f.photo]),
    rows.length ? priceTable(rows) : '',
    bundles.length ? bundleList(bundles) : '',
    f.footnote ? small(esc(fillTokens(f.footnote, values)), { bottom: 20 }) : '',
    button(fillTokens(f.actionLabel, values), withQuery(note.path, UTM(`newsletter_seasonal_${noteKey}`, { content: sendMonth(now) }))),
  ].join('');
  return {
    ...finish({ subject, preheader, body, ...footer, category: COMMERCIAL_CATEGORY, notificationType: 'customer_seasonal', recipientEmail }),
    rows, bundles, photo: f.photo,
  };
}

/* ---------- C5 / C6: win-back (customer_updates) ---------- */

// A note's small print with a date in it belongs to the note's own send day;
// a win-back can go after that date, so it carries the plain price line.
const PLAIN_SMALL_PRINT = 'Prices are set before you book, plus sales tax.';
function winBackSmallPrint(text) {
  const value = String(text || '').trim();
  return !value || /\{[a-z_]+\}/.test(value) ? PLAIN_SMALL_PRINT : value;
}

const monthIdea = month => WIN_BACK_IDEA_BY_MONTH[Number(month)] || 'new_year_setup';

// Whether a note's event (the big game, Thanksgiving, Christmas) is today or past.
function eventPassed(noteKey, day, overrides) {
  const eventKey = SEASONAL_NOTES[noteKey]?.eventKey;
  if (!eventKey) return false;
  const event = resolveEvent(eventKey, Number(day.slice(0, 4)), overrides);
  return Boolean(event?.date) && day >= event.date;
}

/**
 * The win-back ideas for a Central day, best first: the month's idea, unless
 * its event has passed (from Christmas on, December's gift note gives way to
 * January's), then the next distinct idea. Pure.
 */
export function winBackIdeasFor(day, overrides = []) {
  const today = String(day || '').slice(0, 10);
  const month = Number(today.slice(5, 7));
  const ideas = [];
  for (let step = 0; step < 12 && ideas.length < 2; step += 1) {
    const key = monthIdea(((month - 1 + step) % 12) + 1);
    if (step === 0 && eventPassed(key, today, overrides)) continue;
    if (!ideas.includes(key)) ideas.push(key);
  }
  return ideas;
}

/**
 * The seasonal idea for a Central day (YYYY-MM-DD, event-aware), or for a
 * month number (1 to 12, the month's idea).
 */
export function winBackIdeaFor(dayOrMonth, overrides = []) {
  if (typeof dayOrMonth === 'string' && /^\d{4}-\d{2}-\d{2}/.test(dayOrMonth)) return winBackIdeasFor(dayOrMonth, overrides)[0];
  return monthIdea(dayOrMonth);
}

/**
 * stage: 90 or 180; introBlock: the resolved intro:<stage> block; ideaKey and
 * ideaBlock: the season's idea and its resolved text (its rows, small print,
 * button); credit: winBackCredit() — the whole balance, and the part that
 * expires first. The 180-day note carries no offer.
 */
export function buildWinBack({ person, stage, introBlock, ideaKey, ideaBlock, year, overrides = [], credit = null, recipientEmail, now = new Date() }) {
  if (![90, 180].includes(Number(stage))) throw new EngagementBuildError('unknown_stage', `There is no win-back note for ${stage} days.`);
  const note = SEASONAL_NOTES[ideaKey];
  if (!note) throw new EngagementBuildError('unknown_note', `There is no seasonal idea called ${ideaKey}.`);
  assertCopy('customer_win_back', introBlock);
  const values = noteTokenValues(year, overrides);
  const intro = introBlock.fields;
  const idea = ideaBlock?.fields || {};
  const rows = note.rows.length ? pricedRows(ideaKey) : [];
  const bundles = note.bundles?.length ? bundleRows(ideaKey) : [];
  const subject = fillTokens(intro.subject, values);
  const preheader = fillTokens(intro.preheader, values);
  const footer = commercialFooter(recipientEmail);
  let creditCallout = '';
  const balance = Math.max(0, Math.round(Number(credit?.balanceCents) || 0));
  if (balance >= 100) {
    const first = credit.firstExpiresAt ? formatLongDate(credit.firstExpiresAt, { withYear: true, weekday: false }) : null;
    const part = Math.max(0, Math.round(Number(credit.firstExpiringCents) || 0));
    const when = !first || !part ? ''
      : part >= balance ? ` It expires on ${first}.` : ` ${money(part)} of it expires on ${first}.`;
    creditCallout = callout({
      title: `You have ${money(balance)} of AssembleCash`,
      body: esc(`Book with this email address and it comes off your next booking at checkout, up to ${money(ASSEMBLECASH.MAX_REDEEM_CENTS)} per booking.${when}`),
    });
  }
  const body = [
    intro.eyebrow ? eyebrow(fillTokens(intro.eyebrow, values)) : '',
    h1(fillTokens(intro.headline, values)),
    greeting(person.firstName || 'there'),
    renderBodyMarkdown(fillTokens(intro.body, values)),
    rows.length ? priceTable(rows) : '',
    bundles.length ? bundleList(bundles) : '',
    small(esc(winBackSmallPrint(idea.footnote || note.footnote)), { bottom: 20 }),
    creditCallout,
    button(fillTokens(idea.actionLabel || note.actionLabel, values), withQuery(note.path, UTM(`newsletter_win_back_${stage}`, { content: sendMonth(now) }))),
  ].join('');
  return {
    ...finish({ subject, preheader, body, ...footer, category: COMMERCIAL_CATEGORY, notificationType: 'customer_win_back', recipientEmail }),
    rows, bundles, creditCents: balance >= 100 ? balance : 0,
  };
}
