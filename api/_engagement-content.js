/**
 * The words of the customer engagement emails, and the rules every word must
 * pass before it can be saved or sent.
 *
 * What lives here, and nothing else decides:
 *   - the default text of every editable block (seasonal notes, care tips,
 *     win-back introductions), from docs/engagement/seasonal-calendar.md
 *     section 4 and the approved mockups;
 *   - which catalog item each price row reads (never the price itself: the
 *     builders read prices from the catalog by item name at send time, and
 *     refuse when the price differs from the one this text was approved at);
 *   - the real job photos a note may use, with their alt text;
 *   - checkEngagementCopy(): the checks the owner's save endpoint, the tests
 *     and the send run all apply (emojis, the founder's name or "I", words a
 *     customer is never shown, sentences that argue a rule, hardware
 *     promises, discount words, city names, money typed into text, dashes,
 *     unknown placeholders, links, lengths, photos);
 *   - the restricted Markdown the owner writes in (paragraphs, "- " bullets,
 *     **bold**; no links) and placeholder filling;
 *   - resolveBlock(): the newest saved version wins over the default, and a
 *     year's own version wins over the every-year one.
 *
 * Storage: engagement_content_blocks (migration 147). A block nobody edited is
 * its default here (version 0).
 */
import { esc, p, bullets, strong } from './_email-layout.js';
import { findCustomerLanguageViolations, JUSTIFYING_PHRASES } from './_customer-language.js';
import { hardwarePromisesIn } from './_quote-agent.js';
import { hasEmoji, FOUNDER_VOICE } from './_easer-custom-notices.js';
import { ALL_TEXAS_CITIES } from '../scripts/lib/texas-cities.mjs';
import { isEngagementSchemaMissing } from './_email-preferences.js';

/* ---------- photos ---------- */

/** Real job photos a note may carry. Never two live notes with the same photo. */
export const ENGAGEMENT_PHOTOS = Object.freeze({
  'images/real-fitness-home-gym.jpg': 'A home gym with an elliptical, an exercise bike and a cable machine, set up by an AssembleAtEase pro.',
  'images/real-tv-dawg-days.jpg': 'A wall-mounted TV with a soundbar below it, mounted by an AssembleAtEase pro.',
  'images/real-tv-mount-console.jpg': 'A TV mounted above a media console by an AssembleAtEase pro.',
  'images/real-tv-setup-console.jpg': 'A wall-mounted TV above a black media console, set up by an AssembleAtEase pro.',
  'images/real-outdoor-dome-climber.jpg': 'A dome climber assembled in a backyard by an AssembleAtEase pro.',
  'images/real-outdoor-playset-slide.jpg': 'A backyard playset with a slide, assembled by an AssembleAtEase pro.',
  'images/real-outdoor-covered-patio.jpg': 'Outdoor furniture assembled on a covered patio by an AssembleAtEase pro.',
  'images/real-outdoor-patio-gray.jpg': 'Gray patio furniture assembled by an AssembleAtEase pro.',
  'images/real-outdoor-gazebo.png': 'A backyard gazebo assembled by an AssembleAtEase pro.',
  'images/real-outdoor-sectional.png': 'An outdoor sectional assembled by an AssembleAtEase pro.',
  'images/real-outdoor-catio.jpg': 'An outdoor cat enclosure assembled by an AssembleAtEase pro.',
  'images/real-furniture-dresser-white.png': 'A white nine-drawer dresser assembled by an AssembleAtEase pro.',
  'images/real-furniture-dresser-wood.jpg': 'A wood dresser assembled by an AssembleAtEase pro.',
  'images/real-office-home-ldesk.jpg': 'An L-shaped home office desk assembled by an AssembleAtEase pro.',
  'images/real-office-cabinets.jpg': 'Office storage cabinets assembled by an AssembleAtEase pro.',
  'images/real-office-workstations.jpg': 'A row of office workstations assembled by an AssembleAtEase pro.',
  'images/real-smarthome-doorbell-adt.jpg': 'A video doorbell installed beside a front door by an AssembleAtEase pro.',
  'images/real-smarthome-doorbell-vivint.png': 'A smart doorbell installed by an AssembleAtEase pro.',
});

/* ---------- seasonal notes (C3), and the ideas the win-back notes borrow ---------- */

