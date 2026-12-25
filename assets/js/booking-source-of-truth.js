// Booking catalog — source of truth for service subcategories, pricing, and ZIP range.
// Prices reflect realistic Austin market rates. Booking totals add the flat
// service call fee, tax, and launch minimum guardrails in the booking/pricing flow.

window.AAE_BOOKING_SOURCE = {
  serviceArea: {
    city: 'Texas',
    state: 'TX',
    label: 'Statewide Texas service',
    statewideTexas: true,
    // zipPrefixes/zipCodes describe the AUTO-DISPATCH area (Austin, San
    // Antonio and Greater Houston 770-775), not who may book. Booking is open
    // statewide; anything outside this area books but needs owner assignment.
    // Mirrors AUTOMATIC_DISPATCH_ZIP_PREFIXES / AUTOMATIC_DISPATCH_ZIPS in
    // api/_source-of-truth.js; scripts/test-dispatch-area-parity.mjs fails if
    // they drift.
    zipPrefixes: ['782', '787', '770', '771', '772', '773', '774', '775'],
    // Greater Houston's service-call zone label. Mirrors
    // HOUSTON_MARKET_ZIP_PREFIXES (same parity test).
    houstonZipPrefixes: ['770', '771', '772', '773', '774', '775'],
    zipCodes: [
      // Austin suburbs
      '78610', '78613', '78626', '78628', '78630', '78633', '78634',
      '78640', '78641', '78645', '78646', '78653', '78660', '78664',
      '78665', '78680', '78681', '78682', '78683', '78691',
      // San Antonio metro towns outside the 782 prefix
      '78006', '78015', '78108', '78130', '78132', '78148', '78154',
    ],
  },
  // Same-day service fee — the SERVER is the single source of truth. book.html
  // fetches /api/booking-config on load and overwrites this from the real
  // SAME_DAY_ENABLED value, so the preview can never drift from what the server
  // charges. This hardcoded value is only a SAFE (disabled) fallback until that
  // fetch resolves — there is no longer a second flag to keep in sync by hand.
  // minLeadMinutes applies to today's windows whether or not the fee is on; the
  // fallback must equal SAME_DAY_MIN_LEAD_MINUTES (scripts/test-same-day-lead-time.mjs).
  sameDay: {
    enabled: false,
    feeCents: 6900,
    minLeadMinutes: 180,
  },
  // Room-Ready bundles — curated OUTCOMES built from existing catalog items.
  // Each `included`/`optionalAddons` entry references a real {service, name} in
  // `subcategories` below, so a bundle is priced exactly like hand-picked items —
  // no separate bundle pricing and no duplicate money truth. `/book?bundle=<slug>`
  // pre-selects the included items via toggleItem(); optional add-ons are suggested,
  // never auto-added. Copy is benefit-led and location-neutral (brand-level).
  bundles: [
    {
      id: 'bedroom-ready', slug: 'bedroom-ready', name: 'Bedroom Ready',
      outcome: 'Bed built, dresser assembled, nightstand placed — the bedroom handled in one visit.',
      active: true, displayOrder: 1,
      included: [
        { service: 'Furniture Assembly', name: 'Bed frame — queen' },
        { service: 'Furniture Assembly', name: 'Dresser (up to 6 drawers)' },
        { service: 'Furniture Assembly', name: 'Nightstand (single)' },
      ],
      optionalAddons: [
        { service: 'Office Assembly', name: 'Wall anchoring / anti-tip hardware' },
      ],
      seoTitle: 'Bedroom Ready Setup: Bed, Dresser and Nightstand Assembly | AssembleAtEase',
      seoDescription: 'Get the whole bedroom set up in one visit — bed frame, dresser, and nightstand assembled with flat, upfront pricing. No charge until the job is done.',
    },
    {
      id: 'living-room-ready', slug: 'living-room-ready', name: 'Living Room Ready',
      outcome: 'TV mounted, media console built, cords tidied — a living room that looks finished.',
      active: true, displayOrder: 2,
      included: [
        { service: 'Mounting & Hanging', name: 'TV 41"–55" (standard wall)' },
        { service: 'Furniture Assembly', name: 'TV stand / media console' },
      ],
      optionalAddons: [
        { service: 'Mounting & Hanging', name: 'In-wall cord concealment' },
      ],
      seoTitle: 'Living Room Ready: TV Mounting and Media Console Setup | AssembleAtEase',
      seoDescription: 'TV mounted, entertainment console assembled, and cords cleaned up in one visit. Flat, upfront pricing and no charge until the job is done.',
    },
    {
      id: 'home-office-ready', slug: 'home-office-ready', name: 'Home Office Ready',
      outcome: 'Desk and chair built, cables managed — sit down and get to work.',
      active: true, displayOrder: 3,
      included: [
        { service: 'Office Assembly', name: 'Desk (simple flat-pack)' },
        { service: 'Office Assembly', name: 'Office chair (standard)' },
      ],
      optionalAddons: [
        { service: 'Office Assembly', name: 'Monitor arm install (desk clamp)' },
        { service: 'Office Assembly', name: 'Cable management / cord routing' },
      ],
      seoTitle: 'Home Office Ready: Desk, Chair and Cable Setup | AssembleAtEase',
      seoDescription: 'Desk assembled, chair built, monitor arm and cables handled — your home office ready to work in one visit. Flat pricing, no charge until done.',
    },
    {
      id: 'move-in-ready', slug: 'move-in-ready', name: 'Move-In Setup',
      outcome: 'New place, handled — bed, sofa, and TV set up so you can settle in. Add anything else you need.',
      active: true, displayOrder: 4,
      included: [
        { service: 'Furniture Assembly', name: 'Bed frame — queen' },
        { service: 'Furniture Assembly', name: 'Sofa (2–3 seat, standard)' },
        { service: 'Mounting & Hanging', name: 'TV 41"–55" (standard wall)' },
      ],
      optionalAddons: [],
      seoTitle: 'Move-In Setup: Furniture, TV and Home Setup After Moving | AssembleAtEase',
      seoDescription: 'Just moved? Get furniture assembled, your TV mounted, and your new place set up in one visit. Add as much as you need with flat, upfront pricing.',
    },
    {
      id: 'smart-entry-setup', slug: 'smart-entry-setup', name: 'Smart Entry Setup',
      outcome: 'Video doorbell, smart lock, and a camera installed and set up on your phone.',
      active: true, displayOrder: 5,
      included: [
        { service: 'Smart Home', name: 'Smart doorbell — wireless / battery-powered' },
        { service: 'Smart Home', name: 'Smart lock — deadbolt replacement' },
        { service: 'Smart Home', name: 'Indoor security camera (plug-in)' },
      ],
      optionalAddons: [],
      seoTitle: 'Smart Entry Setup: Video Doorbell, Smart Lock and Camera | AssembleAtEase',
      seoDescription: 'Video doorbell, smart lock, and security camera installed and configured on your phone in one visit. Flat pricing, no charge until the job is done.',
    },
    {
      id: 'nursery-setup', slug: 'nursery-setup', name: 'Nursery Setup',
      outcome: 'Crib, dresser, and storage built and anchored — the nursery ready for baby.',
      active: true, displayOrder: 6,
      included: [
        { service: 'Furniture Assembly', name: 'Crib / toddler bed' },
        { service: 'Furniture Assembly', name: 'Dresser (up to 6 drawers)' },
        { service: 'Furniture Assembly', name: 'Toy storage / cube organizer' },
      ],
      optionalAddons: [
        { service: 'Office Assembly', name: 'Wall anchoring / anti-tip hardware' },
      ],
      seoTitle: 'Nursery Setup: Crib, Dresser and Storage Assembly | AssembleAtEase',
      seoDescription: 'Crib, dresser, and nursery storage assembled and safely anchored in one visit. Flat, upfront pricing and no charge until the job is done.',
    },
  ],
  // Seasonal picks for the app's Home: one season at a time, chosen on the server
  // by today's date in Central time (api/booking/catalog.js activeSeason). Each
  // item is a real {service, name} in `subcategories`, priced exactly as booked;
  // from/to are MM-DD, inclusive. Every day of the year belongs to one season.
  // symbol is an SF Symbol name the app draws beside the title.
  seasons: [
    {
      slug: 'new-year-home-gym', title: 'New year, home gym', symbol: 'dumbbell.fill', from: '01-01', to: '01-30',
      items: [
        { service: 'Fitness Equipment', name: 'Treadmill assembly' },
        { service: 'Fitness Equipment', name: 'Exercise bike / Peloton-style bike' },
        { service: 'Fitness Equipment', name: 'Rowing machine' },
        { service: 'Fitness Equipment', name: 'Weight bench' },
        { service: 'Fitness Equipment', name: 'Power rack / squat rack' },
      ],
    },
    {
      // The two weeks before the 2027 big game (Sun Feb 14).
      slug: 'big-game', title: 'TV on the wall for the big game', symbol: 'football.fill', from: '01-31', to: '02-13',
      items: [
        { service: 'Mounting & Hanging', name: 'TV 56"–65" (standard wall)' },
        { service: 'Mounting & Hanging', name: 'TV 66"–75" (standard wall)' },
        { service: 'Mounting & Hanging', name: 'TV 76"–85" (standard wall)' },
        { service: 'Mounting & Hanging', name: 'In-wall cord concealment' },
        { service: 'Mounting & Hanging', name: 'Surface cord cover (raceway, up to 6 ft)' },
        { service: 'Smart Home', name: 'TV streaming device setup (Apple TV, Roku, Fire)' },
      ],
    },
    {
      slug: 'winter-furniture', title: 'New furniture, assembled', symbol: 'sofa.fill', from: '02-14', to: '02-29',
      items: [
        { service: 'Furniture Assembly', name: 'Sectional sofa (L-shape)' },
        { service: 'Furniture Assembly', name: 'Bed frame — queen' },
        { service: 'Furniture Assembly', name: 'Dresser (up to 6 drawers)' },
        { service: 'Furniture Assembly', name: 'Dining table (standard)' },
        { service: 'Furniture Assembly', name: 'TV stand / media console' },
        { service: 'Furniture Assembly', name: 'IKEA PAX wardrobe (single unit)' },
      ],
    },
    {
      slug: 'backyard-season', title: 'Backyard season', symbol: 'tree.fill', from: '03-01', to: '05-31',
      items: [
        { service: 'Outdoor & Playsets', name: 'Swing set, playset or playhouse (manual says up to 3 hours)' },
        { service: 'Outdoor & Playsets', name: 'Swing set or playset (manual says 4 to 8 hours)' },
        { service: 'Outdoor & Playsets', name: 'Trampoline assembly (up to 10 ft)' },
        { service: 'Outdoor & Playsets', name: 'Grill (gas / charcoal assembly)' },
        { service: 'Outdoor & Playsets', name: 'Outdoor dining set (table + 4 chairs)' },
        { service: 'Outdoor & Playsets', name: 'Patio umbrella + base' },
      ],
    },
    {
      slug: 'beat-the-heat', title: 'Beat the heat', symbol: 'thermometer.sun.fill', from: '06-01', to: '07-14',
      items: [
        { service: 'Smart Home', name: 'Smart thermostat — Nest, Ecobee, Honeywell' },
        { service: 'Smart Home', name: 'Smart AC controller (window / mini-split)' },
        { service: 'Smart Home', name: 'Smart vent install (per vent)' },
        { service: 'Mounting & Hanging', name: 'Cellular shade / roller shade install (per window)' },
        { service: 'Mounting & Hanging', name: 'Motorized blind / shade install (per window)' },
      ],
    },
    {
      slug: 'back-to-school', title: 'Back to school', symbol: 'backpack.fill', from: '07-15', to: '08-31',
      items: [
        { service: 'Furniture Assembly', name: 'Home desk (simple, flat-pack)' },
        { service: 'Furniture Assembly', name: 'Home office chair (standard)' },
        { service: 'Furniture Assembly', name: 'Home bookcase / shelving unit (up to 5 shelves)' },
        { service: 'Furniture Assembly', name: 'Bunk bed / loft bed' },
        { service: 'Furniture Assembly', name: 'Bed frame — twin / full' },
      ],
    },
    {
      slug: 'game-day-ready', title: 'Game day ready', symbol: 'football.fill', from: '09-01', to: '11-14',
      items: [
        { service: 'Mounting & Hanging', name: 'TV 56"–65" (standard wall)' },
        { service: 'Mounting & Hanging', name: 'TV 66"–75" (standard wall)' },
        { service: 'Mounting & Hanging', name: 'In-wall cord concealment' },
        { service: 'Smart Home', name: 'TV streaming device setup (Apple TV, Roku, Fire)' },
        { service: 'Furniture Assembly', name: 'Bar stool (per 2 stools)' },
      ],
    },
    {
      slug: 'holiday-gifts', title: 'Holiday gifts, assembled', symbol: 'gift.fill', from: '11-15', to: '12-24',
      items: [
        { service: 'Outdoor & Playsets', name: 'Swing set, playset or playhouse (manual says up to 3 hours)' },
        { service: 'Outdoor & Playsets', name: 'Swing set or playset (manual says 4 to 8 hours)' },
        { service: 'Outdoor & Playsets', name: 'Trampoline assembly (up to 10 ft)' },
        { service: 'Outdoor & Playsets', name: 'Basketball hoop assembly (portable)' },
        { service: 'Fitness Equipment', name: 'Exercise bike / Peloton-style bike' },
        { service: 'Furniture Assembly', name: 'Bunk bed / loft bed' },
      ],
    },
    {
      // Christmas Day through Dec 31: gifts that arrived in a box.
      slug: 'after-christmas', title: 'Unwrapped gifts, assembled', symbol: 'shippingbox.fill', from: '12-25', to: '12-31',
      items: [
        { service: 'Outdoor & Playsets', name: 'Trampoline assembly (11–14 ft)' },
        { service: 'Outdoor & Playsets', name: 'Swing set, playset or playhouse (manual says up to 3 hours)' },
        { service: 'Fitness Equipment', name: 'Treadmill assembly' },
        { service: 'Fitness Equipment', name: 'Exercise bike / Peloton-style bike' },
        { service: 'Outdoor & Playsets', name: 'Basketball hoop assembly (portable)' },
        { service: 'Mounting & Hanging', name: 'TV 56"–65" (standard wall)' },
      ],
    },
  ],
  subcategories: {
    'Furniture Assembly': [
      { group: 'Seating & Sofas', items: [
        { name: 'Accent chair / armchair', price: 89 },
        { name: 'Sofa (2–3 seat, standard)', price: 119 },
        { name: 'Sectional sofa (L-shape)', price: 159, popular: true },
        { name: 'Sectional sofa (U-shape / oversized)', price: 219 },
        { name: 'Sleeper sofa / sofa bed', price: 139 },
        { name: 'Ottoman (storage)', price: 79 },
        { name: 'Bench (entryway or bedroom)', price: 79 }
      ]},
      { group: 'Bedroom', items: [
        { name: 'Bed frame — twin / full', price: 99 },
        { name: 'Bed frame — queen', price: 119, popular: true },
        { name: 'Bed frame — king / cal king', price: 139 },
        { name: 'Bed frame with storage drawers', price: 159 },
        { name: 'Platform bed with upholstered headboard', price: 169 },
        { name: 'Bunk bed / loft bed', price: 229 },
        { name: 'Trundle bed', price: 129 },
        { name: 'Crib / toddler bed', price: 99 },
        { name: 'Nightstand (single)', price: 79 },
        { name: 'Dresser (up to 6 drawers)', price: 109 },
        { name: 'Dresser (7+ drawers / double)', price: 149 },
        { name: 'Wardrobe / armoire (freestanding)', price: 129 },
        { name: 'IKEA PAX wardrobe (single unit)', price: 199, popular: true },
        { name: 'IKEA PAX wardrobe (per additional unit)', price: 99, addon: true },
        { name: 'Vanity with mirror', price: 119 }
      ]},
      { group: 'Home Office Furniture', items: [
        { name: 'Home desk (simple, flat-pack)', price: 99 },
        { name: 'Home desk (L-shape / corner)', price: 129 },
        { name: 'Home standing desk (electric)', price: 199 },
        { name: 'Home office chair (standard)', price: 89 },
        { name: 'Home bookcase / shelving unit (up to 5 shelves)', price: 99 },
        { name: 'Home bookcase / shelving unit (6+ shelves)', price: 129 },
        { name: 'Home file cabinet (2–4 drawer)', price: 89 }
      ]},
      { group: 'Dining & Kitchen', items: [
        { name: 'Dining table (standard)', price: 109 },
        { name: 'Dining table (extendable / large)', price: 129 },
        { name: 'Dining chairs (per 2 chairs)', price: 69 },
        { name: 'Dining chairs (set of 4–6)', price: 109 },
        { name: 'Bar stool (per 2 stools)', price: 69 },
        { name: 'Kitchen island (freestanding)', price: 119 },
        { name: 'China cabinet / hutch', price: 159 },
        { name: 'Buffet / sideboard', price: 119 }
      ]},
      { group: 'Living Room', items: [
        { name: 'Coffee table (simple)', price: 89 },
        { name: 'Coffee table (lift-top / storage)', price: 99 },
        { name: 'Side / end table', price: 69 },
        { name: 'TV stand / media console', price: 109 },
        { name: 'Entertainment center (large)', price: 179 },
        { name: 'Console table', price: 89 }
      ]},
      { group: 'Storage & Entryway', items: [
        { name: 'Storage cabinet / pantry cabinet', price: 109 },
        { name: 'Shoe cabinet / entryway organizer', price: 89 },
        { name: 'Closet organizer system (basic kit)', price: 149 },
        { name: 'Bathroom cabinet / over-toilet storage', price: 89 },
        { name: 'Toy storage / cube organizer', price: 79 }
      ]},
      { group: 'Add-ons', items: [
        { name: 'Furniture disposal (per piece)', price: 49, addon: true, tags: ['convenience'], recoLabel: 'Haul away old furniture', recoWhy: 'We take the old piece' },
        { name: 'Move to another room (per piece)', price: 35, addon: true, tags: ['convenience'], recoLabel: 'Move it to another room', recoWhy: 'Placed exactly where you want' },
        { name: 'Broken hardware repair / replacement', price: 39, addon: true }
      ]}
    ],
    'Mounting & Hanging': [
      { group: 'TV Mounting by Size', items: [
        { name: 'TV up to 40" (standard wall)', price: 99 },
        { name: 'TV 41"–55" (standard wall)', price: 119, popular: true },
        { name: 'TV 56"–65" (standard wall)', price: 149 },
        { name: 'TV 66"–75" (standard wall)', price: 189 },
        { name: 'TV 76"–85" (standard wall)', price: 229 },
        { name: 'TV 86"+ / commercial display', price: 249 },
        { name: 'Second TV (same visit)', price: 69, addon: true, tags: ['convenience'], appliesTo: ['tv'], recoLabel: 'Add a second TV', recoWhy: 'Cheaper than booking another trip' }
      ]},
      { group: 'Wall Type Upgrades', items: [
        // Masonry needs a hammer drill, masonry bits, concrete anchors and the
        // extra labour that goes with them, and it is unforgiving if done
        // wrong. Was 75, well under the 100-150 the trade charges.
        { name: 'Brick or concrete wall', price: 110, addon: true },
        { name: 'Tile wall', price: 65, addon: true },
        { name: 'Steel stud / metal framing', price: 55, addon: true },
        // The hardest mount on the menu: height, heat exposure, stone or brick,
        // ladder work and awkward cable routing. Was 85, against a trade rate
        // of 125-200.
        { name: 'Above fireplace mount', price: 175, addon: true }
      ]},
      { group: 'Cable & Cord Management', items: [
        { name: 'Surface cord cover (raceway, up to 6 ft)', price: 89, tags: ['upgrade'], appliesTo: ['tv'], recoLabel: 'Hide the cords', recoWhy: 'Cleaner finish without opening drywall' },
        { name: 'In-wall cord concealment', price: 199, popular: true, tags: ['upgrade'], appliesTo: ['tv'], recoLabel: 'In-wall cord concealment', recoWhy: 'Premium clean look for mounted TVs' },
        { name: 'In-wall cord concealment (brick / concrete)', price: 249, tags: ['upgrade'], appliesTo: ['tv','brick','concrete'], recoLabel: 'In-wall concealment for masonry', recoWhy: 'Premium finish for brick or concrete walls' },
        { name: 'Cable management box / hub install', price: 79, tags: ['convenience'], appliesTo: ['tv'], recoLabel: 'Tidy the media box', recoWhy: 'Keeps components and wires organized' }
      ]},
      { group: 'Shelves & Wall Items', items: [
        { name: 'Floating shelf — single (up to 36")', price: 89 },
        { name: 'Floating shelf — single (37"–60")', price: 109 },
        { name: 'Floating shelves — set of 3', price: 149 },
        { name: 'Floating shelves — set of 5+', price: 209 },
        { name: 'Heavy-duty shelf (sawtooth / bracket, per shelf)', price: 99 },
        { name: 'Gallery wall — up to 5 pieces', price: 109 },
        { name: 'Gallery wall — 6–10 pieces', price: 165, popular: true },
        { name: 'Gallery wall — 11–20 pieces', price: 239 },
        { name: 'Single framed picture / mirror (up to 30 lbs)', price: 79 },
        { name: 'Heavy mirror / artwork (30–80 lbs)', price: 129 },
        { name: 'Full-length mirror (floor lean / anchor)', price: 79 }
      ]},
      { group: 'Specialty Mounting', items: [
        { name: 'Projector mount (ceiling or wall)', price: 149 },
        { name: 'Whiteboard / bulletin board mount', price: 99 },
        { name: 'Coat rack / wall hooks', price: 89 },
        { name: 'Mailbox / house numbers mount', price: 79 },
        { name: 'Baby gate install (pressure or hardware mount)', price: 89 }
      ]},
      { group: 'Window Treatments', items: [
        { name: 'Curtain rod — 1 window', price: 89 },
        { name: 'Curtain rod — 2 windows', price: 119, popular: true },
        { name: 'Curtain rod — 3 windows', price: 149 },
        { name: 'Curtain rod — 4 windows', price: 179 },
        { name: 'Curtain rod — 5+ windows (per additional)', price: 35, addon: true },
        { name: 'Double curtain rod (per window)', price: 25, addon: true },
        { name: 'Blind install — 1 window', price: 89 },
        { name: 'Blind install — per additional window', price: 35, addon: true },
        { name: 'Cellular shade / roller shade install (per window)', price: 99 },
        { name: 'Motorized blind / shade install (per window)', price: 139 }
      ]},
      { group: 'Mounting Add-ons', items: [
        { name: 'TV mount hardware (if not provided)', price: 39, addon: true },
        { name: 'HDMI / cable routing to components', price: 35, addon: true, tags: ['convenience'], appliesTo: ['tv'], recoLabel: 'Route cables to components', recoWhy: 'Cleaner hookup to consoles and soundbars' },
        { name: 'Soundbar mount (below/above TV)', price: 55, addon: true, tags: ['convenience'], appliesTo: ['tv'], recoLabel: 'Mount a soundbar', recoWhy: 'Clean look under the TV' },
        { name: 'Patch drywall after unmount (small)', price: 65, addon: true }
      ]}
    ],
    // Battery, plug-in and low-voltage devices only (owner, 2026-10-18; backlog
    // LICENSE-REGULATED-SERVICES). scripts/test-no-line-voltage-items.mjs holds it.
    'Smart Home': [
      { group: 'Climate Control', items: [
        { name: 'Smart thermostat — Nest, Ecobee, Honeywell', price: 99, popular: true },
        { name: 'Smart thermostat (no C-wire, adapter install)', price: 129 },
        { name: 'Smart vent install (per vent)', price: 79 },
        { name: 'Smart AC controller (window / mini-split)', price: 89 },
        { name: 'Multi-zone thermostat setup (per additional zone)', price: 99 }
      ]},
      { group: 'Security & Access', items: [
        { name: 'Smart doorbell — wireless / battery-powered', price: 89, popular: true },
        { name: 'Smart doorbell (hardwired replacement)', price: 119 },
        { name: 'Smart lock — deadbolt replacement', price: 109 },
        { name: 'Smart lock — lever handle', price: 99 },
        { name: 'Smart lock + deadbolt combo', price: 159 },
        { name: 'Smart garage door opener / controller', price: 109 },
        { name: 'Keypad entry install (outdoor)', price: 119 },
        { name: 'Door / window contact sensors (up to 4)', price: 89 },
        { name: 'Smart smoke / CO detector setup (battery-powered)', price: 79 }
      ]},
      { group: 'Cameras', items: [
        { name: 'Indoor security camera (plug-in)', price: 79 },
        { name: 'Indoor camera (mount + cable manage)', price: 89 },
        { name: 'Outdoor camera — eave / soffit mount', price: 109 },
        { name: 'Outdoor camera — brick / concrete', price: 139 },
        { name: 'Camera system — 2 cameras', price: 169 },
        { name: 'Camera system — 4 cameras', price: 279, popular: true },
        { name: 'Camera system — 6+ cameras', price: 379 },
        { name: 'NVR / DVR setup + camera config', price: 129 }
      ]},
      { group: 'Lighting', items: [
        { name: 'Smart bulb install + app setup (per room, up to 4 bulbs)', price: 69 },
        { name: 'Smart plug install + setup (per 2 plugs)', price: 69 },
        { name: 'LED strip lighting — per 10 ft run', price: 99 }
      ]},
      { group: 'Network & Hubs', items: [
        { name: 'Wi-Fi router setup + optimization', price: 99 },
        { name: 'Wi-Fi extender / mesh node install (per node)', price: 89 },
        { name: 'Mesh network (3-node setup, full home)', price: 159 },
        { name: 'Smart home hub setup (Alexa, Google, Apple)', price: 89 },
        { name: 'Smart home hub + device automation setup', price: 139 },
        { name: 'TV streaming device setup (Apple TV, Roku, Fire)', price: 79 },
        { name: 'Smart sprinkler controller setup', price: 119 }
      ]},
      { group: 'Add-ons', items: [
        { name: 'App setup + walkthrough (per platform)', price: 29, addon: true, tags: ['convenience'], recoLabel: 'App setup & walkthrough', recoWhy: 'Ready to use before we leave' },
        { name: 'Voice assistant integration (Alexa / Google)', price: 35, addon: true, tags: ['upgrade'], recoLabel: 'Voice assistant integration', recoWhy: 'Control devices hands-free before we leave' },
        { name: 'Automation / routine programming (per device)', price: 25, addon: true, tags: ['upgrade'], recoLabel: 'Set up automations', recoWhy: 'Schedules and routines ready to go' },
        { name: 'Device migration (old to new system)', price: 49, addon: true }
      ]}
    ],
    'Outdoor & Playsets': [
      // Playsets are sold by the assembly time printed on the manual (two-person
      // hours), never as one flat line (2026-12-24, backlog PLAYSET-SIZE-TIERS:
      // a $349 line was selling sets two pros take a full day to build).
      // printedHours is the planning range for the size; laborFor() turns it into
      // hours per pro at PRO_ASSEMBLY_PACE. A size in the 'playset' family is
      // contiguous with the next by printed hours; 9 hours or more is two pros
      // and a custom quote, never offered to one pro (bookings.required_crew_size,
      // api/booking/_dispatch-internal.js). laborMinutes is on-site time for one
      // pro on items without printed hours. outdoor: the daylight window rule
      // applies (outdoorSlotFits). Guards: scripts/test-playset-size-tiers.mjs,
      // scripts/test-catalog-labor-floor.mjs, scripts/test-long-job-windows.mjs.
      { group: 'Playsets & Backyard Structures', items: [
        { name: 'Swing set, playset or playhouse (manual says up to 3 hours)', price: 219, family: 'playset', printedHours: [2, 3], crew: 1, carryHours: 0.25, outdoor: true, blurb: 'A metal swing set, or a small wooden set or playhouse. Choose this size when the manual gives no time.' },
        { name: 'Swing set or playset (manual says 4 to 8 hours)', price: 549, family: 'playset', printedHours: [4, 8], crew: 1, carryHours: 0.5, outdoor: true, blurb: 'A wooden swing set or playset.' },
        { name: 'Playset, two pros (manual says 9 hours or more): custom quote', price: 0, customQuote: true, family: 'playset', printedHours: [9, 14], openEnded: true, crew: 2, carryHours: 0.5, outdoor: true, blurb: 'Two pros build it. We send you the price for your set to approve.' },
        { name: 'Trampoline assembly (up to 10 ft)', price: 319, laborMinutes: [120, 210], crew: 1, outdoor: true },
        { name: 'Trampoline assembly (11–14 ft)', price: 389, laborMinutes: [150, 300], crew: 1, outdoor: true },
        { name: 'Trampoline assembly (15 ft+)', price: 449, laborMinutes: [180, 360], crew: 1, outdoor: true },
        { name: 'Trampoline relocation (disassembly, transport & reassembly) — custom quote', price: 0, customQuote: true },
        { name: 'Pergola / gazebo kit assembly — custom quote', price: 0, customQuote: true },
        { name: 'Storage shed assembly — custom quote', price: 0, customQuote: true },
        { name: 'Monkey bars / climbing frame', price: 299, laborMinutes: [150, 270], crew: 1, outdoor: true },
        { name: 'Sandbox or small playhouse (manual says up to 2 hours)', price: 199, family: 'sandbox', printedHours: [1, 2], crew: 1, carryHours: 0.25, outdoor: true, blurb: 'A sandbox or a small playhouse.' }
      ]},
      { group: 'Sports & Recreation', items: [
        { name: 'Basketball hoop assembly (portable)', price: 249, laborMinutes: [120, 210], crew: 1, outdoor: true },
        { name: 'In-ground basketball hoop (custom quote)', price: 0, customQuote: true },
        { name: 'Outdoor swing / glider set', price: 179 },
        { name: 'Patio swing / hanging chair', price: 159 },
        { name: 'Portable pickleball / sports net setup', price: 119 },
        { name: 'Soccer goal / sports goal assembly', price: 119 }
      ]},
      { group: 'Outdoor Living', items: [
        { name: 'Grill (gas / charcoal assembly)', price: 129 },
        { name: 'Fire pit (assembly only)', price: 119 },
        { name: 'Patio heater assembly', price: 129 },
        { name: 'Deck box / outdoor storage bench', price: 109 },
        { name: 'Outdoor storage cabinet', price: 139 }
      ]},
      { group: 'Outdoor & Patio', items: [
        { name: 'Outdoor dining set (table + 4 chairs)', price: 179 },
        { name: 'Outdoor dining set (table + 6+ chairs)', price: 219 },
        { name: 'Outdoor lounge set (sofa + 2 chairs)', price: 199 },
        { name: 'Adirondack chairs (per 2)', price: 119 },
        { name: 'Patio umbrella + base', price: 109 }
      ]},
      { group: 'Add-ons', items: [
        { name: 'Anchoring (anchor kit not included)', price: 119, addon: true, laborMinutes: [30, 60], crew: 1, tags: ['safety'], appliesTo: ['playset','swing','trampoline','basketball','hoop','climbing','monkey','pergola','gazebo','shed','sandbox','playhouse'], recoLabel: 'Anchoring', recoWhy: 'Anchored with the kit you provide' },
        { name: 'Disassembly only (customer handles transport)', price: 149, addon: true },
        { name: 'Heavy-duty material haul-away', price: 139, addon: true, tags: ['convenience'], recoLabel: 'Haul away packaging', recoWhy: 'No boxes left behind' }
      ]}
    ],
    'Office Assembly': [
      { group: 'Desks & Workstations', items: [
        { name: 'Desk (simple flat-pack)', price: 99 },
        { name: 'Desk (L-shape / executive)', price: 179, popular: true },
        { name: 'Standing desk (electric)', price: 199 },
        { name: 'Cubicle workstation / multi-desk setup', price: 399 }
      ]},
      { group: 'Seating & Storage', items: [
        { name: 'Office chair (standard)', price: 89 },
        { name: 'Office chair (ergonomic / heavy-duty)', price: 109 },
        { name: 'Bookcase / shelving unit (up to 5 shelves)', price: 99 },
        { name: 'Bookcase / shelving unit (6+ shelves)', price: 129 },
        { name: 'File cabinet (2–4 drawer)', price: 89 },
        { name: 'Office storage cabinet / lateral file', price: 129 },
        { name: 'Credenza / sideboard', price: 149 }
      ]},
      { group: 'Conference & Specialty', items: [
        { name: 'Conference table', price: 229 },
        { name: 'Reception desk / front counter', price: 399 },
        { name: 'Wall-mounted storage / overhead cabinet', price: 119 },
        { name: 'Office partition / divider install', price: 189 }
      ]},
      { group: 'Add-ons', items: [
        { name: 'Cable management / cord routing', price: 39, addon: true, tags: ['convenience'], recoLabel: 'Desk cable cleanup', recoWhy: 'Cleaner workstation finish before we go' },
        { name: 'Monitor arm install (desk clamp)', price: 39, addon: true, tags: ['upgrade'], recoLabel: 'Add a monitor arm', recoWhy: 'Better ergonomics and more desk space' },
        { name: 'Wall anchoring / anti-tip hardware', price: 45, addon: true, tags: ['safety'], appliesTo: ['bookcase','shelving','file cabinet','storage','credenza','wall-mounted','cabinet'], recoLabel: 'Anti-tip anchoring', recoWhy: 'Secures tall units to the wall' },
        { name: 'Box breakdown / packaging cleanup', price: 35, addon: true, tags: ['convenience'], recoLabel: 'Box & packaging cleanup', recoWhy: 'No mess left behind' },
        { name: 'Furniture disposal / haul-away', price: 59, addon: true }
      ]}
    ],
    'Fitness Equipment': [
      { group: 'Cardio Equipment', items: [
        { name: 'Treadmill assembly', price: 219, popular: true },
        { name: 'Incline trainer treadmill (NordicTrack X-series)', price: 299 },
        { name: 'Exercise bike / Peloton-style bike', price: 179 },
        { name: 'Elliptical machine', price: 239 },
        { name: 'Rowing machine', price: 189 },
        { name: 'Stair climber / stepper machine', price: 219 }
      ]},
      { group: 'Strength Equipment', items: [
        { name: 'Weight bench', price: 149 },
        { name: 'Inversion table', price: 139 },
        { name: 'Power rack / squat rack', price: 279 },
        { name: 'Punching bag stand', price: 149 },
        { name: 'Dumbbell / weight set assembly', price: 159 },
        { name: 'Home gym, single weight stack', price: 399 },
        { name: 'Functional trainer / dual-stack cable machine', price: 599 },
        { name: 'Smith machine / all-in-one trainer', price: 749 },
        { name: 'Multi-station gym', price: 0, customQuote: true }
      ]},
      { group: 'Add-ons', items: [
        { name: 'Disassembly before move or storage', price: 89, addon: true },
        { name: 'Equipment move within home (same floor)', price: 79, addon: true },
        { name: 'Floor leveling / placement support', price: 59, addon: true, tags: ['safety'], recoLabel: 'Level and place it', recoWhy: 'Better stability before first use' },
        { name: 'Safety anchoring / wall securing', price: 69, addon: true, tags: ['safety'], appliesTo: ['rack','squat','home gym','cable machine','functional trainer','smith machine','all-in-one trainer','multi-station'], recoLabel: 'Safety anchoring', recoWhy: 'Secures heavy equipment safely' }
      ]}
    ],
    'Other': [
      { group: 'Custom Project', items: [
        { name: 'Describe your project in the notes below (custom quote)', price: 0, customQuote: true }
      ]}
    ]
  }
};

