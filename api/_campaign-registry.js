/**
 * The one campaign calendar (docs/decisions/2026-12-25-seasonal-campaigns.md,
 * sections 3 and 4.1). Server-only: no page loads this file. Read it only
 * through api/_campaigns.js (scripts/test-campaign-registry.mjs fails on any
 * other importer).
 *
 * Two kinds:
 *   base    fixed MM-DD windows, inclusive. The six together cover every day of
 *           the year exactly once, Feb 29 included; winter-furniture wraps the
 *           year (12-25 to 02-21). A base cannot be skipped; it is the floor.
 *   moment  dates computed every year from an anchor in
 *           api/_engagement-calendar.js (campaignAnchor: new_year, super_bowl,
 *           thanksgiving, christmas) plus a day offset. A moment outranks the
 *           base under it; on overlap the lower priority number wins.
 *
 * Items are references ({ service, name }) to bookable main items in
 * assets/js/booking-source-of-truth.js, each done by one pro. The first three
 * are the ones shown before "See all". This file holds no price, no colour and
 * no hex: prices come from the catalog when a surface needs them.
 *
 * Copy is customer copy (fact and action, never why; no discount, supply or
 * event-trademark words; no "before <event>" promise). The limits and rules
 * are checked by api/_campaign-copy.js. `es` is served only when
 * SEASON_ES_ENABLED is true and the request asks for Spanish.
 *
 * Photos are real AssembleAtEase job photos (images/real-*). `webp` lists the
 * widths that exist as images/<file>-<width>.webp. `focus` is the CSS
 * object-position; the values are placeholders until the homepage band's
 * screenshots set them (seasonal PR 3). A null photo is the photo-less variant.
 *
 * CTA paths use existing /book parameters only, never a UTM tag.
 *
 * Slugs are also measurement keys: renaming or removing one changes which
 * promotion values booking attribution keeps (cleanPromotion in
 * api/_attribution.js keeps "<slot>:<slug>" only for a slug defined here).
 */

const FURNITURE = 'Furniture Assembly';
const MOUNTING = 'Mounting & Hanging';
const SMART = 'Smart Home';
const FITNESS = 'Fitness Equipment';
const OUTDOOR = 'Outdoor & Playsets';

const item = (service, name) => Object.freeze({ service, name });