const ITEM_FOOTNOTE = 'Prices are set before you book, plus sales tax. Your pro brings the tools; have the item and all its parts on site.';

/**
 * rows: { label, service, item, approvedPrice, from? } — label is the words in
 * the email; service and item name the catalog line; approvedPrice is the
 * price this text was approved at (refused if the catalog differs).
 * bundles: Room-Ready bundle slugs (their contents are read from the catalog).
 */
export const SEASONAL_NOTES = Object.freeze({
  new_year_setup: Object.freeze({
    label: 'New Year: home gym and home office',
    subject: 'A home gym and home office, ready for January',
    preheader: 'Treadmills, bikes and standing desks assembled at a set price.',
    eyebrow: 'New Year setup',
    headline: 'Ready for the new year',
    body: 'If a treadmill, exercise bike or standing desk arrived over the holidays, we can assemble it and set it up where you want it.',
    rows: Object.freeze([
      { label: 'Treadmill assembly', service: 'Fitness Equipment', item: 'Treadmill assembly', approvedPrice: 219 },
      { label: 'Exercise bike', service: 'Fitness Equipment', item: 'Exercise bike / Peloton-style bike', approvedPrice: 179 },
      { label: 'Standing desk, electric', service: 'Furniture Assembly', item: 'Home standing desk (electric)', approvedPrice: 199 },
      { label: 'Monitor arm, added to a desk', service: 'Office Assembly', item: 'Monitor arm install (desk clamp)', approvedPrice: 39 },
    ]),
    footnote: ITEM_FOOTNOTE,
    actionLabel: 'Book a setup',
    path: '/book',
    photo: 'images/real-fitness-home-gym.jpg',
  }),
  big_game: Object.freeze({
    label: 'Big-game TV mounting',
    subject: 'Your TV on the wall before the big game',
    preheader: "TV mounting at a set price, with your pro's tools.",
    eyebrow: 'Big game TV mounting',
    headline: 'Your TV on the wall before the game',
    body: 'The big game is on {super_bowl_long}. If a new TV is still on its stand, we can mount it before the game.',
    rows: Object.freeze([
      { label: 'TV 41" to 55", standard wall', service: 'Mounting & Hanging', item: 'TV 41"–55" (standard wall)', approvedPrice: 119 },
      { label: 'TV 56" to 65", standard wall', service: 'Mounting & Hanging', item: 'TV 56"–65" (standard wall)', approvedPrice: 149 },
      { label: 'TV 66" to 75", standard wall', service: 'Mounting & Hanging', item: 'TV 66"–75" (standard wall)', approvedPrice: 189 },
      { label: 'Soundbar, added below or above the TV', service: 'Mounting & Hanging', item: 'Soundbar mount (below/above TV)', approvedPrice: 55 },
    ]),
    footnote: "Prices are set before you book, plus sales tax. Your pro brings the tools. Have your TV's wall mount on site, and your pro confirms the placement with you before drilling.",
    actionLabel: 'Book TV mounting',
    path: '/book?service=tv-mounting',
    eventKey: 'super_bowl',
    photo: 'images/real-tv-dawg-days.jpg',
  }),
  spring_outdoor: Object.freeze({
    label: 'Spring outdoor projects',
    subject: 'Backyard projects for spring',
    preheader: 'Playsets, trampolines and outdoor storage, assembled at a set price.',
    eyebrow: 'Spring outdoor projects',
    headline: 'Backyard projects for spring',
    body: 'Spring is a good time to get the backyard ready. Here are three projects at set prices.',
    rows: Object.freeze([
      { label: 'Swing set or playset, priced by the build time in its manual', service: 'Outdoor & Playsets', item: 'Swing set, playset or playhouse (manual says up to 3 hours)', approvedPrice: 219, from: true },
      { label: 'Trampoline, up to 10 ft', service: 'Outdoor & Playsets', item: 'Trampoline assembly (up to 10 ft)', approvedPrice: 319 },
      { label: 'Deck box or outdoor storage bench', service: 'Outdoor & Playsets', item: 'Deck box / outdoor storage bench', approvedPrice: 109 },
    ]),
    footnote: `Gazebos and larger structures are quoted individually. ${ITEM_FOOTNOTE}`,
    actionLabel: 'See outdoor services',
    path: '/book?service=outdoor-playsets',
    photo: 'images/real-outdoor-dome-climber.jpg',
  }),
  move_in_season: Object.freeze({
    label: 'Move-in season',
    subject: 'Moving this summer? Set up a whole room in one visit',
    preheader: 'Room-Ready bundles: a bedroom, living room or office set up together.',
    eyebrow: 'Move-in season',
    headline: 'Set up a whole room in one visit',
    body: 'If you are moving this summer, or helping someone who is, a Room-Ready bundle sets up a whole room in one visit.',
    rows: Object.freeze([]),
    bundles: Object.freeze(['bedroom-ready', 'living-room-ready', 'home-office-ready', 'move-in-ready']),
    footnote: 'Each bundle is priced item by item at our standard prices, shown before you book, plus sales tax.',
    actionLabel: 'See Room-Ready bundles',
    path: '/bundles',
    photo: 'images/real-furniture-dresser-white.png',
  }),
  school_year: Object.freeze({
    label: 'Back to school and college',
    subject: 'Desks, beds and shelves for the new school year',
    preheader: 'Dorm, apartment and study furniture assembled at a set price.',
    eyebrow: 'Back to school',
    headline: 'Ready for the new school year',
    body: 'Getting a student ready for the new school year? We assemble desks, beds and shelves for the bedroom, the dorm or the first apartment.',
    rows: Object.freeze([
      { label: 'Bed frame, twin or full', service: 'Furniture Assembly', item: 'Bed frame — twin / full', approvedPrice: 99 },
      { label: 'Home office chair', service: 'Furniture Assembly', item: 'Home office chair (standard)', approvedPrice: 89 },
      { label: 'Home standing desk, electric', service: 'Furniture Assembly', item: 'Home standing desk (electric)', approvedPrice: 199 },
    ]),
    footnote: ITEM_FOOTNOTE,
    actionLabel: 'Book an assembly',
    path: '/book?service=furniture-assembly',
    photo: 'images/real-office-home-ldesk.jpg',
  }),
  smart_home_fall: Object.freeze({
    label: 'Smart home for fall',
    subject: 'A smart thermostat and doorbell before the cooler months',
    preheader: 'Installed and connected to your phone at a set price.',
    eyebrow: 'Smart home',
    headline: 'A smarter home before the cooler months',
    body: 'Fall is a good time to set up a smart thermostat, a video doorbell or cameras. We install them and connect them to your phone.',
    rows: Object.freeze([
      { label: 'Smart thermostat (Nest, Ecobee, Honeywell)', service: 'Smart Home', item: 'Smart thermostat — Nest, Ecobee, Honeywell', approvedPrice: 99 },
      { label: 'Smart doorbell, wireless', service: 'Smart Home', item: 'Smart doorbell — wireless / battery-powered', approvedPrice: 89 },
      { label: 'Smart doorbell, replacing a wired doorbell', service: 'Smart Home', item: 'Smart doorbell (hardwired replacement)', approvedPrice: 119 },
    ]),
    footnote: 'Prices are set before you book, plus sales tax. Have the device on site.',
    actionLabel: 'Book a smart home setup',
    path: '/book?service=smart-home',
    photo: 'images/real-smarthome-doorbell-adt.jpg',
  }),
  holiday_hosting: Object.freeze({
    label: 'Holiday hosting',
    subject: 'Ready for guests this holiday season',
    preheader: 'Guest beds, dressers and TV mounting before Thanksgiving.',
    eyebrow: 'Holiday hosting',
    headline: 'Ready for guests this holiday season',
    body: 'Hosting this year? We can have a guest bed, a dresser and a mounted TV ready before your guests arrive.',
    rows: Object.freeze([
      { label: 'Bed frame, queen', service: 'Furniture Assembly', item: 'Bed frame — queen', approvedPrice: 119 },
      { label: 'Dresser, up to 6 drawers', service: 'Furniture Assembly', item: 'Dresser (up to 6 drawers)', approvedPrice: 109 },
      { label: 'TV 56" to 65", standard wall', service: 'Mounting & Hanging', item: 'TV 56"–65" (standard wall)', approvedPrice: 149 },
    ]),
    footnote: 'Thanksgiving is {thanksgiving_long}. Choose your day and time at checkout. Prices are set before you book, plus sales tax.',
    actionLabel: 'Book before the holidays',
    path: '/book',
    eventKey: 'thanksgiving',
    photo: 'images/real-furniture-dresser-wood.jpg',
  }),
  gift_assembly: Object.freeze({
    label: 'Gift assembly',
    subject: 'Gifts assembled before the big day',
    preheader: 'Cribs, playsets, trampolines and more, assembled and ready.',
    eyebrow: 'Gift assembly',
    headline: 'Gifts assembled before the big day',
    body: 'If there is a crib, a playset or a trampoline under wraps this year, we can assemble it before the holiday, at a set price.',
    rows: Object.freeze([
      { label: 'Crib or toddler bed', service: 'Furniture Assembly', item: 'Crib / toddler bed', approvedPrice: 99 },
      { label: 'Swing set or playset, priced by the build time in its manual', service: 'Outdoor & Playsets', item: 'Swing set, playset or playhouse (manual says up to 3 hours)', approvedPrice: 219, from: true },
      { label: 'Trampoline, up to 10 ft', service: 'Outdoor & Playsets', item: 'Trampoline assembly (up to 10 ft)', approvedPrice: 319 },
    ]),
    footnote: 'Add a note at checkout if the work needs to stay out of sight of children. Prices are set before you book, plus sales tax.',
    actionLabel: 'Book gift assembly',
    path: '/book',
    eventKey: 'christmas',
    photo: 'images/real-outdoor-playset-slide.jpg',
  }),
});