// Labor, hours and daylight for catalog items: one copy, read by /book (the
// browser) and by the server (api/_pricing.js loads this file through vm).
(function (src) {
  // A generalist building a model for the first time, per person, against the
  // two-person hours printed on the manual (spec 2026-12-24 section 3.1).
  // Specialists run 0.25-0.4. Hours per pro = printed x 2 x pace / crew + carry.
  src.PRO_ASSEMBLY_PACE = 0.5;

  // Said with every outdoor structure size (book page, service pages, app).
  src.outdoorSiteLine = 'Includes carrying the boxes to the build spot. Digging, concrete and removing an old set are not included.';

  // Old names that still resolve to a current item, so an old link, a saved app
  // cart or a past booking's line is read as the same thing. Same price.
  src.itemAliases = [
    { service: 'Outdoor & Playsets', from: 'Sandbox / outdoor playhouse', to: 'Sandbox or small playhouse (manual says up to 2 hours)' },
    { service: 'Outdoor & Playsets', from: 'Anchoring / leveling / safety hardware', to: 'Anchoring (anchor kit not included)' }
  ];

  // Lines no longer sold. Past bookings keep the name; a new booking naming one
  // is refused with `message` (code ITEM_RETIRED) and /book opens `chooseFrom`.
  src.retiredItems = [
    { service: 'Outdoor & Playsets', name: 'Swing set / backyard playset assembly', retiredOn: '2026-12-24', chooseFrom: 'Playsets & Backyard Structures', message: 'Choose your playset size by the hours printed on the manual.' }
  ];

  // The latest an outdoor job may be planned to finish, by month, on the
  // America/Chicago clock: the earliest sunset of that month anywhere in Texas
  // on Central time (Texarkana in winter, Orange in summer), less one minute,
  // rounded down to the quarter hour. Computed with NOAA's General Solar
  // Position Calculations; scripts/test-long-job-windows.mjs recomputes it.
  src.outdoorLatestFinish = {
    '01': '17:15', '02': '17:45', '03': '18:00', '04': '19:30', '05': '19:45', '06': '20:00',
    '07': '20:00', '08': '19:30', '09': '19:00', '10': '18:15', '11': '17:00', '12': '17:00'
  };

  var CREW_WORDS = ['', 'One pro', 'Two pros', 'Three pros', 'Four pros'];

  function quarterUp(hours) { return Math.ceil(hours * 4 - 1e-9) / 4; }
  function clockMinutes(text) {
    var m = String(text || '').match(/^(\d{1,2}):(\d{2})/);
    return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
  }
  function slotStartMinutes(slot) {
    var m = String(slot || '').match(/^(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    if (!m) return null;
    var hour = parseInt(m[1], 10) % 12;
    if (m[3].toUpperCase() === 'PM') hour += 12;
    return hour * 60 + parseInt(m[2], 10);
  }
  function halfHours(value) {
    var whole = Math.floor(value);
    var half = value - whole >= 0.5;
    if (!whole) return half ? '½' : '0';
    return String(whole) + (half ? '½' : '');
  }

  /** Hours per pro on site and the crew, or null when the item has no labor data. */
  src.laborFor = function (item) {
    if (!item) return null;
    var crew = Math.max(1, Math.min(4, parseInt(item.crew, 10) || 1));
    if (Array.isArray(item.printedHours) && item.printedHours.length === 2) {
      var carry = Number(item.carryHours) || 0;
      var at = function (printed) { return quarterUp(Number(printed) * 2 * src.PRO_ASSEMBLY_PACE / crew + carry); };
      return { crew: crew, lowHours: at(item.printedHours[0]), highHours: at(item.printedHours[1]), openEnded: item.openEnded === true };
    }
    if (Array.isArray(item.laborMinutes) && item.laborMinutes.length === 2) {
      return { crew: crew, lowHours: Number(item.laborMinutes[0]) / 60, highHours: Number(item.laborMinutes[1]) / 60, openEnded: false };
    }
    return null;
  };

  /** "One pro, about 2 to 3½ hours": low rounded down and high rounded up to the half hour. */
  src.hoursText = function (item) {
    var labor = src.laborFor(item);
    if (!labor) return '';
    var who = CREW_WORDS[labor.crew] || (labor.crew + ' pros');
    var low = Math.floor(labor.lowHours * 2) / 2;
    var high = Math.ceil(labor.highHours * 2 - 1e-9) / 2;
    var unit = function (value) { return value === 1 ? ' hour' : ' hours'; };
    if (labor.openEnded) return who + ', about ' + halfHours(low) + unit(low) + ' or more';
    if (low === high) return who + ', about ' + halfHours(low) + unit(low);
    return who + ', about ' + halfHours(low) + ' to ' + halfHours(high) + unit(high);
  };

  /** The item's blurb, with the site line for a playset or sandbox size. */
  src.blurbFor = function (item) {
    if (!item || !item.blurb) return '';
    return item.family ? item.blurb + ' ' + src.outdoorSiteLine : item.blurb;
  };

  function fitsHours(isoDate, slot, hours) {
    if (!(hours > 0)) return true;
    var finish = clockMinutes(src.outdoorLatestFinish[String(isoDate || '').slice(5, 7)]);
    var start = slotStartMinutes(slot);
    if (finish == null || start == null) return true;
    return start + Math.ceil(hours * 60 - 1e-9) <= finish;
  }
  function outdoorLineHours(item, qty) {
    if (!item || item.outdoor !== true) return 0;
    var labor = src.laborFor(item);
    if (!labor) return 0;
    return labor.highHours * Math.max(1, Math.min(99, parseInt(qty, 10) || 1));
  }

  /**
   * Whether an arrival window works for an item on a date: an outdoor item's
   * window start plus its high hours per pro (times the quantity) must be at or
   * before the month's latest finish. Items that are not outdoor, or have no
   * labor data, fit every window.
   */
  src.outdoorSlotFits = function (isoDate, slot, item, qty) {
    return fitsHours(isoDate, slot, outdoorLineHours(item, qty));
  };

  /**
   * A cart's outdoor hours per pro: every outdoor line's high hours times its
   * quantity, added up, because the same visit builds them one after another.
   * `lines` is [{ item, qty }].
   */
  src.outdoorCartHours = function (lines) {
    var total = 0;
    (lines || []).forEach(function (line) { total += outdoorLineHours(line && line.item, line && line.qty); });
    return total;
  };

  /** Whether a window works for the whole cart's outdoor hours on a date. */
  src.outdoorCartFits = function (isoDate, slot, lines) {
    return fitsHours(isoDate, slot, src.outdoorCartHours(lines));
  };

  /**
   * Whether the cart's outdoor hours fit one visit on any day of the year,
   * starting at `firstSlot` (the earliest arrival window). When they do not,
   * no date shows a window and the customer is told `outdoorTooLongForOneVisit`.
   */
  src.outdoorCartFitsOneVisit = function (lines, firstSlot) {
    var hours = src.outdoorCartHours(lines);
    if (!(hours > 0)) return true;
    return Object.keys(src.outdoorLatestFinish).some(function (month) {
      return fitsHours('2000-' + month + '-01', firstSlot, hours);
    });
  };
  src.outdoorTooLongForOneVisit = 'This much outdoor work does not fit in one visit. Book the outdoor items as separate visits.';
})(window.AAE_BOOKING_SOURCE);