export const CAMPAIGNS = Object.freeze([
  // ── Base seasons ────────────────────────────────────────────────────────
  {
    slug: 'winter-furniture', kind: 'base', from: '12-25', to: '02-21',
    title: 'New furniture, assembled', symbol: 'sofa.fill',
    headline: 'New furniture, assembled where it goes.',
    support: 'Sofas, beds, dressers and wardrobes, built by a pro who brings the tools.',
    cta: { label: 'Book assembly', path: '/book?service=furniture-assembly' },
    photo: null,
    items: [
      item(FURNITURE, 'Sectional sofa (L-shape)'),
      item(FURNITURE, 'Bed frame — queen'),
      item(FURNITURE, 'Dresser (up to 6 drawers)'),
      item(FURNITURE, 'Dining table (standard)'),
      item(FURNITURE, 'TV stand / media console'),
      item(FURNITURE, 'IKEA PAX wardrobe (single unit)'),
    ],
    es: {
      title: 'Muebles nuevos, armados',
      headline: 'Muebles nuevos, armados donde van.',
      support: 'Sofás, camas, cómodas y roperos, armados por un profesional que trae las herramientas.',
      ctaLabel: 'Reservar armado',
    },
  },
  {
    slug: 'backyard', kind: 'base', from: '02-22', to: '05-14',
    title: 'Backyard season', symbol: 'tree.fill',
    headline: 'Get the backyard ready.',
    support: 'Playsets, trampolines and patio sets, assembled where they will stand.',
    cta: { label: 'See outdoor assembly', path: '/book?service=outdoor-playsets' },
    photo: {
      file: 'real-outdoor-patio-gray', ext: 'jpg', webp: [640], focus: '50% 60%', heroEligible: false,
      alt: 'Gray patio furniture assembled by an AssembleAtEase pro.',
    },
    items: [
      item(OUTDOOR, 'Swing set, playset or playhouse (manual says up to 3 hours)'),
      item(OUTDOOR, 'Trampoline assembly (up to 10 ft)'),
      item(OUTDOOR, 'Outdoor dining set (table + 4 chairs)'),
      item(OUTDOOR, 'Swing set or playset (manual says 4 to 8 hours)'),
      item(OUTDOOR, 'Outdoor lounge set (sofa + 2 chairs)'),
      item(OUTDOOR, 'Patio umbrella + base'),
    ],
    es: {
      title: 'Temporada de patio',
      headline: 'Prepara tu patio.',
      support: 'Juegos de jardín, trampolines y muebles de patio, armados donde van a quedar.',
      ctaLabel: 'Ver armado de exterior',
    },
  },
  {
    slug: 'summer-outdoor', kind: 'base', from: '05-15', to: '07-05',
    title: 'Grills, patios and move-ins', symbol: 'flame.fill',
    headline: 'Grills, patio sets and move-in furniture, assembled.',
    support: 'Grills and patio sets built, smart thermostats installed, and new-home furniture assembled in one visit.',
    cta: { label: 'Book a setup', path: '/book' },
    photo: {
      file: 'real-outdoor-covered-patio', ext: 'jpg', webp: [640], focus: '50% 50%', heroEligible: false,
      alt: 'Outdoor furniture assembled on a covered patio by an AssembleAtEase pro.',
    },
    items: [
      item(OUTDOOR, 'Grill (gas / charcoal assembly)'),
      item(SMART, 'Smart thermostat — Nest, Ecobee, Honeywell'),
      item(FURNITURE, 'Bed frame — queen'),
      item(OUTDOOR, 'Outdoor dining set (table + 6+ chairs)'),
      item(OUTDOOR, 'Adirondack chairs (per 2)'),
      item(FURNITURE, 'Sectional sofa (L-shape)'),
    ],
    es: {
      title: 'Asadores, patios y mudanzas',
      headline: 'Asadores, muebles de patio y de mudanza, armados.',
      support: 'Asadores y muebles de patio armados, termostatos inteligentes instalados y muebles de casa nueva, en una visita.',
      ctaLabel: 'Reservar',
    },
  },
  {
    slug: 'back-to-school', kind: 'base', from: '07-06', to: '08-31',
    title: 'Move-in and back to school', symbol: 'backpack.fill',
    headline: 'Ready for the new school year.',
    support: 'Beds, desks and shelves for the dorm or the first apartment, and a thermostat or doorbell for the new home.',
    cta: { label: 'Book assembly', path: '/book?service=furniture-assembly' },
    photo: {
      file: 'real-furniture-bed-paneled', ext: 'png', webp: [400], focus: '50% 26%', heroEligible: false,
      alt: 'Paneled bed frame assembled and ready for a mattress.',
    },
    items: [
      item(FURNITURE, 'Bed frame — twin / full'),
      item(FURNITURE, 'Home desk (simple, flat-pack)'),
      item(FURNITURE, 'Bunk bed / loft bed'),
      item(SMART, 'Smart thermostat — Nest, Ecobee, Honeywell'),
      item(SMART, 'Smart doorbell — wireless / battery-powered'),
      item(FURNITURE, 'Home bookcase / shelving unit (up to 5 shelves)'),
    ],
    es: {
      title: 'Mudanza y regreso a clases',
      headline: 'Listos para el nuevo año escolar.',
      support: 'Camas, escritorios y repisas para el dormitorio o el primer departamento, y un termostato o timbre para tu casa.',
      ctaLabel: 'Reservar armado',
    },
  },
  {
    slug: 'fall-at-home', kind: 'base', from: '09-01', to: '10-31',
    title: 'TV and smart home for fall', symbol: 'house.fill',
    headline: 'TV and smart home, set up for fall.',
    support: 'TVs mounted, thermostats and doorbells installed and connected to your phone, fire pits assembled.',
    cta: { label: 'Book a setup', path: '/book?service=smart-home' },
    photo: {
      file: 'real-smarthome-doorbell-vivint', ext: 'png', webp: [640, 1024], focus: '50% 50%', heroEligible: false,
      alt: 'A smart doorbell installed by an AssembleAtEase pro.',
    },
    items: [
      item(MOUNTING, 'TV 56"–65" (standard wall)'),
      item(SMART, 'Smart thermostat — Nest, Ecobee, Honeywell'),
      item(SMART, 'Smart doorbell — wireless / battery-powered'),
      item(MOUNTING, 'TV 66"–75" (standard wall)'),
      item(SMART, 'Camera system — 2 cameras'),
      item(OUTDOOR, 'Fire pit (assembly only)'),
    ],
    es: {
      title: 'TV y casa inteligente en otoño',
      headline: 'TV y casa inteligente, listas para el otoño.',
      support: 'TVs montadas, termostatos y timbres instalados y conectados a tu teléfono, y fogateros armados.',
      ctaLabel: 'Reservar',
    },
  },
  {
    slug: 'holiday-hosting', kind: 'base', from: '11-01', to: '12-24',
    title: 'Ready for holiday guests', symbol: 'bed.double.fill',
    headline: 'Ready for guests this holiday season.',
    support: 'Guest beds, dining sets and a mounted TV, set up for your guests.',
    cta: { label: 'Book a setup', path: '/book?service=furniture-assembly' },
    cue: { anchor: 'thanksgiving', text: 'Thanksgiving is {anchor_long}.', es: 'Acción de Gracias es el {anchor_long}.' },
    photo: {
      file: 'real-furniture-dresser-white', ext: 'png', webp: [640, 1200], focus: '50% 50%', heroEligible: false,
      alt: 'A white nine-drawer dresser assembled by an AssembleAtEase pro.',
    },
    items: [
      item(FURNITURE, 'Bed frame — queen'),
      item(FURNITURE, 'Sleeper sofa / sofa bed'),
      item(FURNITURE, 'Dining table (extendable / large)'),
      item(FURNITURE, 'Dining chairs (set of 4–6)'),
      item(MOUNTING, 'TV 56"–65" (standard wall)'),
      item(OUTDOOR, 'Fire pit (assembly only)'),
    ],
    es: {
      title: 'Listos para tus invitados',
      headline: 'Listos para tus invitados en estas fiestas.',
      support: 'Camas para invitados, comedores y una TV montada, listos para tus invitados.',
      ctaLabel: 'Reservar',
    },
  },

  // ── Moments ─────────────────────────────────────────────────────────────
  {
    slug: 'after-christmas', kind: 'moment', priority: 1,
    start: { anchor: 'christmas', offset: 0 }, end: { anchor: 'christmas', offset: 9 },
    edges: { minStart: { anchor: 'christmas', offset: 0, refusal: 'Unwrapped gifts starts on Christmas Day' } },
    title: 'Unwrapped gifts, assembled', symbol: 'shippingbox.fill',
    headline: 'Unwrapped something that needs building?',
    support: 'Trampolines, playsets, treadmills and TVs, assembled or mounted. Your pro brings the tools.',
    // Becomes /holiday-gift-assembly when that page is published (seasonal PR 6).
    cta: { label: 'Book assembly', path: '/book' },
    photo: {
      file: 'real-outdoor-dome-climber', ext: 'jpg', webp: [], focus: '50% 35%', heroEligible: false,
      alt: 'A dome climber assembled in a backyard by an AssembleAtEase pro.',
    },
    items: [
      item(OUTDOOR, 'Trampoline assembly (11–14 ft)'),
      item(OUTDOOR, 'Swing set, playset or playhouse (manual says up to 3 hours)'),
      item(FITNESS, 'Treadmill assembly'),
      item(FITNESS, 'Exercise bike / Peloton-style bike'),
      item(OUTDOOR, 'Basketball hoop assembly (portable)'),
      item(MOUNTING, 'TV 56"–65" (standard wall)'),
    ],
    es: {
      title: 'Regalos abiertos, armados',
      headline: '¿Abriste algo que hay que armar?',
      support: 'Trampolines, juegos de jardín, caminadoras y TVs, armados o montados. Tu profesional trae las herramientas.',
      ctaLabel: 'Reservar armado',
    },
  },
  {
    slug: 'holiday-gifts', kind: 'moment', priority: 2,
    start: { anchor: 'thanksgiving', offset: 8 }, end: { anchor: 'christmas', offset: -1 },
    edges: { maxEnd: { anchor: 'christmas', offset: -1, refusal: 'Holiday gifts ends on Christmas Eve' } },
    title: 'Holiday gifts, assembled', symbol: 'gift.fill',
    headline: 'Holiday gifts, built and ready.',
    support: 'Trampolines, playsets, bunk beds and exercise bikes, built where they go. Add a checkout note to keep it a surprise.',
    cue: { anchor: 'christmas', text: 'Christmas is {anchor_long}.', es: 'Navidad es el {anchor_long}.' },
    // Becomes /holiday-gift-assembly when that page is published (seasonal PR 6).
    cta: { label: 'Book gift assembly', path: '/book' },
    photo: {
      file: 'real-outdoor-playset-slide', ext: 'jpg', webp: [], focus: '50% 45%', heroEligible: false,
      alt: 'A backyard playset with a slide, assembled by an AssembleAtEase pro.',
    },
    items: [
      item(OUTDOOR, 'Trampoline assembly (11–14 ft)'),
      item(OUTDOOR, 'Swing set, playset or playhouse (manual says up to 3 hours)'),
      item(OUTDOOR, 'Basketball hoop assembly (portable)'),
      item(FURNITURE, 'Bunk bed / loft bed'),
      item(FITNESS, 'Exercise bike / Peloton-style bike'),
      item(OUTDOOR, 'Trampoline assembly (up to 10 ft)'),
    ],
    es: {
      title: 'Regalos de fiestas, armados',
      headline: 'Regalos de fiestas, armados y listos.',
      support: 'Trampolines, juegos de jardín, literas y bicicletas fijas, armados donde van. Deja una nota al pagar y será sorpresa.',
      ctaLabel: 'Reservar armado',
    },
  },
  {
    slug: 'new-tv-week', kind: 'moment', priority: 3,
    start: { anchor: 'thanksgiving', offset: 0 }, end: { anchor: 'thanksgiving', offset: 7 },
    edges: {},
    title: 'Your new TV, on the wall', symbol: 'tv.fill',
    headline: 'New TV this week? Have it mounted.',
    support: 'TVs mounted with the cords hidden, plus treadmills assembled and thermostats installed. Your pro brings the tools.',
    cta: { label: 'Book TV mounting', path: '/book?service=tv-mounting' },
    // Photo-less until the screen-blurred derivative of real-tv-dawg-days
    // exists (seasonal PR 3); the original shows broadcast marks.
    photo: null,
    items: [
      item(MOUNTING, 'TV 56"–65" (standard wall)'),
      item(MOUNTING, 'TV 66"–75" (standard wall)'),
      item(MOUNTING, 'TV 76"–85" (standard wall)'),
      item(FITNESS, 'Treadmill assembly'),
      item(MOUNTING, 'In-wall cord concealment'),
      item(SMART, 'Smart thermostat — Nest, Ecobee, Honeywell'),
    ],
    es: {
      title: 'Tu TV nueva, en la pared',
      headline: '¿TV nueva esta semana? Te la montamos.',
      support: 'TVs montadas con los cables ocultos, caminadoras armadas y termostatos instalados. Tu profesional trae las herramientas.',
      ctaLabel: 'Reservar instalación',
    },
  },
  {
    slug: 'big-game', kind: 'moment', priority: 4,
    start: { anchor: 'super_bowl', offset: -14 }, end: { anchor: 'super_bowl', offset: -1 },
    edges: {},
    // Its dates move only with the big game date itself (event super_bowl).
    moveWith: 'super_bowl',
    title: 'TV on the wall for the big game', symbol: 'football.fill',
    headline: 'Your TV on the wall for the big game.',
    support: "TV mounting and cord concealment, done with your pro's tools. Have your wall mount on site.",
    cue: { anchor: 'super_bowl', text: 'The big game is {anchor_long}.', es: 'El gran partido es el {anchor_long}.' },
    cta: { label: 'Book TV mounting', path: '/book?service=tv-mounting' },
    photo: {
      file: 'real-tv-setup-console', ext: 'jpg', webp: [640, 1086], focus: '50% 40%', heroEligible: false,
      alt: 'A wall-mounted TV above a black media console, set up by an AssembleAtEase pro.',
    },
    items: [
      item(MOUNTING, 'TV 56"–65" (standard wall)'),
      item(MOUNTING, 'TV 66"–75" (standard wall)'),
      item(MOUNTING, 'TV 76"–85" (standard wall)'),
      item(MOUNTING, 'In-wall cord concealment'),
      item(MOUNTING, 'Surface cord cover (raceway, up to 6 ft)'),
      item(SMART, 'TV streaming device setup (Apple TV, Roku, Fire)'),
    ],
    es: {
      title: 'TV montada para el gran partido',
      headline: 'Tu TV en la pared para el gran partido.',
      support: 'Instalación de TV y cables ocultos, con las herramientas de tu profesional. Ten tu soporte de pared en casa.',
      ctaLabel: 'Reservar instalación',
    },
  },
  {
    slug: 'new-year', kind: 'moment', priority: 5,
    start: { anchor: 'new_year', offset: 0 }, end: { anchor: 'super_bowl', offset: -15 },
    edges: {},
    title: 'New year: home gym and office', symbol: 'dumbbell.fill',
    headline: 'Set up for the new year.',
    support: 'Treadmills, bikes, racks and standing desks, assembled in the room where you will use them.',
    cta: { label: 'Book a setup', path: '/book?service=fitness-equipment' },
    photo: {
      file: 'real-fitness-home-gym', ext: 'jpg', webp: [640, 1200], focus: '50% 50%', heroEligible: true,
      alt: 'A home gym with an elliptical, an exercise bike and a cable machine, set up by an AssembleAtEase pro.',
    },
    items: [
      item(FITNESS, 'Treadmill assembly'),
      item(FITNESS, 'Exercise bike / Peloton-style bike'),
      item(FITNESS, 'Rowing machine'),
      item(FITNESS, 'Power rack / squat rack'),
      item(FURNITURE, 'Home standing desk (electric)'),
      item(FURNITURE, 'Home office chair (standard)'),
    ],
    es: {
      title: 'Año nuevo: gimnasio y oficina',
      headline: 'Todo armado para el año nuevo.',
      support: 'Caminadoras, bicicletas, racks y escritorios de pie, armados en el cuarto donde los vas a usar.',
      ctaLabel: 'Reservar',
    },
  },
].map(deepFreeze));

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}