/**
 * The seasonal idea a win-back note carries, by Central month (1 to 12). A
 * note with an eventKey (the big game, Thanksgiving, Christmas) ends on that
 * day: from then on the next month's idea is used (winBackIdeasFor).
 */
export const WIN_BACK_IDEA_BY_MONTH = Object.freeze({
  1: 'new_year_setup', 2: 'big_game', 3: 'spring_outdoor', 4: 'spring_outdoor',
  5: 'move_in_season', 6: 'move_in_season', 7: 'school_year', 8: 'school_year',
  9: 'smart_home_fall', 10: 'smart_home_fall', 11: 'holiday_hosting', 12: 'gift_assembly',
});

/** The win-back introductions (C5 at 90 days, C6 at 180 days). C6 carries no offer. */
export const WIN_BACK_COPY = Object.freeze({
  90: Object.freeze({
    label: 'Win-back at 90 days',
    subject: 'Ready for your next project?',
    preheader: 'A few projects for this season, at set prices.',
    eyebrow: 'Your next project',
    headline: 'Ready for your next project?',
    body: 'It has been a few months since your last service. Here are a few projects we can take on this season, at set prices.',
  }),
  180: Object.freeze({
    label: 'Win-back at 180 days',
    subject: 'A project idea for this season',
    preheader: "Seasonal projects at set prices, with your pro's tools.",
    eyebrow: 'This season',
    headline: 'A project idea for this season',
    body: 'Here are a few projects we can take on this season, at set prices. Book whenever you are ready.',
  }),
});

/* ---------- care check-in (C1) ---------- */

/** How a service reads in a care check-in, and its care tips block. */
export const CARE_SERVICES = Object.freeze({
  'Furniture Assembly': Object.freeze({ slug: 'furniture', noun: 'furniture assembly', subject: 'How is your new furniture holding up?' }),
  'Mounting & Hanging': Object.freeze({ slug: 'mounting', noun: 'wall mounting', subject: 'How is everything on your wall holding up?' }),
  'Smart Home': Object.freeze({ slug: 'smart-home', noun: 'smart home setup', subject: 'How are your new smart home devices working?' }),
  'Outdoor & Playsets': Object.freeze({ slug: 'outdoor', noun: 'outdoor assembly', subject: 'How is your outdoor setup holding up?' }),
  'Office Assembly': Object.freeze({ slug: 'office', noun: 'office assembly', subject: 'How is your office setup holding up?' }),
  'Fitness Equipment': Object.freeze({ slug: 'fitness', noun: 'fitness equipment assembly', subject: 'How is your fitness equipment holding up?' }),
});
export const CARE_GENERAL = Object.freeze({ slug: 'general', noun: 'service', subject: 'How is everything holding up?' });
/** A mounting job with a TV among its items reads as TV mounting (careServicesFor). */
export const CARE_TV_MOUNTING = Object.freeze({ slug: 'tv-mounting', noun: 'TV mounting', subject: 'How is your mounted TV holding up?' });

export const CARE_TIPS = Object.freeze({
  furniture: [
    '- After the first week of use, check that bolts and cam locks are still snug.',
    '- Keep anti-tip straps attached to the wall, especially with children in the home.',
    '- Lift furniture to move it rather than sliding it across the floor.',
  ].join('\n'),
  mounting: [
    '- After the first week, check that everything we hung is still level and secure.',
    "- Keep the weight on each shelf or rack within its maker's limit.",
    '- Lift framed art off its hook to move it, rather than sliding it along the wall.',
  ].join('\n'),
  'tv-mounting': [
    '- After the first week, check that your TV and anything else we hung are still level.',
    '- Keep extra weight off the TV and its mount.',
    '- On a tilting or full-motion mount, move the TV by its frame, not the screen.',
  ].join('\n'),
  'smart-home': [
    "- Keep each device's app up to date.",
    '- If a device goes offline, restart your Wi-Fi router first, then the device.',
    "- Keep the login for each device's app somewhere safe.",
  ].join('\n'),
  outdoor: [
    '- Check bolts and fasteners after the first few weeks of use, and again each season.',
    '- Follow the weight and age limits in the manual.',
    '- Clear leaves and standing water from the structure after storms.',
  ].join('\n'),
  office: [
    '- After the first week of use, check that bolts, casters and cam locks are still snug.',
    '- Keep cables clear of the legs and moving parts of a standing desk.',
    '- Raise and lower an electric desk with nothing resting against it.',
  ].join('\n'),
  fitness: [
    '- Follow the break-in steps in the manual before heavy use.',
    '- Check the bolts and the frame after the first week of use.',
    '- Keep the equipment on a level surface, and clean it the way the manual describes.',
  ].join('\n'),
  general: [
    '- After the first week, check that everything is still secure and level.',
    "- Follow the care steps in the manufacturer's manual.",
    '- Keep the manual somewhere easy to find.',
  ].join('\n'),
});

/* ---------- the editable blocks ---------- */

/** Block fields, the column each is stored in, and its length limit (the migration's CHECKs). */
export const BLOCK_FIELDS = Object.freeze({
  subject: Object.freeze({ column: 'subject', max: 120, label: 'Subject' }),
  preheader: Object.freeze({ column: 'preheader', max: 90, label: 'Preview line' }),
  eyebrow: Object.freeze({ column: 'eyebrow', max: 60, label: 'Label line' }),
  headline: Object.freeze({ column: 'headline', max: 120, label: 'Headline' }),
  body: Object.freeze({ column: 'body_md', max: 2000, label: 'Text' }),
  footnote: Object.freeze({ column: 'footnote', max: 600, label: 'Small print' }),
  actionLabel: Object.freeze({ column: 'action_label', max: 40, label: 'Button' }),
  photo: Object.freeze({ column: 'photo', max: 200, label: 'Photo' }),
});

const NOTE_TOKENS = Object.freeze(['super_bowl_long', 'thanksgiving_long']);

/** Every editable block, per program: { key, label, fields, required, tokens, yearly, defaults }. */
export const BLOCK_SPECS = Object.freeze({
  customer_care_check_in: Object.freeze([
    ...Object.values(CARE_SERVICES), CARE_TV_MOUNTING, CARE_GENERAL,
  ].map(service => Object.freeze({
    key: `tips:${service.slug}`,
    label: `Care tips: ${service.noun}`,
    fields: Object.freeze(['body']),
    required: Object.freeze(['body']),
    tokens: Object.freeze([]),
    yearly: false,
    bulletsOnly: true,
    defaults: Object.freeze({ body: CARE_TIPS[service.slug] }),
  }))),
  customer_seasonal: Object.freeze(Object.entries(SEASONAL_NOTES).map(([key, note]) => Object.freeze({
    key: `note:${key}`,
    label: note.label,
    fields: Object.freeze(['subject', 'preheader', 'eyebrow', 'headline', 'body', 'footnote', 'actionLabel', 'photo']),
    required: Object.freeze(['subject', 'preheader', 'headline', 'body', 'actionLabel', 'photo']),
    tokens: NOTE_TOKENS,
    yearly: true,
    defaults: Object.freeze({
      subject: note.subject, preheader: note.preheader, eyebrow: note.eyebrow, headline: note.headline,
      body: note.body, footnote: note.footnote, actionLabel: note.actionLabel, photo: note.photo,
    }),
  }))),
  customer_win_back: Object.freeze(Object.entries(WIN_BACK_COPY).map(([stage, copy]) => Object.freeze({
    key: `intro:${stage}`,
    label: copy.label,
    fields: Object.freeze(['subject', 'preheader', 'eyebrow', 'headline', 'body']),
    required: Object.freeze(['subject', 'preheader', 'headline', 'body']),
    tokens: Object.freeze([]),
    yearly: false,
    defaults: Object.freeze({ subject: copy.subject, preheader: copy.preheader, eyebrow: copy.eyebrow, headline: copy.headline, body: copy.body }),
  }))),
  customer_assemblecash_expiring: Object.freeze([]),
});

export function findBlockSpec(programKey, blockKey) {
  return (BLOCK_SPECS[programKey] || []).find(b => b.key === String(blockKey || '')) || null;
}

/* ---------- copy checks ---------- */

const SENTENCES = /(?<=[.!?])\s+/;
// Offers and discount wording: no price in the system honours it, and the
// tone is premium-but-fair. "free of" (free of scratches) is ordinary English.
const DISCOUNT = new RegExp([
  String.raw`\b(?:cheap(?:er|est)?|discount(?:s|ed)?|bargains?|deals?|on sale|sales? event|lowest prices?|budget|clearance|coupons?|promo(?:tion)?s?)\b`,
  String.raw`\b(?:special offers?|limited[- ]time(?: offer)?|last chance|half[- ]price|half off|bogo|buy one|save|saves|saving|savings)\b`,
  String.raw`\b\d+\s?%|\b\d+ percent\b|\bpercent off\b|\b\d+\s?off\b`,
  String.raw`\bfree\b(?!\s+of\b)`,
  String.raw`\bprices?\s+(?:are\s+|is\s+|will\s+)?(?:go(?:es)?|going|rise|rising|increase|increasing)(?:\s+up)?\b|\bbefore (?:the )?prices?\s+(?:rise|increase|go up)\b`,
].join('|'), 'i');
const FIRST_PERSON_EXTRA = /\b(?:my|me|mine|myself)\b/i;
const MONEY_IN_TEXT = /[$¢£€]|\bUSD\b|\b\d+\s?(?:dollars?|bucks)\b/i;
const DASH = /[—–]/;
// Links come from the email itself, never the text; mail apps turn a bare
// domain or a phone number into a link.
const LINK = /\[[^\]]*\]\([^)]*\)|https?:\/\/|\bwww\.|<a\b|\b[a-z0-9-]+\.(?:com|net|org|co|io|us|info|biz)\b|\(?\b\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/i;
// Every pictographic character, the definition the email tests use. The
// legal marks are text, not emoji.
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const hasPictograph = text => hasEmoji(text) || PICTOGRAPH.test(String(text).replace(/[\u00A9\u00AE\u2122]/g, ''));
const HTML_TAG = /<\/?[a-z][^>]*>/i;
const TOKEN = /\{([a-z_]+)\}/g;
// Ordinary words that are also Texas city names, and so are not checked.
const COMMON_WORD_CITIES = new Set(['Manor', 'Temple']);
const CITY_NAMES = [...new Set(ALL_TEXAS_CITIES.map(c => c?.name).filter(name => name && !COMMON_WORD_CITIES.has(name)))];
const CITY = new RegExp(`\\b(?:${CITY_NAMES.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`);

function sentenceWith(text, match) {
  const source = String(text || '');
  return source.split(SENTENCES).find(s => s.includes(match)) || source;
}

/**
 * Every reason a set of fields cannot be saved or sent:
 *   [{ field, rule, message }]
 * message names the exact sentence or word and what to do. Pure. The owner's
 * save endpoint, the tests and the send run call this one function.
 * options: { tokens: allowed placeholder names, required: field names, bulletsOnly,
 *            usedPhotos: Map(photo -> note label) of other notes }
 */
export function checkEngagementCopy(fields = {}, { tokens = [], required = [], bulletsOnly = false, usedPhotos = new Map() } = {}) {
  const problems = [];
  const add = (field, rule, message) => problems.push({ field, rule, message });
  for (const name of required) {
    if (!String(fields[name] ?? '').trim()) add(name, 'required', `${BLOCK_FIELDS[name]?.label || name} is empty. Write it before saving.`);
  }
  for (const [name, raw] of Object.entries(fields)) {
    if (raw == null || raw === '') continue;
    const spec = BLOCK_FIELDS[name];
    if (!spec) { add(name, 'unknown_field', `There is no field called ${name}.`); continue; }
    const text = String(raw);
    const length = [...text].length;
    if (length > spec.max) add(name, 'length', `${spec.label} is ${length} characters. Keep it to ${spec.max} or fewer.`);
    if (name === 'photo') {
      if (!Object.hasOwn(ENGAGEMENT_PHOTOS, text)) add(name, 'photo', 'Choose one of the real job photos in the list.');
      else if (usedPhotos.has(text)) add(name, 'photo_reused', `That photo is already used by "${usedPhotos.get(text)}". Choose another one.`);
      continue;
    }
    if (/[\r\n]/.test(text) && name !== 'body' && name !== 'footnote') add(name, 'one_line', `${spec.label} must be one line.`);
    if (hasPictograph(text)) add(name, 'emoji', `Remove the emoji in: "${sentenceWith(text, text.replace(/[\u00A9\u00AE\u2122]/g, '').match(/\p{Extended_Pictographic}|\p{Emoji_Presentation}|\uFE0F/u)?.[0] || '')}"`);
    const founder = text.match(FOUNDER_VOICE) || text.match(FIRST_PERSON_EXTRA);
    if (founder) add(name, 'first_person', `Write as we, the team, not as one person: "${sentenceWith(text, founder[0].trim())}"`);
    for (const hit of findCustomerLanguageViolations(text)) {
      add(name, 'customer_language', `"${hit.term}" is not shown to customers. Instead, ${hit.say}: "${sentenceWith(text, hit.term)}"`);
    }
    for (const sentence of text.split(SENTENCES)) {
      const phrase = JUSTIFYING_PHRASES.find(re => re.test(sentence));
      if (phrase) add(name, 'explains_rule', `Say the fact without the reason. Remove "${sentence.match(phrase)[0]}" from: "${sentence.trim()}"`);
    }
    for (const promise of hardwarePromisesIn(text)) {
      add(name, 'hardware', `Pros bring tools only. Remove "${promise}" from: "${sentenceWith(text, promise)}"`);
    }
    const discount = text.match(DISCOUNT);
    if (discount) add(name, 'discount', `Keep the tone premium. Remove "${discount[0]}" from: "${sentenceWith(text, discount[0])}"`);
    const city = text.match(CITY);
    if (city) add(name, 'city', `Keep the note city-neutral. Remove "${city[0]}" from: "${sentenceWith(text, city[0])}"`);
    const money = text.match(MONEY_IN_TEXT);
    if (money) add(name, 'money', `Prices come from the catalog, never the text. Remove "${money[0]}" from: "${sentenceWith(text, money[0])}"`);
    const dash = text.match(DASH);
    if (dash) add(name, 'dash', `Use a comma or a period instead of the dash in: "${sentenceWith(text, dash[0])}"`);
    if (LINK.test(text) || HTML_TAG.test(text)) add(name, 'link', 'Links and HTML are added by the email itself. Remove them from the text.');
    for (const [, token] of text.matchAll(TOKEN)) {
      if (!tokens.includes(token)) {
        add(name, 'token', tokens.length
          ? `{${token}} is not a placeholder this text can use. Use ${tokens.map(t => `{${t}}`).join(' or ')}.`
          : `{${token}} is not a placeholder this text can use. This text takes no placeholders.`);
      }
    }
    if (bulletsOnly && name === 'body') {
      const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      if (!lines.length || lines.some(l => !l.startsWith('- '))) add(name, 'bullets', 'Write each tip on its own line, starting with "- ".');
      if (lines.length > 5) add(name, 'bullets', `There are ${lines.length} tips. Keep it to 5 or fewer.`);
    }
  }
  return problems;
}

/* ---------- placeholders and the restricted Markdown ---------- */

export class EngagementBuildError extends Error {
  constructor(code, message, detail = null) { super(message); this.code = code; this.detail = detail; }
}

/** Fills {placeholders}. An unknown or empty one refuses the email (never sent with a gap). */
export function fillTokens(text, values = {}) {
  return String(text ?? '').replace(TOKEN, (whole, name) => {
    const value = values[name];
    if (value == null || String(value).trim() === '') {
      throw new EngagementBuildError('token_missing', `The placeholder {${name}} has no value, so the email was not sent.`, name);
    }
    return String(value);
  });
}

function inline(text) {
  return String(text).split(/\*\*/).map((part, i) => (i % 2 ? strong(part) : esc(part))).join('');
}

/**
 * Restricted Markdown to email html: blank-line paragraphs, "- " bullets and
 * **bold**. Everything is escaped; nothing else is interpreted.
 */
export function renderBodyMarkdown(md) {
  const blocks = String(md || '').replace(/\r\n?/g, '\n').split(/\n\s*\n/).map(b => b.trim()).filter(Boolean);
  return blocks.map(block => {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.every(l => l.startsWith('- '))) return bullets(lines.map(l => inline(l.slice(2).trim())));
    return p(inline(lines.join(' ')));
  }).join('');
}

/** The plain sentences of a block (for previews and checks). */
export function markdownText(md) {
  return String(md || '').replace(/\*\*/g, '').replace(/^\s*-\s+/gm, '');
}

/* ---------- stored versions ---------- */

export const BLOCK_COLUMNS = 'id, program_key, block_key, year, version, subject, preheader, eyebrow, headline, body_md, footnote, action_label, photo, status, saved_by, created_at';

/**
 * Saved versions for these programs: { available, rows }. available false when
 * migration 147 is not applied (every block is its default). Throws otherwise.
 */
export async function loadContentBlocks(sb, programKeys = []) {
  let query = sb.from('engagement_content_blocks').select(BLOCK_COLUMNS);
  if (programKeys.length) query = query.in('program_key', programKeys);
  const { data, error } = await query;
  if (error) {
    if (isEngagementSchemaMissing(error)) return { available: false, rows: [] };
    throw new Error(`saved email text could not be read: ${error.message || error}`);
  }
  return { available: true, rows: data || [] };
}

function rowFields(row) {
  const out = {};
  for (const [name, spec] of Object.entries(BLOCK_FIELDS)) if (row[spec.column] != null) out[name] = row[spec.column];
  return out;
}

/**
 * The text a block sends with: its default, with the newest active saved
 * version on top (that year's own version first, else the every-year one).
 *   { programKey, blockKey, year, fields, version, source: 'default'|'saved', savedAt, savedBy }
 */
export function resolveBlock(rows = [], programKey, blockKey, year = null) {
  const spec = findBlockSpec(programKey, blockKey);
  const defaults = spec ? { ...spec.defaults } : {};
  const active = rows.filter(r => r.program_key === programKey && r.block_key === blockKey && r.status === 'active');
  const newest = list => list.sort((a, b) => Number(b.version) - Number(a.version))[0] || null;
  const own = year != null ? newest(active.filter(r => Number(r.year) === Number(year))) : null;
  const every = newest(active.filter(r => r.year == null));
  const chosen = own || every;
  if (!chosen) return { programKey, blockKey, year: null, fields: defaults, version: 0, source: 'default', savedAt: null, savedBy: null };
  return {
    programKey, blockKey, year: chosen.year ?? null,
    fields: { ...defaults, ...rowFields(chosen) },
    version: Number(chosen.version), source: 'saved', savedAt: chosen.created_at || null, savedBy: chosen.saved_by || null,
  };
}

/** Every version of one block, newest first, for the owner's history. */
export function blockVersions(rows = [], programKey, blockKey) {
  return rows.filter(r => r.program_key === programKey && r.block_key === blockKey)
    .sort((a, b) => Number(b.version) - Number(a.version))
    .map(r => ({ id: r.id, version: Number(r.version), year: r.year ?? null, status: r.status, savedAt: r.created_at || null, savedBy: r.saved_by || null, fields: rowFields(r) }));
}

/** Photos the other seasonal notes use this year: Map(photo -> note label). */
export function photosInUse(rows = [], year, exceptNoteKey = null) {
  const used = new Map();
  for (const key of Object.keys(SEASONAL_NOTES)) {
    if (key === exceptNoteKey) continue;
    const block = resolveBlock(rows, 'customer_seasonal', `note:${key}`, year);
    if (block.fields.photo) used.set(block.fields.photo, SEASONAL_NOTES[key].label);
  }
  return used;
}
