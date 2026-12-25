# Automatic seasonal campaigns: one calendar for the app, the website and every channel

- **Date:** 2026-12-24 (Central). Filed as the 2026-12-25 decision. **Revision 2**, applying the completeness critic and Chairman's final pass (Critique log at the end).
- **Status:** decision document, read-only audit. No repository file was edited, nothing was pushed, nothing in production was touched.
- **Read from:** `C:/Users/tgbiz/aae-customer-engagement`:
  - origin/main is now `210a93c1`. That is `756143d9` plus PR #598, which only changed the Cases count.
  - The engagement build is now committed locally as `1bba3ba2` on `feat/customer-engagement`, ahead of origin/main by 1 and not pushed. It contains `api/_engagement-calendar.js`, `api/_engagement-content.js`, `api/_engagement-builders.js`, `api/owner/engagement.js` and migration 147. The owner panel UI (`owner/index.html`) is not in it.
  - Two files in that worktree are still being edited by another session: `api/_engagement-run.js` and `api/owner/engagement.js`.
- **Evidence:**
  - The research notes in this folder: `demand.md`, `seo-theme.md`, `codebase.md`, `improve.md` and `trends-2022-2025.txt`.
  - `scripts/revise-sim.mjs` in this folder. It runs the revised registry against the real catalog, calendar, bank-holiday and customer-language modules (output in 3.7).
  - `scripts/copy-final.mjs` in this folder, which checks the copy lengths and rules.
  - The critic's scripts in `critic/`.
- **Labels:**
  - **Estimated** marks a number or window inferred from search or retail data rather than from our own bookings. With 13 completed jobs, every window is estimated.
  - **Unverified** marks what could not be checked from here.

---

## 1. Decision in one paragraph

We build one campaign calendar and let every channel read it.

**The registry.**
- It is a server-only file, `api/_campaign-registry.js`, created in PR 2.
- It holds 6 fixed base seasons that cover every day of the year, plus 5 moments whose dates are computed each year from anchors in `api/_engagement-calendar.js`. The anchors are New Year's Day, the big game (the owner can move it), Thanksgiving and Christmas.
- Items are references (service and name) that a test checks against the booking catalog. The registry holds no prices.
- A moment outranks the base season underneath it.

**The resolver.** One pure resolver, `api/_campaigns.js`, answers "which campaign is live today" in Central time. The owner's one-year moves, extensions and skips are layered on top. It never fails the booking catalog: if the overrides cannot be read, it uses the computed dates.

**Tonight.** PR 0 fixes the live app's stale "Holiday gifts, Through Dec 31". It edits the existing `seasons[]` in the catalog, so the app is right through February even if PR 2 slips.

Every channel reads the resolver's one answer:
- **iPhone app Home.** The switch itself needs no build.
- **Website homepage:**
  - A seasonal band below the hero with a real photo, one headline, three items with their prices and one action. It never recolours anything and is never green.
  - A seasonal hero photo, served server-side through Routing Middleware. It is built in PR 9 and stays off until the owner switches on `SEASONAL_HERO_ENABLED`.
- **/book.** One seasonal row.
- **Search:**
  - One new evergreen statewide page, `/holiday-gift-assembly`, published in February 2027.
  - Seasonal blog posts at permanent URLs.
- **Customer seasonal emails (C3).** Their dates are derived from the campaign windows, and their label line and headline are the campaign's own.
- **Other channels:** Easer weekly topics, auto-social, auto-blog, Google Business Profile Updates and the AI chat assistant.
- **App Store promotional text.** The owner sets it from a dated reminder.
- **Measurement.** A first-party `promotion` attribute that the server keeps, plus GA4 `view_promotion` and `select_promotion`.

**Customer copy rules:**
- Copy never names a trademarked event: "the big game", never "Super Bowl", "Prime Day" or "Cyber Monday".
- Copy states the fact and the action. No discount, no supply words, no emojis.
- **No string anywhere promises work "before" a date or event.** The cue states the date only when the booking calendar has a fitting time before it.

### Positions by seat (each seat took a position; the reasoning is in the sections cited)

| Seat | Position |
|---|---|
| CEO | Yes, build it. Demand is the bottleneck, and timed relevance is free distribution on surfaces we already own. |
| COO | Automatic by default. The owner's routine steps are App Store promotional text and GBP holiday hours, and they reach him as dated lines in the daily summary and Live Ops from PR 2b (section 5). |
| CTO | One server-only registry, one resolver, pure functions and computed dates. The fixed MM-DD table cannot express moving holidays (section 4). |
| Chief Product Officer | Six base seasons and five moments, not every holiday. Each must show search or retail evidence (section 3.6). |
| VP Engineering | The catalog endpoint is on the booking path. A resolver error returns `season: null` and a 200 catalog, tested (G11). |
| VP Design / seat 13 | The season shows through one real photo, one line and the right items. No palette swap, no red or green, no snowfall, no countdowns, no interstitials. No photo appears twice on one screen, checked by perceptual hash, not filename (G4). |
| VP Marketplace Ops | Campaigns change what customers see, not dispatch or pay. Every featured item is a single-pro main item. |
| VP Marketing / seat 5 | Black Friday week is the biggest TV-mounting week of the year. `new-tv-week` is a moment. The big game gets two weeks, not three, because its weekly search index falls (section 3.6). |
| VP Customer Success / seat 10 | Never stale. After Christmas starts on Dec 25, the day gift-assembly searches peak. No hosting copy survives past Dec 24, even if a moment is skipped (3.1). |
| VP Finance | No discount, no new money path. Items are priced by the catalog, and campaigns never change a price. |
| General Counsel | No event trademarks in customer copy, ads, posts or blog titles. No "before X" completion promise in any string. A date cue appears only when every displayed item has a fitting open time before the date (4.3). |
| Head of Trust & Safety | No marketing push without a separate opt-in. No texts. |
| Head of Data & AI | Our internal links carry no UTM tags (Google: "stick to the clean URLs"). A first-party `promotion` attribute marks a booking that started from a campaign, and the server keeps it. External links use the allowed prefixes. Counts cover visitors who accepted analytics, so each is a floor, shown as such (4.5l). |
| VP Supply | The Easer weekly note says what customers are being shown that week. It is informational only and states no market forecast as fact (4.5f). |
| Head of Partnerships | Partners get the same campaign line and links for their own channels. No partner-specific calendar. |
| VP Service Quality / seat 14 | Featured gift items are single-pro. Outdoor items are offered only in daylight-fitting windows, which the cue respects. The "keep it a surprise" checkout note uses the existing booking notes. |
| SEO seat 11 | One recurring statewide URL for gifts. No year in the slug, no moment-by-city pages, never noindexed. Published in **February 2027** for a November peak. |
| Content seat 15 | One name per campaign: the app title is the email label line and the band label, and the website headline is the email headline. Copy is checked by the same rules as every customer string, in English and Spanish (G7). |

---

## 2. What exists today, and the duplicate seasonal truths to retire

### 2.1 Verified in code

- **App seasons.** There are six seasons in `seasons[]` (`booking-source-of-truth.js:140-197`), with fixed MM-DD windows that together cover every day once:
  - `new-year-home-gym` 01-01 to 02-29;
  - `backyard-season` 03-01 to 05-31;
  - `beat-the-heat` 06-01 to 07-14;
  - `back-to-school` 07-15 to 08-31;
  - `game-day-ready` 09-01 to 11-14;
  - `holiday-gifts` 11-15 to 12-31.
- **How the server picks one.** `activeSeason()` in `api/booking/catalog.js:95-120` picks today's season in Central time. It keeps only bookable main items and sends `{slug,title,symbol,through,items[{service,name}]}`.
  - **Today, Dec 24, the app shows "Holiday gifts, assembled / Through Dec 31".**
  - The only readers of `seasons` are `catalog.js:101`, `scripts/test-catalog-seasons.mjs` and `scripts/test-no-line-voltage-items.mjs:159`.
- **How the app draws it.**
  - `SeasonSection` (`CustomerHome.swift:560-635`) shows the SF Symbol (falling back to `sparkles`), the title, "Through X" (localized as "Hasta %@", `Localizable.xcstrings:2468-2474`), 3 items and "See all". It shows no prices.
  - Home order (`CustomerHome.swift:47-75`): search box, live-visit bar, `SuggestionCard` (`:53`, whose offer case draws `gift.fill`, `:187`), Services, Bundles, then the season, last.
  - The catalog reloads only on cold launch or pull-to-refresh.
  - Unknown fields are ignored.
  - `onOpenURL` handles only the card sheet (`CustomerApp.swift:39`). The app parses no `/book` parameters.
  - Version 1.0.1, iOS 17.0 (`project.yml:11,16`).
- **Season guard.** `scripts/test-catalog-seasons.mjs` checks:
  - 4 or more seasons, with titles of 32 characters or fewer;
  - 3-6 bookable items, none repeated, and no season equal to a bundle;
  - exactly one season per MM-DD;
  - Central time;
  - the `through` wording, with Feb 10 giving "Feb 28" or "Feb 29" (`:58-61`).
- **Booking windows.**
  - `api/booking/_booking-slots.js` offers six 2-hour windows, with a 3-hour same-day lead time (`:31-35`). `todayOpenBookingSlots` covers today only (`:68`).
  - **Outdoor daylight rule** (`:73-112`, catalog `outdoorLatestFinish` `booking-source-of-truth.js:538`): an outdoor item books only in windows where start plus high hours ends by the month's latest finish (Dec 17:00). In December and January, the trampolines, playsets and hoops in the gift campaigns fit only the 8, 10 and 12 o'clock windows (`critic/outdoor.mjs`).
  - `_booking-window.js:66` sets a 30-day booking window.
- **Engagement calendar** (`api/_engagement-calendar.js`, pure).
  - `seasonalEvents(year)` computes:
    - bank holidays from `bankHolidaysForYear`, Thanksgiving among them;
    - Black Friday and Cyber Monday;
    - `super_bowl`, the 2nd Sunday of February, which the owner can override;
    - fixed `move_in`, `back_to_school` and `post_holiday` windows (`:111-113`).
  - `resolveEvent()` applies `engagement_calendar_overrides` (migration 147: `event_key, year, event_date, skip, note`; check `skip OR event_date IS NOT NULL`, `:129-131`).
  - `CUSTOMER_NOTE_RULES` (`:159-169`) fixes 8 email dates by their own rules.
  - The only writer of overrides is `api/owner/engagement.js:467` (`calendarOverride`, with its own `validateOverride`, `:438`).
- **Attribution** (`api/_attribution.js:5,27-31`; `assets/js/attribution.js:48-54`):
  - Allowlists `utm_source`, `utm_medium` and a `utm_campaign` prefix list (`gbp|rebook|partner|...|service|assemblecash|page|meta`).
  - Keeps landing paths only from `PUBLIC_PATHS`.
  - The first touch in a session wins (`attribution.js:70-74`).
  - Capture is consent-gated (`:9-23`).
  - `booking.js:779` stores `cleanAcquisitionAttribution(...)`.
- **Website.** No seasonal content anywhere.
  - The homepage hero is a static TV photo (`index.html:705-765`; `real-tv-mount-console`).
  - Rendered bundle cards are the first 3 by `displayOrder` (`index.html:1062`): bedroom, living room and home office. The home office card's image is the same photo as `real-office-home-ldesk` (perceptual hash distance 13/256).
  - Smart Entry (bundle 5) is not rendered.
  - Guide cards use `real-tv-dawg-days-640` (`:1127`) and `real-furniture-dresser-wood-640` (`:1145`).
- **Social.**
  - `api/_social-campaigns.js` rotates Facebook through 7 slots by UTC day number (`:17,62-71`).
  - The service photos are dresser-wood, tv-mount-console, doorbell-vivint, office-home-ldesk, fitness-home-gym and gazebo (`:21-40`). The AssembleCash post uses dresser-white (`:99`).
  - **Every non-Facebook channel, including GBP, always gets a blog post** (`_social-automation.js:65`).
  - `canonicalArticleUrl` rewrites only `/blog/` links and leaves booking links untouched (`_social-publisher.js:177-189`).
- **Blog.**
  - `api/_blog-engine.js:42-78` has 37 topics, each with `months[]`.
  - **Four calendar topics are published:** `ikea-malm-dresser-assembly-and-anchoring`, `mounting-a-tv-above-a-fireplace`, `video-doorbell-installation-guide` and `smart-thermostat-installation-and-c-wire`. None is a holiday or moment topic.
  - The engine has no manual topic trigger, and `AUTO_BLOG_PUBLISH_ENABLED` is off (`api/cron/auto-blog.js:33`).
- **Service-page generators.** `scripts/build-flagship-service-pages.mjs` holds per-service, per-city guide configs (`austin`, `dallas`, `houston`, `san-antonio` and more, `:104-311`). `scripts/generate-location-pages.js` reuses them for 54 playset and 54 fitness city pages, 35 of each in `sitemap.xml`.
- **Support clock.** `api/_business-hours.js:1-15` is the support reply clock, not the booking calendar.
- **Gift cards.** `gift-cards.html` is `noindex` and gated by `GIFT_CARDS_ENABLED`. **Unverified:** whether that flag is on in production.
- **Collision warning.** The main folder `C:/Users/tgbiz/Handyman-marketplace` is on `fix/ga4-lead-events-texas-schema` with 33 dirty files.
  - `book.html` is being split into an untracked `assets/js/book-page.js`.
  - Every PR below starts from a fresh worktree off `origin/main`. The `/book` row waits for that split.

### 2.2 Duplicate seasonal truths and what replaces each

| # | Where | What it holds today | Replaced by |
|---|---|---|---|
| D1 | `booking-source-of-truth.js` `seasons[]` | Fixed MM-DD only, in the pricing catalog that `/book` loads | PR 0 edits it once. PR 2 moves campaigns to `api/_campaign-registry.js` (server-only) and deletes `seasons` from the catalog |
| D2 | `api/booking/catalog.js:95-122` | Its own Central-day and leap-year logic | `centralDay()` plus `activeCampaign()` from `api/_campaigns.js` |
| D3 | `_engagement-calendar.js:111-113` | `move_in`, `back_to_school` and `post_holiday` windows the app never reads | Removed. Campaigns own windows; the calendar keeps holidays, events and tax dates as anchors |
| D3b | `CUSTOMER_NOTE_RULES` (`:159-169`) and its rule labels | 8 note dates by their own rules | Derived: the first Tuesday on or after the bound campaign's effective start. The rule labels are rewritten to match (4.5e) |
| D3c | `_engagement-content.js` `WIN_BACK_IDEA_BY_MONTH` | Month to seasonal idea | The campaign live on the send day, or the next campaign's note on days with no bound note (4.5e) |
| D4 | `docs/engagement/seasonal-calendar.md` | Section 1 rows `:29-31` (the D3 windows); 4.x headings with the old rules (`:240,264,288,310,336,359,382,405`); photos that disagree with the code at `:266` (says `hero-real-tv-console`, code `real-tv-dawg-days`), `:312` (bed-paneled vs code dresser-white) and `:407` (catio vs code playset-slide); `:273` "The Super Bowl is on" | The doc points at the registry, and every line listed is fixed in PR 4 |
| D5 | `docs/engagement/easer-topic-library.md` | Topics pinned to ISO weeks. In 2026, Topic 18 "Move-in" falls Apr 27-May 3 while customers see Backyard; Topic 33 "Smart home" falls Aug 10-16 in back-to-school; Topic 44 "Thanksgiving week" lands Oct 26; Topic 45 lands before Black Friday; Topic 46 lands Nov 9-15, before gifts | Topics 5, 18, 33, 44, 45, 46 and 50 are bound to campaigns or anchors, with a swap rule for the vacated week (4.5f) |
| D6 | `_blog-engine.js:39-78` `months[]` | Its own month lists. The comment says they follow the catalog; they do not | `campaign: '<slug>'` per topic (4.5h) |
| D7 | `_easer-notices.js:156` `HOLIDAY_2026_CLOSURES` | Pinned to 2026 | Read from `_bank-holidays.js` (backlog P1, separate PR) |
| D8 | `api/_attribution.js` and `assets/js/attribution.js` | Two copies of three allowlists | Both gain `season` in `CAMPAIGN_PREFIX` and the `promotion` field in the same PR, and a parity test holds them together (G14) |
| D9 | `_social-campaigns.js`, `_social-automation.js:65` | No season; GBP never gets anything but blog posts | A `season` slot for Facebook and a season path for GBP (4.5g) |
| D10 | Five photo maps (`catalog.js:22`, `_social-campaigns.js:21,99`, `_blog-engine.js:213`, `_review-social.js:25`, `index.html:1046`) | Each picks photos separately | The campaign photo lives in the registry. A perceptual-hash guard checks it against every rendered static photo, the app tiles and the social photos used the same week (G4). Merging the maps is backlog P2 |
| D11 | Booking calendar | Holidays are open days | Owner closure switch in `api/booking/_booking-slots.js` / `_booking-window.js`. `_business-hours.js` may read the same list for the reply clock (backlog P1; open question 3) |
| D12 | Website | No season at all | Homepage band, hero (flagged), /book row, gift page, blog (4.5) |
| D13 | `test-catalog-seasons.mjs`, `test-engagement-calendar.mjs:17` | "Exactly one season per MM-DD"; the old note dates locked | `test-campaign-calendar.mjs`: exactly one campaign per day, 2026-2035. The note-date fixture is rewritten to the new dates (3.7) |
| D14 | `api/chat.js` system prompt | No season | Reads `activeCampaign()` at request time (CLAUDE.md: keep the chatbot in sync) |

---

## 3. The campaign calendar (any year)

### 3.1 How the year is built

- **Base seasons.** There are 6, with fixed MM-DD windows that cover every day exactly once, Feb 29 included.
  - `winter-furniture` wraps the year, from 12-25 to 02-21.
  - Bases are the floor: if every moment is skipped, a base still shows. Bases cannot be skipped; only their copy can be edited.
- **No hosting copy after Christmas, structurally.**
  - `holiday-hosting` ends 12-24, and the base under Dec 25-31 is `winter-furniture`.
  - So "set up for your guests" can never show after Christmas: not if `after-christmas` is skipped, moved later, or passed over by the 3-item floor.
- **Moments.** There are 5, with dates computed from anchors each year. A lower priority number wins on overlap. The owner can move, extend or skip a moment for one year.
- **Hard edges are refused** (Article 14, each with its reason):
  - `after-christmas` cannot start before Dec 25 ("Unwrapped gifts starts on Christmas Day").
  - `holiday-gifts` cannot end after Dec 24 ("Holiday gifts ends on Christmas Eve").
- **Effective window.** These are the days a campaign actually wins after priorities and overrides. "Through X" and every "ends" value come from the effective end.
- **Anchors** are read only through the calendar module, never recomputed:
  - `new_year` = Jan 1.
  - `super_bowl` = `resolveEvent('super_bowl')`: the 2nd Sunday of February by default, with the owner's move applied.
    - LXI is Sun Feb 14, 2027 (https://www.nfl.com/news/super-bowl-lxi-event-info-overview).
    - LXII is Sun Feb 13, 2028, announced Jul 24, 2026 (https://www.nbcsports.com/nfl/profootballtalk/rumor-mill/news/super-bowl-lxii-will-be-played-on-february-13-2028).
  - `thanksgiving` = `resolveEvent('thanksgiving')`, which comes from `bankHolidaysForYear`, the same source `_engagement-builders.js:108` reads.
  - `christmas` = Dec 25.
- **The big-game date can move.** PFT: an 18-game schedule "appears inevitable within the coming years" (same PFT source). A yearly Live Ops alert, "Confirm the big game date for <year>", fires on Aug 1 and again on Dec 1 until the owner saves next year's `super_bowl` date. Saving the computed date counts as confirming. LXII can be confirmed now.

### 3.2 Base seasons

Item names are exact catalog strings (`{service}: {name}`). The checks were run with `scripts/revise-sim.mjs`: all are bookable main items with crew 1, there are 3-6 per campaign, none repeats, and no campaign equals a bundle. The first 3 are what the app shows before "See all".

| Slug | Dates (MM-DD) | App title (chars) | SF Symbol | Items, in display order |
|---|---|---|---|---|
| `winter-furniture` | 12-25 to 02-21 (wraps) | New furniture, assembled (24) | `sofa.fill` | Furniture Assembly: `Sectional sofa (L-shape)`; `Bed frame — queen`; `Dresser (up to 6 drawers)`; `Dining table (standard)`; `TV stand / media console`; `IKEA PAX wardrobe (single unit)` |
| `backyard` | 02-22 to 05-14 | Backyard season (15) | `tree.fill` | Outdoor & Playsets: `Swing set, playset or playhouse (manual says up to 3 hours)`; `Trampoline assembly (up to 10 ft)`; `Outdoor dining set (table + 4 chairs)`; `Swing set or playset (manual says 4 to 8 hours)`; `Outdoor lounge set (sofa + 2 chairs)`; `Patio umbrella + base` |
| `summer-outdoor` | 05-15 to 07-05 | Grills, patios and move-ins (27) | `flame.fill` | Outdoor & Playsets: `Grill (gas / charcoal assembly)`; Smart Home: `Smart thermostat — Nest, Ecobee, Honeywell`; Furniture Assembly: `Bed frame — queen`; Outdoor & Playsets: `Outdoor dining set (table + 6+ chairs)`; `Adirondack chairs (per 2)`; Furniture Assembly: `Sectional sofa (L-shape)` |
| `back-to-school` | 07-06 to 08-31 | Move-in and back to school (26) | `backpack.fill` | Furniture Assembly: `Bed frame — twin / full`; `Home desk (simple, flat-pack)`; `Bunk bed / loft bed`; Smart Home: `Smart thermostat — Nest, Ecobee, Honeywell`; `Smart doorbell — wireless / battery-powered`; Furniture Assembly: `Home bookcase / shelving unit (up to 5 shelves)` |
| `fall-at-home` | 09-01 to 10-31 | TV and smart home for fall (26) | `house.fill` | Mounting & Hanging: `TV 56"–65" (standard wall)`; Smart Home: `Smart thermostat — Nest, Ecobee, Honeywell`; `Smart doorbell — wireless / battery-powered`; Mounting & Hanging: `TV 66"–75" (standard wall)`; Smart Home: `Camera system — 2 cameras`; Outdoor & Playsets: `Fire pit (assembly only)` |
| `holiday-hosting` | 11-01 to 12-24 | Ready for holiday guests (24) | `bed.double.fill` | Furniture Assembly: `Bed frame — queen`; `Sleeper sofa / sofa bed`; `Dining table (extendable / large)`; `Dining chairs (set of 4–6)`; Mounting & Hanging: `TV 56"–65" (standard wall)`; Outdoor & Playsets: `Fire pit (assembly only)` |

- Every symbol exists on iOS 17. The app still falls back to `sparkles`.
- `back-to-school` now carries the smart thermostat and the wireless doorbell, the July peaks (3.6). They replace `Home office chair (standard)` and `Dresser (up to 6 drawers)`.

### 3.3 Moments (computed date rules)

| Slug | Priority | Start rule | End rule | App title (chars) | SF Symbol | Items, in display order |
|---|---|---|---|---|---|---|
| `after-christmas` | 1 | `christmas` + 0 (Dec 25) | `christmas` + 9 (Jan 3) | Unwrapped gifts, assembled (26) | `shippingbox.fill` | Outdoor & Playsets: `Trampoline assembly (11–14 ft)`; `Swing set, playset or playhouse (manual says up to 3 hours)`; Fitness Equipment: `Treadmill assembly`; `Exercise bike / Peloton-style bike`; Outdoor & Playsets: `Basketball hoop assembly (portable)`; Mounting & Hanging: `TV 56"–65" (standard wall)` |
| `holiday-gifts` | 2 | `thanksgiving` + 8 (the Friday after Black Friday week) | `christmas` − 1 (Dec 24) | Holiday gifts, assembled (24) | `gift.fill` | Outdoor & Playsets: `Trampoline assembly (11–14 ft)`; `Swing set, playset or playhouse (manual says up to 3 hours)`; `Basketball hoop assembly (portable)`; Furniture Assembly: `Bunk bed / loft bed`; Fitness Equipment: `Exercise bike / Peloton-style bike`; Outdoor & Playsets: `Trampoline assembly (up to 10 ft)` |
| `new-tv-week` | 3 | `thanksgiving` + 0 | `thanksgiving` + 7 | Your new TV, on the wall (24) | `tv.fill` | Mounting & Hanging: `TV 56"–65" (standard wall)`; `TV 66"–75" (standard wall)`; `TV 76"–85" (standard wall)`; Fitness Equipment: `Treadmill assembly`; Mounting & Hanging: `In-wall cord concealment`; Smart Home: `Smart thermostat — Nest, Ecobee, Honeywell` |
| `big-game` | 4 | `super_bowl` − 14 (Sunday, two weeks before) | `super_bowl` − 1 (the Saturday before) | TV on the wall for the big game (31) | `football.fill` | Mounting & Hanging: `TV 56"–65" (standard wall)`; `TV 66"–75" (standard wall)`; `TV 76"–85" (standard wall)`; `In-wall cord concealment`; `Surface cord cover (raceway, up to 6 ft)`; Smart Home: `TV streaming device setup (Apple TV, Roku, Fire)` |
| `new-year` | 5 | `new_year` + 0 | `super_bowl` − 15 (the day before `big-game`) | New year: home gym and office (29) | `dumbbell.fill` | Fitness Equipment: `Treadmill assembly`; `Exercise bike / Peloton-style bike`; `Rowing machine`; `Power rack / squat rack`; Furniture Assembly: `Home standing desk (electric)`; `Home office chair (standard)` |

- **Overlap.** `after-christmas` (priority 1) holds Jan 1-3 over `new-year`, so `new-year` effectively runs from Jan 4. The simulation found no tie on any day from 2026 to 2035.
- **No soundbar.** `Soundbar mount (below/above TV)` is an add-on, so it cannot be a campaign item. It stays on the add-on shelf in /book.
- **`new-tv-week` keeps `TV 76"–85"`,** because Circana puts the biggest-TV purchases around Black Friday. The doorbell gives way to `Treadmill assembly`, whose Black Friday week (203) beats TV mounting's (166).
- **`new-year` is "home gym and office"** with two office items: the standing desk and an office chair. The closet organizer is dropped.

### 3.4 Copy per campaign (customer register: fact and action, no why, no discount, no supply words, no emojis)

- **Limits:** website headline 60 characters or fewer, support line 120, CTA label 24, App Store promotional text 170. `scripts/copy-final.mjs` passes every row against `CUSTOMER_FORBIDDEN_TERMS`, `JUSTIFYING_PHRASES` and the timing rule.
- **One timing rule, everywhere.** No string promises completion "before" a date or event. "Before you book" is allowed. The rule covers registry copy, C3 email copy, promotional text, ads, posts and blog titles (G7).
- **The cue** is computed by the server (4.3). It is shown only when the anchor date is inside the 30-day booking window and each of the 3 displayed items has a fitting open window before it, with outdoor items tested by the daylight rule. Otherwise it is omitted, never reworded.
- **Prices on the band.** Each item chip shows its catalog price, for example "Trampoline assembly (11–14 ft) · $389". The server computes it from the catalog.
  - This follows the website scannability rule: show prices on marketing surfaces.
  - The owner's no-price rule is for the app only, so the app card keeps no prices.
- **CTA paths** use existing `/book` parameters only, with no UTM. The click is recorded as a `promotion` (4.5l).

| Slug | Website headline (= C3 headline) | Support line | Cue (server) | CTA label: path |
|---|---|---|---|---|
| `after-christmas` | Unwrapped something that needs building? | Trampolines, playsets, treadmills and TVs, assembled or mounted. Your pro brings the tools. | none | Book assembly: `/holiday-gift-assembly` once live, else `/book` |
| `new-year` | Set up for the new year. | Treadmills, bikes, racks and standing desks, assembled in the room where you will use them. | none | Book a setup: `/book?service=fitness-equipment` |
| `big-game` | Your TV on the wall for the big game. | TV mounting and cord concealment, done with your pro's tools. Have your wall mount on site. | "The big game is Sunday, Feb 14." | Book TV mounting: `/book?service=tv-mounting` |
| `winter-furniture` | New furniture, assembled where it goes. | Sofas, beds, dressers and wardrobes, built by a pro who brings the tools. | none | Book assembly: `/book?service=furniture-assembly` |
| `backyard` | Get the backyard ready. | Playsets, trampolines and patio sets, assembled where they will stand. | none | See outdoor assembly: `/book?service=outdoor-playsets` |
| `summer-outdoor` | Grills, patio sets and move-in furniture, assembled. | Grills and patio sets built, smart thermostats installed, and new-home furniture assembled in one visit. | none | Book a setup: `/book` |
| `back-to-school` | Ready for the new school year. | Beds, desks and shelves for the dorm or the first apartment, and a thermostat or doorbell for the new home. | none | Book assembly: `/book?service=furniture-assembly` |
| `fall-at-home` | TV and smart home, set up for fall. | TVs mounted, thermostats and doorbells installed and connected to your phone, fire pits assembled. | none | Book a setup: `/book?service=smart-home` |
| `holiday-hosting` | Ready for guests this holiday season. | Guest beds, dining sets and a mounted TV, set up for your guests. | "Thanksgiving is Thursday, Nov 25." (2027) | Book a setup: `/book?service=furniture-assembly` |
| `new-tv-week` | New TV this week? Have it mounted. | TVs mounted with the cords hidden, plus treadmills assembled and thermostats installed. Your pro brings the tools. | none | Book TV mounting: `/book?service=tv-mounting` |
| `holiday-gifts` | Holiday gifts, built and ready. | Trampolines, playsets, bunk beds and exercise bikes, built where they go. Add a checkout note to keep it a surprise. | "Christmas is Saturday, Dec 25." (2027) | Book gift assembly: `/holiday-gift-assembly` once live, else `/book` |

- **Tools only.** Pros bring tools, never mounts, anchors or parts. "Have your wall mount on site" matches the approved C3 footnote.
- **The C3 email strings rewritten to the timing rule** (PR 4, `_engagement-content.js`):

  | Line | Field | Today | Becomes |
  |---|---|---|---|
  | `:88` | `big_game.subject` | "...before the big game" | "Your TV on the wall for the big game" |
  | `:91` | `big_game.headline` | "...before the game" | the registry headline |
  | `:92` | `big_game.body` | ends "we can mount it before the game." | "The big game is on {super_bowl_long}. If a new TV is still on its stand, choose a day and time at checkout and we mount it." |
  | `:172` | `holiday_hosting.preheader` | "...before Thanksgiving" | "Guest beds, dressers and TV mounting for the holidays." |
  | `:175` | `holiday_hosting.body` | "...ready before your guests arrive" | "Hosting this year? We can set up a guest bed, a dresser and a mounted TV for your guests." |
  | `:182` | `holiday_hosting.actionLabel` | "Book before the holidays" | "Book a setup" |
  | `:188`, `:191` | `gift_assembly.subject` and `headline` | "Gifts assembled before the big day" | "Holiday gifts, built and ready" (subject) and the registry headline |
  | `:192` | `gift_assembly.body` | ends "...before the holiday, at a set price." | "...we can assemble it at a set price. Choose your day and time at checkout." |
  | | `smart_home_fall.subject` | "...before the cooler months" | "A smart thermostat and doorbell for fall" |

  - The `holiday_hosting` footnote "Thanksgiving is {thanksgiving_long}." is shown only if `cueFor` passes at send time; otherwise that sentence is dropped.
- **Promotional text drafts** (App Store, 170 characters or fewer, measured):
  - `after-christmas` (138): "Unwrapped a trampoline, playset or treadmill? Book assembly in the app. You see your price before you book and pay after the work is done."
  - `new-year` (146): "Treadmills, bikes, racks and standing desks, assembled where you will use them. You see your price before you book and pay after the work is done."
  - `big-game` (138): "Your TV on the wall for the big game. TV mounting and cord concealment, with your price shown before you book. Pay after the work is done."
  - `backyard` (137): "Playsets, trampolines and patio sets, assembled where they will stand. You see your price before you book and pay after the work is done."
  - The other bases and moments follow the same pattern; each was measured (123-153). `winter-furniture` gets none (section 9, owner steps).
  - "Pay after the work is done" matches the homepage's "Your card is charged after the work is done" (`index.html:730`).

### 3.5 Photos (real AssembleAtEase jobs only; one photo per campaign; never twice on one screen)

**Duplicates are found by perceptual hash, not filename** (16x16 average hash, center crop; `critic/phash.py`):
- Measured duplicates: the hero master against `hero-real-tv-console` = 0, and `real-office-home-ldesk` against `bundle-preview-home-office` = 13.
- The nearest unrelated pair is 66.
- G4 flags anything at 32 or under.

**The drop rule now covers every surface the visitor or follower sees in the same period:**
- **Homepage:** the hero, the 3 rendered bundle cards (`slice(0,3)`) and the guide cards.
- **App:** the service tiles (`SERVICE_PHOTOS`).
- **Social:** the service and AssembleCash posts in the same week as the campaign's season post.

**Fallbacks when a photo is dropped:**
- A surface that already shows the photo draws the photo-less variant at the same size.
- A social slot that would repeat it uses the next service's photo.

**Each registry photo carries:**
- `focus`: the CSS `object-position`, set from G10 screenshots;
- `heroEligible`: whether it meets the default hero's pixel size and landscape shape, measured by G4.

**Portrait crop.** Portrait 3:4 masters in a 4:3 box lose about 44% of their height. The two playground photos are 52-61% green turf by hue (measured), so their focus points sit on the structure, not the grass.

| Campaign | Photo (master, px) | App Home | Website homepage | Notes |
|---|---|---|---|---|
| `after-christmas` | `real-outdoor-dome-climber.jpg` (1200x1600, portrait) | shown | shown | Unused today. Needs -640/-1200 webp. Focus on the climber |
| `holiday-gifts` | `real-outdoor-playset-slide.jpg` (1200x1600, portrait) | shown | shown | Also the C3 gift email photo. Focus on the slide |
| `new-tv-week` | `real-tv-dawg-days-screen-soft.jpg` (new derivative of `real-tv-dawg-days.jpg`, 1448x1086) | shown | dropped (perceptual match to the `:1127` guide card) | The screen area is blurred, because the original shows an ESPN bug, the SportsCenter "SC" set and University of Georgia "DAWG DAYS" marks. Used on every outbound channel. New filename, because the `/assembler` service worker caches by name |
| `big-game` | `real-tv-setup-console.jpg` (1086x1448, portrait) | shown | shown | A clean screen with no marks. Becomes the C3 `big_game` photo too |
| `new-year` | `real-fitness-home-gym.jpg` (1537x1023) | dropped (Fitness tile) | shown | The only real fitness photo. The only `heroEligible` campaign photo today |
| `winter-furniture` | none (photo-less variant) | photo-less | photo-less | It shows Feb 14-21 and only as a fallback after Christmas. Gets a photo from the shot list |
| `backyard` | `real-outdoor-patio-gray.jpg` (680x510) | shown | shown | 680 px is soft at 2x. Replace from the shot list |
| `summer-outdoor` | `real-outdoor-covered-patio.jpg` (680x510) | shown | shown | Soft at 2x, same as above |
| `back-to-school` | `real-furniture-bed-paneled.png` (400x400) | shown | shown | Not on the homepage or the app tiles. The ldesk photo was dropped (duplicate of the home office bundle card and the app Office tile). Soft at 2x. Not in `ENGAGEMENT_PHOTOS`, so the C3 school-year email keeps `real-office-home-ldesk` |
| `fall-at-home` | `real-smarthome-doorbell-vivint.png` (1024x682) | shown | shown | Smart Entry (bundle 5) is not rendered, so no homepage drop. Social drops it from the Smart Home service post that week |
| `holiday-hosting` | `real-furniture-dresser-white.png` (1280x720) | shown | shown | Social's AssembleCash post uses dresser-wood that period |

- **Unused real photos stay unused:** `real-outdoor-catio.jpg`, `real-office-cabinets.jpg`, `real-office-workstations.jpg` and `real-outdoor-sectional.png` (362 px).
- **Shot list (backlog P1)** comes from the owner-approved completion-photo pipeline (`api/_website-photos.js`), with no stock and no generated images:
  - trampoline, treadmill, grill, crib, sofa or wardrobe;
  - a second fitness photo;
  - landscape masters of at least the hero's pixel size.
- **The gift page.** `/holiday-gift-assembly` uses the two gift photos. The band shows one of them only while linking to that page.

### 3.6 Evidence per campaign (search interest = Google Trends 2022-2025, ordinary week = 100, from `trends-2022-2025.txt` and `demand.md`)

| Campaign | Evidence | Confidence |
|---|---|---|
| `after-christmas` | Daily 2025: bike assembly Dec 25 = 100 (Dec 24 = 42, Dec 26 = 30); trampoline assembly Dec 25 = 100. US playset assembly, Christmas week 1284. TaskRabbit: "After Christmas, there's a spike in client activity" (https://www.taskrabbit.com/blog/?p=15888) | High, estimated |
| `holiday-gifts` | US trampoline assembly, Christmas week 501. US bike assembly, Christmas week 267 (we have no kids' bike item: open question 1). PeopleForBikes: 25% of annual kids' bike units sell in December (https://www.peopleforbikes.org/news/kids-bikes-sales-trends). That sentence carries no footnote, so crediting Circana for it is our inference. TaskRabbit keeps a permanent toy-assembly hub (https://www.taskrabbit.com/services/holidays) | High, estimated |
| `new-tv-week` | US "tv mounting": Black Friday week 166 (115 the week before); Texas 164. US treadmill assembly, Black Friday week 203. US smart thermostat 169. Circana: the 2-3 weeks around Black Friday are when shoppers buy the biggest TVs (https://www.circana.com/post/how-big-is-too-big-the-push-for-xxl-tvs). NRF: 202.9M holiday-weekend shoppers (https://nrf.com/media-center/press-releases/thanksgiving-holiday-weekend-draws-a-record-203-million-shoppers). Adobe: Cyber Monday 2025 $14.25B, electronics $3.7B (https://news.adobe.com/news/2025/12/adobe-cyber-monday-hits-record) | High, estimated |
| `big-game` | Weak, which is why it gets two weeks, not three. Weekly: US "tv mounting", big-game week 86 against 98 the week before; Texas 79 against 84. February is Texas's lowest TV-mounting month (85). Daily data shows only a 3-5% lift. TV retail: Circana names only "the week before the Super Bowl" (same source) | Low for searches, Medium for TV retail |
| `new-year` | US treadmill assembly, Jan 181 and Feb 120 monthly; New Year week 204. US Peloton, Jan 161 and Feb 133; New Year week 190. Peloton: its Oct-Mar quarters were 63% of revenue in fiscal 2018-19 (https://www.sec.gov/Archives/edgar/data/1639825/000163982521000256/pton-20210630.htm). The longer `new-year` window (to Jan 30, 2027) follows these late-January levels | High, estimated |
| `winter-furniture` | Census furniture-store sales (not seasonally adjusted, 2023-2025): Feb 93, Mar 103. Presidents Day falls Feb 15, 2027. Mostly a fallback base | Medium |
| `backyard` | US swing set Mar 138, Apr 159, May 155. Texas patio furniture Mar-May 139-143. Texas runs earlier than the US, so it starts Feb 22 | High |
| `summer-outdoor` | US grill assembly: Memorial Day week 169, Father's Day 153, July 4 174. Texas smart thermostat, Jun 125. About 30% of moves happen in summer (https://www.census.gov/library/working-papers/2011/demo/marlay-01.html). HPBA (https://members.hpba.org/Resources/PressRoom/ID/2259/2023-State-of-the-Barbecue-Industry) | High |
| `back-to-school` | Houston ISD started Aug 10, 2026, Dallas ISD Aug 11, Austin ISD Aug 18, UT Austin Aug 24. TaskRabbit: furniture assembly is about 1 in 4 college move-in bookings (https://www.taskrabbit.com/blog/college-move-in-with-taskrabbit/). **The July peaks land here:** Texas smart thermostat Jul 144, the year's high; US video doorbell Jul 122, with its Prime Day week at 171. Hence the thermostat and doorbell. Prime Day moves: 2026 ran June 23-26 (https://aboutamazon.com/news/retail/amazon-prime-day-2026-date), inside `summer-outdoor`, which already carries the thermostat. It is never named | High for furniture, Medium for smart home |
| `fall-at-home` | Sep and Oct are not TV mounting's slowest months. US: Apr 84, May 86, Mar 90, Feb 92, Sep 97, Oct 95; Texas: Feb 85, Apr 86, Sep 94, Oct 97. But they sit well below the Nov-Dec peak (116-123), and the data show no game-day lift, so "game day ready" is retired. Smart home holds steady. Texas fire pit is high from Oct and peaks Nov-Dec (167/162) | Medium |
| `holiday-hosting` | Dining table searches peak in November (112), Black Friday week 127. Airtasker: furniture-assembly demand +207% from two weeks before Thanksgiving to the week after, peaking the week after (https://www.airtasker.com/?p=31777). This is furniture evidence, so it sits here, not under `new-tv-week`. The C3 hosting note is already approved | Medium |

**Dropped or merged, on the evidence:**
- **Valentine's Day:** in 2027 it is the big-game day itself.
- **Mother's Day and Easter:** inside the spring curve.
- **Father's Day, Memorial Day and July 4:** inside `summer-outdoor`.
- **Labor Day:** inside `fall-at-home`.
- **Halloween, MLK Day, Juneteenth, Columbus Day and Veterans Day:** no matching items and no measured lift.
- **Prime Day and Prime Big Deal Days:** Amazon holds PRIME DAY registrations (Reg. 4915349: https://trademarks.justia.com/866/83/prime-86683421.html). The date moves between June and July and is announced about 3 weeks ahead. Its strongest items are already in `summer-outdoor` and `back-to-school`.
- **Cyber Monday:** sits inside `new-tv-week` and is never used in copy.

### 3.7 Exact dates (from `scripts/revise-sim.mjs`)

**The sequence from today through the Feb 22 switch to backyard (Central days):**

| Days | Live campaign | App shows (PR 0 fixed windows; PR 2 computes the same from Jan 12) | Other channels that day |
|---|---|---|---|
| Thu Dec 24, 2026 | `holiday-gifts` | "Holiday gifts, assembled / Through Dec 24" once PR 0 lands. Live today: "Through Dec 31" | none |
| Fri Dec 25 to Thu Dec 31 | `after-christmas` | "Unwrapped gifts, assembled / Through Dec 31" (PR 0 cannot cross the year) | GBP Update posted by hand Dec 25; promotional text set Dec 25 |
| Fri Jan 1 to Sat Jan 30, 2027 | Jan 1-3 `after-christmas` (PR 2 world); PR 0 shows `new-year-home-gym` | "New year, home gym / Through Jan 30" (PR 0). From PR 2: Jan 1-3 "Unwrapped gifts, assembled / Through Jan 3", then "New year: home gym and office / Through Jan 30" | C3 `new_year_setup` Tue Jan 5. Feb 14 enters the 30-day booking window Fri Jan 15 |
| Sun Jan 31 to Sat Feb 13 | `big-game` | "TV on the wall for the big game / Through Feb 13" (PR 0 and PR 2 agree) | Cue "The big game is Sunday, Feb 14."; C3 `big_game` Tue Feb 2 |
| Sun Feb 14 to Sun Feb 21 | `winter-furniture` | PR 2: "New furniture, assembled / Through Feb 21". PR 0's fallback says "Through Feb 28", only if PR 2 has slipped | Presidents Day Mon Feb 15 (bank closure only) |
| Mon Feb 22 to Fri May 14 | `backyard` | "Backyard season / Through May 14" | C3 `spring_outdoor` Tue Feb 23 |

**Fixture table for the guard** (every Central day 2026-2035 resolved to exactly one campaign):

| Campaign | 2026 | 2027 | 2028 | 2029 | 2030 |
|---|---|---|---|---|---|
| after-christmas (from the prior year) | Jan 1-3 | Jan 1-3 | Jan 1-3 | Jan 1-3 | Jan 1-3 |
| new-year | Jan 4-24 | Jan 4-30 | Jan 4-29 | Jan 4-27 | Jan 4-26 |
| big-game | Jan 25-Feb 7 | Jan 31-Feb 13 | Jan 30-Feb 12 | Jan 28-Feb 10 | Jan 27-Feb 9 |
| winter-furniture | Feb 8-21 | Feb 14-21 | Feb 13-21 | Feb 11-21 | Feb 10-21 |
| backyard | Feb 22-May 14 | Feb 22-May 14 | Feb 22-May 14 | Feb 22-May 14 | Feb 22-May 14 |
| summer-outdoor | May 15-Jul 5 | May 15-Jul 5 | May 15-Jul 5 | May 15-Jul 5 | May 15-Jul 5 |
| back-to-school | Jul 6-Aug 31 | Jul 6-Aug 31 | Jul 6-Aug 31 | Jul 6-Aug 31 | Jul 6-Aug 31 |
| fall-at-home | Sep 1-Oct 31 | Sep 1-Oct 31 | Sep 1-Oct 31 | Sep 1-Oct 31 | Sep 1-Oct 31 |
| holiday-hosting | Nov 1-25 | Nov 1-24 | Nov 1-22 | Nov 1-21 | Nov 1-27 |
| new-tv-week | Nov 26-Dec 3 | Nov 25-Dec 2 | Nov 23-30 | Nov 22-29 | Nov 28-Dec 5 |
| holiday-gifts | Dec 4-24 | Dec 3-24 | Dec 1-24 | Nov 30-Dec 24 | Dec 6-24 |
| after-christmas | Dec 25-31 | Dec 25-31 | Dec 25-31 | Dec 25-31 | Dec 25-31 |

- The big-game rows use the computed 2nd Sunday of February: Feb 8, 2026; Feb 14, 2027; Feb 13, 2028; Feb 11, 2029; Feb 10, 2030.
- If the NFL sets a different date, the owner moves `super_bowl` once. `big-game`, the `new-year` end, the C3 `big_game` date and Easer Topic 5 all follow.

**C3 email dates under the new rule** (first Tuesday on or after the bound campaign's effective start; next bank business day on a closure; refused if fewer than 7 days of the campaign remain):

| Note | 2027 | 2028 | Code today (2027) |
|---|---|---|---|
| `new_year_setup` | Jan 5 | Jan 4 | Jan 5 |
| `big_game` | **Feb 2** | Feb 1 | Jan 26 |
| `spring_outdoor` | **Feb 23** | Feb 22 | Mar 2 |
| `move_in_season` | **May 18** | May 16 | May 4 |
| `school_year` | **Jul 6** | Jul 11 | Jul 13 |
| `smart_home_fall` | Sep 7 | Sep 5 | Sep 7 |
| `holiday_hosting` | Nov 2 | Nov 7 | Nov 2 |
| `gift_assembly` | Dec 7 | Dec 5 | Dec 7 |

- **Caps, 2026-2035:** the smallest gap is 21 days and no month has more than 2, so the shared `CUSTOMER_CAPS` (14-day gap, 2 a month) hold.
- `scripts/test-engagement-calendar.mjs:17` is rewritten to these dates in PR 4.

---

## 4. Architecture

### 4.1 The one registry: `api/_campaign-registry.js` (server-only, PR 2)

**Why a server file, not the pricing catalog:**
- The browser never reads campaigns. The catalog loads on `/book` and the homepage, so copy inside it ships about 6 KB (estimated) to every booking page for nothing.
- Every copy edit would otherwise be a change to the pricing file.

**What PR 2 does:**
- PR 2 deletes `seasons` from `booking-source-of-truth.js` in the same change that adds the registry. `scripts/test-no-line-voltage-items.mjs` then reads the registry instead.
- Items are references. A test resolves each against `getBookingCatalog()` (`api/_pricing.js:10-19`) and fails on any missing item, add-on, quote item or crew above 1.
- The registry holds no price, no colour field and no hex.

**Shape (two entries shown):**

```js
export const CAMPAIGNS = Object.freeze([
  // kind 'base': fixed MM-DD; the six cover every day once (winter-furniture wraps 12-25..02-21).
  { slug: 'backyard', kind: 'base', from: '02-22', to: '05-14',
    title: 'Backyard season', symbol: 'tree.fill',
    headline: 'Get the backyard ready.',
    support: 'Playsets, trampolines and patio sets, assembled where they will stand.',
    cta: { label: 'See outdoor assembly', path: '/book?service=outdoor-playsets' },
    photo: { file: 'real-outdoor-patio-gray', ext: 'jpg', focus: '50% 60%', heroEligible: false,
             alt: 'Gray patio furniture assembled on a covered patio by an AssembleAtEase pro.' },
    items: [ { service: 'Outdoor & Playsets', name: 'Swing set, playset or playhouse (manual says up to 3 hours)' }, /* ... */ ],
    es: { title: 'Temporada de patio', headline: '...', support: '...' } },   // served only with SEASON_ES_ENABLED

  // kind 'moment': dates from api/_engagement-calendar.js anchors; lower priority wins.
  { slug: 'big-game', kind: 'moment', priority: 4,
    start: { anchor: 'super_bowl', offset: -14 }, end: { anchor: 'super_bowl', offset: -1 },
    cue: { anchor: 'super_bowl', text: 'The big game is {anchor_long}.' },
    edges: {},                      // after-christmas: { minStart: 'christmas+0' }; holiday-gifts: { maxEnd: 'christmas-1' }
    title: 'TV on the wall for the big game', symbol: 'football.fill', /* headline, support, cta, photo, items */ },
]);
```

- The `focus` values are placeholders until the G10 screenshots set them.

### 4.2 Date rules come from the calendar module, never a second calendar

- `api/_engagement-calendar.js` gains one export, `campaignAnchor(key, year, overrides)`.
  - `new_year` and `christmas` are fixed.
  - `super_bowl` and `thanksgiving` come through `resolveEvent()`, so Thanksgiving comes from `bankHolidaysForYear`. No `nthWeekday` call is added.
- `seasonalEvents()` drops `move_in`, `back_to_school` and `post_holiday` (D3).
- `CUSTOMER_NOTE_RULES` becomes a binding table, `{ noteKey: campaignSlug }`. Its human `rule` labels are rewritten, for example "First Tuesday of the big-game campaign". `customerNoteDate()` derives the date from the campaign.
- The two existing readers keep their function signatures.

### 4.3 The resolver: `api/_campaigns.js` (new, pure apart from the override loader)

- **`campaignWindows(year, { overrides })`:** nominal and effective windows for one campaign year.
- **`activeCampaign(day, { overrides })`:**
  - Candidate moments come from campaign years y-1 and y. The lowest priority wins; otherwise the base whose MM-DD holds the day, with wrap handled.
  - It returns the campaign, `effectiveEnd`, `through` (Feb 29 handled) and items filtered to bookable main items.
  - **3-item floor:** with fewer than 3 items left, the moment is passed over, and a Live Ops alert names the missing items.
- **`campaignSchedule(fromDay, days, opts)`:** the timeline for the owner panel, the blog engine, C3, social, Easer topics and owner reminders.
- **`ownerStepsDue(day)`:**
  - promotional text due 2 days before each start, skipping `winter-furniture` (section 9);
  - GBP holiday hours due 10 days before each closure and Christmas Eve;
  - "confirm the big game date";
  - the gift page refresh;
  - seasonal blog posts.
  - One function, rendered by both the daily summary and Live Ops from PR 2b.
- **`cueFor(campaign, now)`** returns `{ text, validUntil }` or `null`:
  - Let A be the anchor date. Return null unless A is within `bookingWindow(now)`.
  - Each of the first 3 displayed items needs at least one (date before A, window) pair from `openBookingSlots(date, now)` that fits. Outdoor items are tested with `catalog.outdoorCartFits(date, window, [{ item, qty: 1, highHours: laborFor(item).highHours }])`. Once the closure switch exists, closed days are excluded.
  - `validUntil` is the cutoff instant (window start minus the same-day lead time) of the last fitting pair, capped at the next Central midnight.
  - "Open" means the calendar offers the window, as `/book` shows it. It is not a promise that a pro is free.
  - The text is the registry template with `formatLongDate`.
  - On Dec 24, 2026 at 9 AM the last daylight-fitting gift window (12 PM) passed, so the gift cue would have been withdrawn then, even though evening windows were still open for indoor items.
- **`loadCampaignOverrides(sb)`:**
  - Reads `campaign:*` and `super_bowl` rows, with an 800 ms timeout and a 5-minute memo.
  - On failure it returns `[]` and writes one `operational_events` row (`campaign_overrides_unavailable`) per instance per hour. The panel shows "Using computed dates since <time>".
- **One writer of overrides: `api/_calendar-overrides.js`** (new). It exports `validateOverride`, `saveOverride` and `clearOverride`, used by both `api/owner/engagement.js` (its `calendarOverride`/`calendarClear`, `:450-485`) and `api/owner/campaigns.js`.
  - Preferably folded into the engagement PR before it merges, otherwise in PR 2b.
  - **Rules:**
    - `campaign:<slug>` moves start (`event_date`), end (`end_date`) or skips, for one year.
    - Start after end is refused, as is a run over 92 days or a start more than 45 days from the computed one.
    - Skipping a base is refused, as is breaking a hard edge (3.1).
    - A `note:<key>` date outside its bound campaign's effective window is refused: "Choose a date between <start> and <end>, while <campaign title> is showing."
    - The big game moves only through `super_bowl`.
    - Next year computes fresh, with no carry-over.
- **Migration 156** (`api/migrations/156_campaign_calendar.sql`). It is the next free number: 148-155 are taken on origin/main (155 became `155_close_public_execute_and_waitlist_insert.sql`, PR #604, after this plan was first written). **147 is not touched**, because another session is about to hand it to the owner.
  - A `DO` block refuses with "Run migration 147 first" if `engagement_calendar_overrides` is missing.
  - `ALTER TABLE engagement_calendar_overrides ADD COLUMN IF NOT EXISTS end_date DATE`, and the says-something check is replaced with `skip OR event_date IS NOT NULL OR end_date IS NOT NULL`.
  - `CREATE TABLE campaign_copy`:
    - `id`; `campaign_slug` (`^[a-z0-9-]{1,40}$`);
    - `year` (NULL = permanent); `lang` (`en`/`es`); `version`;
    - `title` ≤32, `headline` ≤60, `support` ≤120, `cta_label` ≤24, `cue_template` ≤80, `promo_text` ≤170;
    - `saved_by`, `created_at`;
    - unique (slug, year, lang, version).
    - RLS on, and access revoked from anon and authenticated.
  - This is a dedicated table, because `engagement_content_blocks` cannot hold campaign copy:
    - `program_key` references `engagement_programs`, which allows only email categories (`147:63-71,97-99`);
    - it has no title, support, cue or Spanish column;
    - `body_md` is NOT NULL.
  - This is a critical module under Article 10; the intent is stated here.

### 4.4 Public API

**`GET /api/season` (new, `api/season.js`): the website's only seasonal read.**

```json
{ "day": "2026-12-26",
  "campaign": { "slug": "after-christmas", "kind": "moment", "title": "Unwrapped gifts, assembled",
    "through": "Jan 3", "ends": "2027-01-03",
    "headline": "Unwrapped something that needs building?",
    "support": "Trampolines, playsets, treadmills and TVs, assembled or mounted. Your pro brings the tools.",
    "cue": null,
    "photo": { "webp": "/images/real-outdoor-dome-climber-640.webp", "fallback": "/images/real-outdoor-dome-climber.jpg", "focus": "50% 35%", "alt": "..." },
    "cta": { "label": "Book assembly", "href": "/book" },
    "items": [ { "service": "Outdoor & Playsets", "name": "Trampoline assembly (11–14 ft)", "price": 389, "href": "/book?add=..." } ] } }
```

- **Prices** come from the catalog on the server (3.4). G5 keeps prices out of the app payload, and G9b holds the band prices equal to the catalog.
- **It ignores every query string.** One cache key, no time travel. The owner previews through the owner API.
- **Cache-Control:**
  - `max-age` = min(60, seconds to the next Central midnight).
  - `s-maxage` = min(900, seconds to the next Central midnight, and while a cue is present, seconds to the cue's `validUntil`).
  - `stale-while-revalidate` = 60, except 0 inside the last 16 minutes before Central midnight or before `validUntil`.
  - `stale-if-error` is capped the same way.
  - So neither a browser nor the CDN serves yesterday's campaign or an expired cue. Owner edits show within 15 minutes.
  - Vercel honours `s-maxage` on function responses (https://vercel.com/docs/headers/cache-control-headers).
- **Applied on the server:** `campaign_copy` overrides, the homepage photo drops and the cue.

**`GET /api/booking/catalog`: the app's existing read, unchanged contract.**
- `season` keeps `{slug,title,symbol,through,items}`.
- It adds optional fields that 1.0.1 ignores:
  - `subtitle` (= support);
  - `cue`;
  - `photo` (after the app-tile drop) and `focus`;
  - `cta_label`.
- It stays `no-store`.
- The resolver call sits inside `try/catch`. Any error returns `season: null` with the catalog still 200 (G11).
- **Spanish:** `es` copy and an `es` `through` (for example "3 ene"), only with `SEASON_ES_ENABLED` and `Accept-Language: es*`. **Unverified:** that the app's URLSession sends it. Check on a device before switching it on.

### 4.5 How every channel reads it

**a. App Home**
- **With no new build** (1.0.1, today):
  - The card switches by date from the server: title, symbol, "Through X" and items, still with no prices.
  - It changes on the next cold launch or pull-to-refresh after Central midnight.
  - `season: null` hides it.
- **With build 1.0.2** (on the owner's say; section 7):
  - **New Home order:** search box, live-visit bar, `SuggestionCard`, **season card**, Services, Bundles.
  - When the season symbol equals the `SuggestionCard` symbol shown (for example `gift.fill` with a live offer), the season card draws `sparkles`, so two identical icons never stack.
  - It gains the photo (with `focus`), the support line and the cue line.
  - The catalog reloads on foreground when the Central day changed.
  - A booking started from the card sends `attribution.promotion = "season:<slug>"`. It is first-party, with no device identifier.
  - Universal links cover `/app/*` only (section 7).

**b. Website homepage: the seasonal band and the seasonal look**
- **Placement.** `<section id="season-band" class="season-band" data-nosnippet aria-labelledby="season-band-title">` sits directly after the mobile intro section and before `.people-band` (`index.html:766`), below the LCP hero on both layouts.
  - `data-nosnippet` is in the static HTML (https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag).
- **No layout shift, no hidden state, works without JavaScript.**
  - The section ships **visible**, holding the static evergreen variant, "Every service, with its price", which links to `/pricing`.
  - `assets/js/site-season.js` (deferred, homepage only) fetches `/api/season` and swaps the content **in place at the same geometry**. On failure or a 3-second timeout, the evergreen variant simply stays.
  - With JavaScript off, the visitor sees the evergreen variant. Nothing is ever blank.
  - **Fixed geometry:**
    - a fixed `min-height` per breakpoint;
    - the photo box `aspect-ratio: 4/3` with `object-fit: cover` and the registry `focus`;
    - the headline clamped to 2 lines, the support to 2 and the cue to 1 reserved line;
    - one row of 3 item chips with prices, and one CTA.
  - **Photo-less variant:** the same box as a tinted panel (`--cyan-light`) carrying the app title in `--font-display`.
  - Good CLS is 0.1 or less, and reserving space is the documented fix (https://web.dev/articles/optimize-cls).
- **The look.**
  - Brand tokens only: `--cyan`, `--cyan-dark`, `--cyan-light`, `--ink`, `--font-display`, `--font-body`.
  - The CSS is scoped inside `index.html`, never in `marketing.css`.
  - No new hex, no red, no green, no snowfall, no clip-art, no countdown, no carousel, no autoplay.
  - NN/g: outdated holiday content is the biggest problem, and splash pages are "almost always bad" (https://www.nngroup.com/articles/celebrating-holidays-and-special-occasions-on-websites/).
  - Premium brands on Dec 24 changed copy and categories, not palettes: Apple (https://www.apple.com/shop/gifts), IKEA (https://www.ikea.com/us/en/).
  - Mueller: colour and element moves do not hurt rankings (https://www.seroundtable.com/google-rankings-website-theme-32124.html).
- **The seasonal hero is built now, behind a flag (PR 9).**
  - **Why middleware.** A `vercel.json` rewrite cannot override `index.html`: "precedence is given to the filesystem prior to rewrites being applied... rename your static file" (https://vercel.com/docs/project-configuration/vercel-json). Renaming `index.html` would break smoke-check, page-governance, generate-llms and the nav sync, which all read it. Routing Middleware "runs your code... before Vercel checks the CDN cache" and is available on all plans (https://vercel.com/docs/routing-middleware).
  - **Build:**
    - Root `middleware.js` with matcher `"/"` only.
    - Flag off, or any error: `next()`, which serves the untouched static `index.html`.
    - Flag on: rewrite to `api/home.js`. That function reads the bundled `index.html` and replaces only the hero `<picture>` and its preload link between two marker comments with the live campaign's photo, when that photo is `heroEligible`. Otherwise it returns the file unchanged.
    - It is cached with the same `s-maxage` rule as `/api/season`.
  - **The hero H1, eyebrow, title, meta and `og:image` never change.**
  - **Proof before the owner flips `SEASONAL_HERO_ENABLED`:** on the PR's Vercel preview, LCP is 2.5 s or less on mobile and desktop, CLS is 0, and the static fallback is proven by a forced error.
  - **Today only `new-year` has a hero-eligible photo.** The shot list adds more.
- **What stays as is:** the offer bar and its trust line; one seasonal slot per page; the homepage title and meta, which stay evergreen.

**c. /book seasonal row**
- One row on the service-picker step, below the service tiles: the campaign title and up to 3 item chips that add through the existing `?add=` handler.
- It is filled from `/api/season`, with no row on failure.
- No row inside the cart, schedule or payment steps.
- It ships after the `book.html` to `assets/js/book-page.js` split lands.
- **Server switch:** `SEASON_BOOK_ROW_ENABLED`. A chip tap calls `AAEAcquisition.notePromotion('book_row:<slug>')`.

**d. Seasonal SEO page: `/holiday-gift-assembly` (one new page, February 2027)**
- **Justified under the anti-duplication rule.**
  - It serves a cross-service intent ("assemble a gift": outdoor, fitness and furniture together) that no service page serves.
  - It is statewide, with no year and no city.
  - TaskRabbit keeps the same permanent hub (https://www.taskrabbit.com/services/holidays). We do not copy city variants: Google treats them as doorways (https://developers.google.com/search/docs/essentials/spam-policies).
- **Unique content:**
  1. The gift items with their real catalog prices, time (`hoursText`) and crew, generated by a script and guarded so they cannot drift.
  2. Keeping it a surprise (a checkout note, assembly while children are out); what to have on site (every box, the manual, a level spot); pros bring tools only.
  3. The same list for unwrapped gifts.
  4. **A visible evergreen FAQ:**
     - "Which days and times can I book in December?" Answer: the booking calendar shows every open day and time, and outdoor items show only windows that finish in daylight.
     - How long a playset takes, by manual hours.
     - Bunk-bed guardrails.
     - Who brings parts.
     - No Christmas Eve hours are stated until open question 3 is answered.
  5. The two gift photos.
  6. Buttons that pre-fill `/book?add=`.
- **Retire** the blog topic `holiday-gift-assembly-planning` (same intent).
- **Title, description and JSON-LD.**
  - Title: "Holiday Gift Assembly in Texas | AssembleAtEase" (47 characters). Description: 110-165 characters.
  - JSON-LD: `Service` (`serviceType` "Holiday gift assembly", `provider` the existing organization `@id`, `areaServed` State Texas) plus `BreadcrumbList`.
  - No `Event` (https://developers.google.com/search/docs/appearance/structured-data/event).
  - No seasonal `Offer` or `priceValidUntil`.
  - No `FAQPage`: that rich result is gone (https://developers.google.com/search/updates).
- **Indexing lead time.**
  - Publish in **February 2027**, about 9 months before its first peak. Never noindex it, remove it or give it `unavailable_after` (https://www.seroundtable.com/google-dedicated-pages-for-seasonal-sales-events-32056.html).
  - Google: create the page "well before", use a recurring URL and link it from the home page (https://developers.google.com/search/blog/2020/10/best-practices-black-friday).
  - Refresh deadline each year: Thanksgiving − 30 (Oct 26, 2027), as an `ownerStepsDue` line.
- **Internal links:**
  - **Permanent:** an `extraGuide` link "Gift assembly for the holidays" is added to the `playset-assembly` and `fitness-equipment-assembly` guide configs of the four hub cities in `scripts/build-flagship-service-pages.mjs` (`austin :104`, `dallas :151`, `houston :190`, `san-antonio :233`). That is exactly 8 pages: `playset-assembly-{austin,houston,san-antonio,dallas}-tx.html` and `fitness-equipment-assembly-{austin,houston,san-antonio,dallas}-tx.html`, regenerated by the flagship builder and `scripts/generate-location-pages.js`.
    - The other 100 city pages are untouched, so their `lastmod` does not move.
    - The trampoline and playset blog posts also link to the page.
  - **Seasonal:** the homepage band during `new-tv-week`, `holiday-gifts` and `after-christmas`.
- **Discovery.**
  - `sitemap.xml` (`lastmod` from git via `sync-sitemap-lastmod.mjs`), IndexNow and `scripts/generate-llms.mjs` `SITE_PAGES` (`:47`).
  - `PUBLIC_PATHS` in `api/_attribution.js:5` gains `/holiday-gift-assembly`.
- **No other seasonal landing pages:** no `/black-friday`, `/new-year`, `/big-game`, `/back-to-school` or `/backyard`.
- **Christmas 2026 on the website: nothing changes, and we say so.**
  - A page published Dec 24 cannot be crawled and ranked by Dec 25.
  - The website's first seasonal change is the January band (PR 3, Jan 20).
  - This Christmas, the reach comes from the app (PR 0), the GBP Update, a social post and the promotional text.

**e. Customer seasonal emails (C3, engagement build)**
- **Binding:**

  | Note | Campaign |
  |---|---|
  | `new_year_setup` | `new-year` |
  | `big_game` | `big-game` |
  | `spring_outdoor` | `backyard` |
  | `move_in_season` | `summer-outdoor` |
  | `school_year` | `back-to-school` |
  | `smart_home_fall` | `fall-at-home` |
  | `holiday_hosting` | `holiday-hosting` |
  | `gift_assembly` | `holiday-gifts` |

- **One name:** each note's `eyebrow` is the campaign's app title and its `headline` is the registry website headline. G8 checks both, not just the slug.
- **Date:** first Tuesday on or after the campaign's effective start; next bank business day on a closure; skipped when the campaign is skipped; refused with fewer than 7 days left (3.7).
- **`move_in_season` is rewritten to its campaign**, so its photo fits:
  - label line "Grills, patios and move-ins";
  - headline "Grills, patio sets and move-in furniture, assembled.";
  - body "If a grill, a patio set or new-home furniture is waiting in boxes, we can assemble it in one visit, at a set price.";
  - rows `Grill (gas / charcoal assembly)` $129, `Outdoor dining set (table + 6+ chairs)` $219 and `Bed frame — queen` $119. The `approvedPrice` values need the owner's approval in the PR;
  - path `/book`, photo `real-outdoor-covered-patio.jpg`.
- **Photos.** A note's photo is its campaign's photo when that file is in `ENGAGEMENT_PHOTOS`; otherwise the note keeps its own, still unique among notes. The resulting changes to the engagement build's defaults:

  | Note | Photo today | Becomes |
  |---|---|---|
  | `big_game` | dawg-days | setup-console |
  | `spring_outdoor` | dome-climber | patio-gray |
  | `move_in_season` | dresser-white | covered-patio |
  | `smart_home_fall` | doorbell-adt | doorbell-vivint |
  | `holiday_hosting` | dresser-wood | dresser-white |

  `school_year` keeps ldesk, because bed-paneled is not an email photo. All 8 note photos stay distinct.
- **Win-back (C5/C6)** borrows the note bound to the campaign live on the send day. On a day whose campaign has no note, it uses **the next campaign's note**:
  - `after-christmas` uses `new_year_setup`;
  - `new-tv-week` uses `gift_assembly`;
  - `winter-furniture` uses `spring_outdoor`.
  - A pre-Christmas idea is never used after Dec 24, and G8 checks this for 2026-2035.
- **No note for** `after-christmas`, `new-tv-week` or `winter-furniture`, because of the caps. The Chairman's earlier ruling stands: volume is the risk.

**f. Easer program (engagement build)**
- **The weekly note.**
  - Its outlook adds one informational line: "Customers are seeing: <campaign title> (<three items>)".
  - The section "Demand outlook: the 2 weeks before each season starts" (`seasonal-calendar.md:70`) reads `campaignSchedule`.
- **Topic binding.** Each topic is sent in the ISO week containing its date:

  | Topic | Sent in the ISO week containing |
  |---|---|
  | 5 | the first Monday on or after `big-game`'s start |
  | 18 | the first Monday on or after `summer-outdoor`'s start |
  | 33 | the first Monday on or after `fall-at-home`'s start |
  | 44 | Thanksgiving − 3 |
  | 45 | Thanksgiving + 4 |
  | 46 | the first Monday on or after `holiday-gifts`'s start |
  | 50 | the first Monday on or after Christmas − 13 |

  - Topic 50's action is "turn on availability for Dec 26-31", so it must arrive before Christmas.
  - Christmas − 14 was tested and rejected: it lands in the same ISO week as Topic 46 in 2027 (week 49).
- **Swap rule.** An anchored topic takes its landing week, and the fixed topic that lived there moves into the anchored topic's home week.
  - G15 checks every year 2026-2035: one topic per ISO week, every topic once, and no two anchored topics in one week.
  - 2027 landing weeks: T5 week 5, T18 20, T33 36, T44 47, T45 48, T46 49, T50 50.
- **Copy fixes (Article 16 and 17).**
  - **Topic 5:** today "TV mounting bookings rise in the weeks before the Super Bowl" (`easer-topic-library.md:97-104`) is unsupported with 13 jobs and falling Texas data, and names the event. It becomes "The big game is {super_bowl_date}. From {big_game_start}, customers see TV mounting for the big game in the app and on the website." The subject and preheader drop "Super Bowl".
  - **Topic 46:** drops "bikes" until the catalog has a bike item (open question 1).
  - **Topics 18, 44, 45 and 50** state market patterns as facts. They are reworded to what customers are shown that week.

**g. Auto-social and Google Business Profile**
- **Facebook.** `FACEBOOK_ROTATION[0]` becomes `'season'`, which falls back to `'service'` when the resolver returns nothing. The day is the Central day.
  - Each week of a long campaign features the next item in its list.
  - **Text:** the headline, the support line, "<item>, from $<catalog price>.", the existing "See the price for your items and book online." and the link. Prices are allowed on social.
- **GBP** gets a season path in `api/_social-automation.js`: today `:65` sends every non-Facebook channel a blog post.
  - The GBP slot kind is `'season'` on each campaign's start day, and mid-campaign for campaigns of 28 days or more. On other days it stays `'blog'`.
  - It is posted as an Update ("What's New" with Learn more, `_social-publisher.js:236-243`).
  - Never the Event type. Offer type only for an owner-approved dated offer.
  - Sterling Sky: real photos earned 2.13 clicks against 0.38 for stock (https://www.sterlingsky.ca/google-posts/), and posts showed no ranking effect (https://www.sterlingsky.ca/do-google-posts-impact-ranking/).
- **The publisher's `canonicalArticleUrl` is not changed.** It rewrites only `/blog/` links (`_social-publisher.js:177`). Widening it to `/book` would overwrite the season tags with `gbp_buffer`.
- **Links (allowed prefixes only):**
  - Facebook `utm_source=facebook&utm_medium=social&utm_campaign=season_<slug>`;
  - GBP `utm_source=google&utm_medium=organic&utm_campaign=gbp_season_<slug>`.
  - `season` is added to `CAMPAIGN_PREFIX` in both attribution files (D8).
- **Image:** the campaign master, JPG or PNG (`scripts/test-social-images.mjs`), with the social drop rule (3.5).

**h. Auto-blog**
- `BLOG_CALENDAR` replaces `months[]` with `campaign: '<slug>'`, or none for evergreen. `pickNextTopic` prefers an unused topic whose campaign's next effective start is 30-75 days ahead.
- **Re-binding:**

  | Topic slug | Campaign |
  |---|---|
  | `new-year-home-gym-setup` | `new-year` |
  | `game-day-tv-and-sound-setup` | `big-game` and `new-tv-week` |
  | `backyard-playset-assembly-guide` | `backyard` |
  | `trampoline-assembly-and-safety-net` | `backyard` |
  | `patio-furniture-assembly-guide` | `backyard` |
  | `back-to-school-desk-and-bed-setup` | `back-to-school` |
  | `bunk-bed-and-loft-bed-assembly-safety` | `back-to-school` |
  | `move-in-week-setup-plan` | `summer-outdoor` |
  | `smart-thermostat-installation-and-c-wire` (published) | `back-to-school` |
  | `video-doorbell-installation-guide` (published) | `fall-at-home` |
  | `home-security-camera-placement` | `fall-at-home` |
  | `mounting-a-tv-above-a-fireplace` (published) | `holiday-hosting` |
  | `holiday-gift-assembly-planning` | retired |

  - `game-day-tv-and-sound-setup` is retitled "Big game TV setup: placement, soundbar and streaming". Its topic text drops "before the season" (`_blog-engine.js:74`).
- **The three posts this season are written by hand** in a worktree off `origin/main`, using `scripts/lib/blog-article-page.mjs` as it exists on `origin/main`, never the main folder's dirty copy.
  - The engine has no manual trigger and is off.
  - This session or the next writes each post with catalog prices; the owner merges on push.
  - **Be honest about reach:** a post published now serves the C3 email and social links this season and ranks for 2028, not for January 2027.
  - Each post is updated in place every year. No city versions.

**i. App Store: promotional text and In-App Events**
- **Promotional text.** 170 characters, changeable "without requiring an updated submission" (https://developer.apple.com/help/app-store-connect/reference/app-information/platform-version-information).
  - It is generated from the registry, and the owner pastes it 2 days before each start (`ownerStepsDue`).
  - One developer reports about 48 hours to appear (https://developer.apple.com/forums/thread/728615); unverified.
- **In-App Events: not now.** Apple lists general awareness and price promotions without new content as poor candidates (https://developer.apple.com/app-store/in-app-events/). The deep link must reach the right destination (Guideline 2.3.13: https://developer.apple.com/app-store/review/guidelines/).
  - Trigger: a new seasonal bundle and working universal links. Then submit 7 or more days ahead (https://developer.apple.com/distribute/app-review/).
- **Custom product pages** come after universal links (https://developer.apple.com/app-store/custom-product-pages/).
- **Seasonal app icons: never.** They alter the logo.

**j. Google Business Profile: owner steps**
- **Holiday hours.** Set special hours for Dec 25 and Jan 1 now (https://support.google.com/business/answer/6303076). From PR 2b, `ownerStepsDue` reminds the owner 10 days before each closure and before Christmas Eve.
- **This week.** Post the `after-christmas` Update on Dec 25 by hand:
  - photo `real-outdoor-dome-climber.jpg`;
  - link `https://www.assembleatease.com/book?utm_source=google&utm_medium=organic&utm_campaign=gbp_season_after-christmas`. Every part of it passes today's allowlist.

**k. Google Ads: seasonal copy notes (Houston campaign 24490173783 is not serving until the overdue balance is paid)**
- **Headlines** come from the registry, cut to RSA limits. The `holiday-gifts` set: "Holiday Gift Assembly", "Trampolines and Playsets Built", "See Your Price Before You Book".
- **Never in ad text:**
  - "Super Bowl", "Prime Day", "Cyber Monday" or competitor names;
  - "% off", "sale", "deal", "cheapest" or "hurry";
  - any "before <event>" promise.
  - Google may restrict a trademark in ad text (https://support.google.com/adspolicy/answer/6118).
- **Final URL:** the CTA path plus `utm_source=google&utm_medium=cpc&utm_campaign=season_<slug>`, which is allowed once `season` is in `CAMPAIGN_PREFIX`.
- **Before any seasonal ad,** fix the "From $349" playset ad.

**l. Partners and measurement**
- **Partners.** `/api/season` is public, so the partner kit can show the same line. The partner's ref code stays in `utm_campaign` with `utm_content=<slug>`, which is already allowed for partners in both files.
- **No UTM on internal links.** Mueller on internal tracking parameters: "try to clean that up as much as possible, so that we can stick to the clean URLs" (https://www.seroundtable.com/google-tagging-internal-links-google-27144.html). Session-first-touch UTMs would also be overwritten or ignored (`attribution.js:70-74`).
- **The `promotion` attribute.**
  - It is named so to avoid confusion with the existing `entryAudience` field, and it matches GA4's promotion vocabulary.
  - **Browser:** `assets/js/attribution.js` exports `notePromotion(id)`. It stores the last internal promotion in `sessionStorage`, separate from the first-touch UTM, under the same consent gate (`:9-23`), and `capture()` returns it. The band CTA and chips, the /book row and the gift-page buttons call it on click.
  - **Server:** `api/_attribution.js` keeps `promotion` when it matches `^(season_band|book_row|gift_page|season):<known campaign slug>$`. `booking.js` is not changed; it already stores `cleanAcquisitionAttribution(...)` (`:779`).
  - **App 1.0.2** sends `season:<slug>`.
- **GA4** recommended events `view_promotion` and `select_promotion` (https://developers.google.com/analytics/devguides/collection/ga4/reference/events), with:
  - `promotion_id` = slug;
  - `promotion_name` = title;
  - `creative_slot` = `season_band`, `book_row` or `gift_page`.
  - They are consent-gated by the existing analytics module.
- **The owner panel** lists bookings by campaign as the rows themselves. A booking belongs to a campaign through `promotion`, or through `utm_campaign` `season_<slug>` / `gbp_season_<slug>`.
  - Labels say "Counts include only visitors who accepted analytics, so each count is a floor".
  - Every window is marked "Estimated" until two seasons of our own bookings exist.

---

## 5. Owner controls: a "Seasonal" tab (PR 5) and reminders before it (PR 2b)

The engagement build has the owner API (`api/owner/engagement.js`) but no panel UI yet. PR 5 adds the Seasonal tab inside the Communications view when that UI lands, or as its own panel. It also adds `api/owner/campaigns.js` (GET and POST, `verifyOwner` on every call).

1. **Live now.** What each surface shows today, rendered by the same functions that serve it:
   - the app card;
   - the homepage band and hero, the hero only when the flag is on;
   - today's or the next social post;
   - the next GBP Update;
   - the next C3 note and its date;
   - the current promotional text with a Copy button.
2. **Next up.** The next campaign, its start and its days remaining, with the computed date beside any override.
3. **Timeline.** This year and next as one horizontal band per campaign, in sky shades only.
4. **Preview any date.** Every surface above renders for that day. Owner API only.
5. **Move, extend or skip** a moment for this year only, through `api/_calendar-overrides.js`. **Move the big game date.** Every refusal states its reason:
   - "Start is after the end";
   - "A moment can run at most 92 days";
   - "Base seasons cannot be skipped";
   - "Unwrapped gifts starts on Christmas Day";
   - "Choose a date between <start> and <end>, while <title> is showing".
6. **Edit copy:** title (32), headline (60), support (120), CTA label (24), cue template, promotional text (170) and Spanish fields.
   - Saved as versions in `campaign_copy`, "this year only" or permanent, with Revert.
   - The save runs G7 and refuses with the exact rule and sentence.
7. **Photo.** Pick from real photos not used by another campaign. The picker hides files that would be dropped on a surface and says which.
8. **Deadlines.** `ownerStepsDue`. **From PR 2b, before this tab exists**, the same lines appear in the daily summary email (`api/cron/daily-summary.js`) and as Live Ops alerts (`api/owner/live-ops.js`). Both render one function, so the owner is reminded starting in January.
9. **Results.** Bookings per campaign and band clicks, each number opening its rows, marked Estimated or Actual, with the "floor" label.

---

## 6. Guards and tests (each wired into `npm run governance:truth`, `npm run test:launch` or `npm run test:e2e`; CRLF-safe)

| # | Guard | What it holds |
|---|---|---|
| G1 | `scripts/test-campaign-calendar.mjs` (new) | Every Central day 2026-01-01 to 2035-12-31 resolves to exactly one campaign. No two moments share a priority. Bases cover every MM-DD once, Feb 29 and the wrap included. The Central midnight holds (`2027-01-01T03:00Z` is still Dec 31). No hosting campaign on any Dec 25-31, with `after-christmas` skipped, moved or floored |
| G2 | Same file, fixture | Effective windows 2026-2030 equal the table in 3.7. Overriding `super_bowl` moves `big-game`, the `new-year` end, the C3 `big_game` date and Topic 5 together. Move, extend and skip apply to one year only. Every refusal reason fires, the hard edges included. A loader failure yields computed dates |
| G3 | CI diff check (new step in the guards workflow) | A PR that touches `api/_campaign-registry.js` changes nothing in `assets/js/booking-source-of-truth.js` against `origin/main`. The one exception is PR 2's deletion of `seasons` |
| G3b | `scripts/test-campaign-registry.mjs` (replaces `test-catalog-seasons.mjs`) | 3-6 items; each a bookable main item with crew 1; no repeats; no campaign equals a bundle; titles of 32 characters or fewer; SF Symbol format; `through` wording, including "Jan 3" across the year and Feb 28/29; no price, colour or hex field |
| G4 | Photo guard | Every registry photo is an `images/real-*` JPG or PNG master with webp derivatives. Unique across campaigns. **Perceptual hash at 32 or under** against the homepage hero, the 3 rendered bundle cards, the guide cards, `SERVICE_PHOTOS` and the social photos of the same week. Drop lists are computed, not hand-written. `heroEligible` is measured. New derivatives get new filenames |
| G5 | No prices on the app season | The catalog `season` payload has no price field, and no season string contains `$` |
| G6 | Single reader | Outside test files, only `api/_campaigns.js` imports the registry. No MM-DD array exists outside the registry and `_bank-holidays.js`. `BLOG_CALENDAR` has no `months`. `WIN_BACK_IDEA_BY_MONTH` and the D3 windows are gone. `seasons` is gone from the catalog |
| G7 | Copy rules (extends `scripts/test-customer-language.mjs`) | Every registry string, `campaign_copy` row, promotional text, social season post, C3 note, Easer topic and blog title passes the checks below, **in English and Spanish** |
| G8 | Surface parity | For every day 2026-2035: `/api/season` slug = catalog `season.slug` = social season slot = panel "live now". Every C3 note date falls inside its campaign's effective window. Every note's eyebrow = campaign title, headline = registry headline, photo = campaign photo or its listed exception. Win-back never uses a pre-Christmas idea after Dec 24 |
| G9 | SEO | `/holiday-gift-assembly` is classified in `scripts/lib/page-governance.mjs`, is in the sitemap and `generate-llms`, has one self canonical, a title of 40-60 characters and a description of 110-165, and passes `seo:audit` and `smoke-check`. No `Event` JSON-LD anywhere; no `priceValidUntil` on a seasonal page; no seasonal filename with a year or city; no `noindex` or `unavailable_after` |
| G9b | Prices | The gift page prices and every `/api/season` item price equal the catalog |
| G10 | `tests/e2e/season-band.spec.mjs` (Playwright, runs after "Install browser", `guards.yml:94-97`) | The homepage at 390x844 and 1440x900, with each of the 11 payloads, the photo-less variant, a failure, a 3-second delay and JavaScript off: the band's height is identical in every case, CLS is under 0.1 overall and 0 from the band, and the LCP element is the hero image. With the hero flag on, the same holds and the static fallback is served on a forced error |
| G11 | Booking path safety | With the resolver forced to throw, `/api/booking/catalog` returns 200 with `season: null`. With the overrides read timing out, the response arrives in under 1 s with computed dates |
| G12 | Cache headers | For `/api/season` and `api/home.js`, `max-age` and `s-maxage` never exceed the seconds to the next Central midnight or to the cue's `validUntil`. SWR is 0 within 16 minutes of either |
| G13 | Brand | `brand-color-lint` passes on the band CSS. No new hex, and the logo and favicon untouched |
| G14 | Attribution parity | The two attribution files hold the same three lists and the same `promotion` pattern. A booking whose attribution carries `promotion: 'season_band:after-christmas'` keeps it through `cleanAcquisitionAttribution`. `season_<slug>`, `gbp_season_<slug>` and `/holiday-gift-assembly` survive; an unknown slug is dropped |
| G15 | Easer topics | One topic per ISO week, every topic once, 2026-2035, with the anchored weeks as in 4.5f |
| G16 | Cue truth | For fixed clocks (for example Dec 24, 2026 at 08:30 and 09:30 Central), `cueFor('holiday-gifts')` is present and then absent, matching `outdoorCartFits`. No cue when the anchor is outside the booking window |

**G7 copy checks:**
- the customer-forbidden and supply terms and the justifying phrases (`api/_customer-language.js`);
- no emojis;
- no founder name and no first-person singular;
- no hardware promise;
- banned campaign words: sale, % off, deal, doorbuster, limited time, hurry, last chance, while supplies last, book before it fills up;
- banned event marks: Super Bowl, Prime Day, Cyber Monday;
- **no completion promise** `before (the (big )?(game|day|holiday|holidays|season)|your guests|Thanksgiving|Christmas|the new year|the cooler months)`;
- length limits.

The Spanish list adds descuento, oferta, rebaja, promoción, "antes de Navidad", "antes del partido" and the same event marks. `es` copy is served only when these checks pass and `SEASON_ES_ENABLED` is true.

---

## 7. New iPhone build versus server only

Codemagic builds only when the owner says push.

| Change | Server only (no build) | Needs build 1.0.2 |
|---|---|---|
| Which campaign shows, on which dates, moving holidays, owner moves and skips | Yes | |
| Title, symbol, "Through", items, hiding the card | Yes | |
| Spanish title and `through` (behind `SEASON_ES_ENABLED`; the `Accept-Language` check on a device is unverified) | Yes | |
| Website band, hero (flagged), /book row, gift page, blog, emails, social, GBP, promotional text, chat assistant | Yes | |
| Card moved below `SuggestionCard`, above Services, with symbol de-duplication | | Yes |
| Photo (with `focus`), support line and cue on the card | | Yes (served first, ignored by 1.0.1) |
| Catalog reload on foreground after Central midnight | | Yes |
| `promotion = season:<slug>` on bookings from the card | | Yes |
| Universal links | AASA file only | Yes |
| Marketing push opt-in (Guideline 4.5.4) | | Backlog P2, not in 1.0.2 |
| Stale "each with its price" comment (`CustomerHome.swift:560`) and the test message (`test-customer-native-app.mjs:558`) | | Yes |

**Universal links are scoped.** Claiming `/book` would send every `/book` link on an iPhone with the app installed into an app that parses none of `?add=`, `?bundle=`, `?service=`, `?item=` or `?promo=`. That includes AI-connector carts, partner links and emails. So:
- **One AASA file** at `/.well-known/apple-app-site-association` serves both apps, with disjoint `components`:
  - **Customer app (Team S8YYTR562D):** `/app/*` only, for example `/app/season/<slug>`. A `vercel.json` redirect sends web visitors to the campaign's `/book` path.
  - **Easer app:** its job links, per backlog EASER-APP-REQUIRED-IPHONE item 1, so the file is written once for both.
- **Signing.** The Associated Domains capability needs the App ID change, a regenerated signing profile in Apple and a re-fetch into Codemagic under the same saved profile name.
- **One build.** 1.0.2 is built from `feat/ios-release-1-1` merged with this work, so the unshipped customer gift-card build (IOS-CUSTOMER-GIFT-CARD) rides in the same submission.

---

## 8. Improvements beyond seasons (prioritized), and what goes in this change

- **Priority:** P1 = customer confusion, stale content, lost measurement or a missing operational switch; P2 = growth or polish. There is no P0: nothing here can lose money, strand a booking or pay anyone wrongly.
- **"This change"** = the PR sequence in section 9.
- **Backlog** = to be added to `business-artifacts/backlog.md` in the PR that lands this doc. This audit is read-only.

| # | Improvement | P | Surface | Where |
|---|---|---|---|---|
| 1 | End the stale "Holiday gifts / Through Dec 31", and make the app right through February (PR 0) | P1 | App | This change, tonight |
| 2 | One campaign registry, resolver, public API | P1 | Server | This change |
| 3 | Measurement: the `promotion` attribute, `season` prefix, gift page in `PUBLIC_PATHS`, GA4 promotion events, bookings by campaign | P1 | Server, website, owner | This change (PR 2, with the API) |
| 4 | Homepage seasonal band, visible without JavaScript | P1 | Website | This change |
| 5 | Owner reminders in the daily summary and Live Ops, including "confirm the big game date" | P1 | Owner | This change (PR 2b) |
| 6 | C3, Easer topics, social, GBP and blog read the registry; doc fixes; copy timing rule | P1 | Email, social, blog | This change |
| 7 | Owner Seasonal tab | P1 | Owner | This change (PR 5) |
| 8 | `/holiday-gift-assembly` evergreen page | P1 | SEO | This change |
| 9 | Seasonal blog posts at permanent URLs | P1 | SEO | This change |
| 10 | App 1.0.2: card position, photo, cue, foreground reload, `promotion`, scoped universal links, merged with the 1.1 gift-card build | P1 | App | This change (built; ships on the owner's say) |
| 11 | Server-rendered seasonal hero through Routing Middleware, behind `SEASONAL_HERO_ENABLED` | P2 | Website | This change (PR 9; owner flips the flag after preview proof) |
| 12 | Spanish campaign copy behind `SEASON_ES_ENABLED`, with Spanish G7 checks | P2 | App | This change (PR 2); switched on after the device check |
| 13 | Owner holiday-closure switch in `_booking-slots.js` / `_booking-window.js` (the booking calendar drops closed days, the server refuses them, `cueFor` reads them) | P1 | Booking | Backlog. Booking-path change with its own audit; open question 3 |
| 14 | "Book again with {first name}": the Easer from the customer's own completed booking is offered first | P1 | App, `/track` | Backlog. Dispatch change; Article 10 audit first |
| 15 | Real-photo shot list (trampoline, treadmill, grill, crib, sofa or wardrobe, second fitness, hero-size landscapes) | P1 | Content | Backlog. Unblocks `winter-furniture`, the soft 400-680 px photos and more hero campaigns |
| 16 | `HOLIDAY_2026_CLOSURES` read from `_bank-holidays.js` (D7) | P1 | Easer notices | Backlog |
| 17 | Gift cards: turn on sales, index `/gift-cards`, offer them in the gift and after-Christmas campaigns | P1 | Website, app | Backlog. Open question 2 |
| 18 | Customer referral in the app and on `/track` (engagement C4) | P2 | App, website | Engagement build |
| 19 | Newest real reviews and finished-work photos on service screens | P2 | App, website | Backlog |
| 20 | Seasonal bundles priced item by item (Gift Night, Big Game Wall, New Year Home Gym); also the In-App Events trigger | P2 | App, website | Backlog |
| 21 | Promotional text through the App Store Connect API (unverified); custom product pages after universal links | P2 | App Store | Backlog |
| 22 | Marketing push behind an explicit in-app opt-in; never `timeSensitive`; shares `CUSTOMER_CAPS` | P2 | App | Backlog |
| 23 | Home Screen widget: next visit, or the campaign's one suggestion, no prices | P2 | App | Backlog |
| 24 | "Book it for someone else" (TCPA consent before any text to them) | P2 | App, website | Backlog |
| 25 | "Snap the box or paste the product link" to find the catalog item | P2 | App, website | Backlog |
| 26 | Replace the green hexes (`track.html:55-64,111,328`, `book.html:1774,1778,2114,3867,3921,4961,7067`, `index.html:261`) with brand tokens | P2 | Website | Backlog. Separate brand PR |
| 27 | Homepage title and hidden H1 for the four hubs, after a Search Console check | P2 | SEO | Backlog |
| 28 | Merge the five photo maps into one (D10) | P2 | Code | Backlog |
| 29 | Owner-created one-off moment | P2 | Owner | Backlog |
| 30 | APP-BOOKING-ATTRIBUTION: an `app` source for every app booking (the `promotion` field covers only campaign taps) | P2 | App, server | Backlog (existing item) |

---

## 9. PR sequence, blast radius, and what is not changed

Every PR comes from a fresh worktree off `origin/main`, carries one task, and lands by PR with the required "Constitution guards" check. Nothing merges or builds until the owner says push.

| PR | Contents | Must land by | Blast radius | Files |
|---|---|---|---|---|
| 0 | **Stop the stale holiday and cover the gap if PR 2 slips.** In today's fixed MM-DD `seasons[]`: `holiday-gifts` ends `12-24`; add `after-christmas` `12-25`-`12-31`; `new-year-home-gym` ends `01-30`; add `big-game` `01-31`-`02-13`; add `winter-furniture` `02-14`-`02-29`. Titles, symbols and items as in 3.2 and 3.3; `backyard-season` and later seasons are untouched. These are the 2027 values, and PR 2 computes the same dates through Feb 13 | Dec 25, 2026 (needs the owner's go tonight) | App Home season card only, server-side. Seasons only; no price, bundle or `subcategories` change (reviewed by diff) | Two files: `assets/js/booking-source-of-truth.js` (seasons only) and `scripts/test-catalog-seasons.mjs`. In the test, the Feb 28/29 assertions move from Feb 10 to Feb 16, and two are added: Dec 24 reads "Through Dec 24", and Dec 26 is `after-christmas` |
| 1 | **Seasonal blog posts**, written by hand in a worktree off `origin/main`: `new-year-home-gym-setup`, then `game-day-tv-and-sound-setup` (retitled), then `backyard-playset-assembly-guide`, `trampoline-assembly-and-safety-net` and `patio-furniture-assembly-guide` | PRs opened by Dec 31 / Jan 20 / Feb 10 (merge on push) | New static pages; sitemap; blog index | `blog/*.html`, `blog/index.html`, `sitemap.xml` |
| 2 | **Registry, resolver, public API, measurement:** `campaignAnchor`; D3 removal; `api/_campaign-registry.js`; `api/_campaigns.js`; `catalog.js` through the resolver (shape kept); `api/season.js`; `seasons` deleted from the catalog; `promotion` and the `season` prefix in both attribution files; `/holiday-gift-assembly` in `PUBLIC_PATHS`; chat assistant reads the live campaign; Spanish behind a flag; tests G1-G3b, G5-G8, G11, G12, G14, G16 | Jan 12, 2027 | The catalog endpoint is on the booking path (guarded by G11). Attribution changes only add accepted values | `api/_engagement-calendar.js`, `api/_campaign-registry.js` (new), `api/_campaigns.js` (new), `api/season.js` (new), `api/booking/catalog.js`, `assets/js/booking-source-of-truth.js` (delete `seasons` only), `api/_attribution.js`, `assets/js/attribution.js`, `api/chat.js`, `scripts/test-campaign-calendar.mjs` (new), `scripts/test-campaign-registry.mjs` (new), `scripts/test-no-line-voltage-items.mjs`, guard wiring |
| 2b | **Overrides, copy table, owner reminders:** migration 156; `api/_calendar-overrides.js` (one writer; preferably folded into the engagement PR); `ownerStepsDue` in the daily summary and Live Ops | With or right after the engagement PR and 147 | Owner surfaces only, plus a migration (Article 10, stated here) | `api/migrations/156_campaign_calendar.sql` (new), `api/_calendar-overrides.js` (new), `api/owner/engagement.js` (calls the writer), `api/cron/daily-summary.js`, `api/owner/live-ops.js`, tests |
| 3 | **Homepage band:** section (evergreen visible), inline scoped CSS, `site-season.js`, item prices, GA4 promotion events, webp derivatives with new filenames, G4, G10, G13 | Jan 20, 2027 | Homepage only, below the hero. No change to the hero, title, meta, `og:image` or `marketing.css` | `index.html`, `assets/js/site-season.js` (new), `images/real-outdoor-dome-climber-*.webp`, `images/real-outdoor-playset-slide-*.webp`, `images/real-tv-setup-console-*.webp`, `images/real-tv-dawg-days-screen-soft*.{jpg,webp}` (new), `tests/e2e/season-band.spec.mjs` (new), smoke-check expectations |
| 4 | **Channels:** C3 binding, rewritten strings, photos and `move_in_season` rewrite; win-back; Easer topic anchors, swap rule and copy fixes; doc fixes (D4, D5, `:70`); `BLOG_CALENDAR` campaigns; Facebook season slot; GBP season path; social photo drop; `test-engagement-calendar.mjs` fixture | With the engagement PR (customer programs) | Engagement build (off by flag); auto-social output changes one Facebook slot a week and GBP on campaign starts | `api/_engagement-content.js`, `api/_engagement-builders.js`, `docs/engagement/*.md`, `api/_blog-engine.js`, `api/_social-campaigns.js`, `api/_social-automation.js`, tests. **Not** `api/_social-publisher.js` |
| 5 | **Owner Seasonal tab** | With or after the Communications view UI | Owner dashboard only | `owner/index.html`, `api/owner/campaigns.js` (new) |
| 6 | **`/holiday-gift-assembly`**, generated from the catalog: page, governance, sitemap, `generate-llms`, and the `extraGuide` link on the 8 hub pages listed in 4.5d | Feb 2027 (refresh by Oct 26, 2027) | One new page; 8 regenerated service pages (their `lastmod` moves); no other city page changes | `holiday-gift-assembly.html` (new), generator script (new), `scripts/lib/page-governance.mjs`, `sitemap.xml`, `scripts/generate-llms.mjs`, `scripts/build-flagship-service-pages.mjs`, the 8 pages |
| 7 | **AASA file** (server), then **app 1.0.2** on `feat/ios-release-1-1` | AASA any time; the build on the owner's say | App binary; signing profile regenerated | `.well-known/apple-app-site-association`, `vercel.json` (content type, `/app/*` redirect), `mobile/ios/Customer/**`, `test-customer-native-app.mjs` |
| 8 | **/book seasonal row** behind `SEASON_BOOK_ROW_ENABLED` | After the `book-page.js` split merges | /book service-picker step only | `assets/js/book-page.js`, `api/season.js` |
| 9 | **Seasonal hero** behind `SEASONAL_HERO_ENABLED` (off) | Build in February; the owner flips it after preview proof | `/` only, through middleware; static fallback on any error | `middleware.js` (new), `api/home.js` (new), two marker comments in `index.html`, `package.json` (if `@vercel/functions` is added), G10/G12 cases |

**Not changed in any PR:**
- prices, fees, the platform fee, payouts, tax;
- `api/booking.js`, dispatch, Stripe;
- `api/_source-of-truth.js`, `_workflow-engine.js`, `_dispatch-internal.js`, `_send-governor.js`;
- `subcategories` and `bundles`;
- the logo, favicon, brand tokens and `marketing.css`;
- the homepage H1, eyebrow, title, meta and `og:image`. The hero photo changes only through flagged PR 9;
- the offer bar, SMS and push;
- `api/_social-publisher.js`;
- migration 147.

The only critical module touched is `api/migrations/**` (new migration 156), stated here per Article 10.

**Owner steps outside code (2026-2027):**
- **Tonight:**
  - Say push for PR 0.
  - Set GBP special hours for Dec 25 and Jan 1.
  - Save the 2028 big game date (Feb 13) when the panel exists. Until then, it stays the computed default, which is the same date.
- **Dec 25:**
  - Set the `after-christmas` promotional text.
  - Post the GBP Update (4.5j).
- **Promotional text dates:**
  - Jan 2 (`new-year`) and Jan 29 (`big-game`).
  - **Feb 12 (`backyard`):** it replaces the big-game text as the game ends. `winter-furniture` gets none, being one week.
  - May 13, Jul 4, Aug 30, Oct 30, Nov 23, Dec 1 and Dec 23.
  - The daily summary reminds you from PR 2b, before the panel exists.

---

## 10. Open questions only the owner can answer (each changes the build)

1. **Bike assembly.** Add a catalog item and price? It is the #2 gift-assembly search (US bike assembly, Christmas week 267) and has no item, so no campaign, Easer topic or ad can feature it. Default: not added.
2. **Gift cards.** Turn on sales, index `/gift-cards`, and add "Give a setup" to the gift and after-Christmas campaigns? Gift cards are prepaid customer money, so the VP Finance and General Counsel review comes first. Default: off.
3. **Holiday closures.** Close Thanksgiving, Christmas Day and New Year's Day to appointments, or keep booking open every day? This decides:
   - the closure switch default;
   - the GBP special hours;
   - what `cueFor` counts as open;
   - whether the gift page can ever name holiday hours.

   Default: open, which is today's behaviour.

---

## 11. Chairman's ruling

What the seats missed, and the call.

- **Stale beats silent only in the wrong direction.** The live app tells customers "Holiday gifts" run "Through Dec 31". PR 0 ships tonight, and it also carries January and February, so a slipped PR 2 cannot put a false end date on the app.
- **Measurement is not optional.** Revision 1 tagged links with values the server deletes. A campaign system that cannot prove one booking fails Head of Data's test. Attribution lands in the same PR as `/api/season`, with no internal UTMs, and the counts are labelled as floors.
- **Promise nothing the calendar cannot keep.** The daylight rule means gift items stop fitting before Christmas by mid-morning on Christmas Eve. `cueFor` checks the same rule `/book` enforces, and no string in any channel says "before" an event.
- **The event names are not ours.** "Super Bowl" belongs to the NFL and "Prime Day" is an Amazon registration. The guard enforces this in English and Spanish, and in Easer copy too.
- **The catalog is the booking path.** The resolver is pure, overrides are optional, and an error returns `season: null` with a 200 catalog (G11). Campaign copy leaves the pricing file.
- **No fake proof, no borrowed marks.** Real photos once each, checked by perceptual hash. The college-broadcast TV photo goes outbound only with its screen blurred. Photo-less variants fill gaps until real jobs fill them.
- **Build the hero now, switch it on later.** The deferral rested on a question Vercel's docs answer: middleware runs before the filesystem, and a rewrite does not. PR 9 builds it behind `SEASONAL_HERO_ENABLED`, and the owner flips it after the preview proves LCP.
- **The big game is a two-week moment.** The weekly evidence does not support three weeks. The owner confirms the date each year, because the season may grow to 18 games.

**Ruling: approved as revised.**
- Ship PR 0 tonight on the owner's go.
- Land PR 2 (registry, API, attribution) by Jan 12 and the band by Jan 20.
- Run migration 156 after 147, never folded into it.
- Open the new-year blog PR by Dec 31, knowing it serves this season's links and next year's search.
- Publish the gift page in February.
- Build 1.0.2 from the 1.1 branch on the owner's word.

---

## Sources

Search, structured data, analytics and web performance (Google, web.dev, W3C, Vercel):
- https://developers.google.com/search/blog/2020/10/best-practices-black-friday
- https://developers.google.com/search/blog/2021/07/deals-best-practices
- https://www.seroundtable.com/google-dedicated-pages-for-seasonal-sales-events-32056.html
- https://www.seroundtable.com/google-rankings-website-theme-32124.html
- https://www.seroundtable.com/google-tagging-internal-links-google-27144.html
- https://developers.google.com/search/docs/crawling-indexing/ask-google-to-recrawl
- https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag
- https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap
- https://developers.google.com/search/docs/fundamentals/creating-helpful-content
- https://developers.google.com/search/docs/essentials/spam-policies
- https://developers.google.com/search/docs/appearance/structured-data/sd-policies
- https://developers.google.com/search/docs/appearance/structured-data/event
- https://developers.google.com/search/updates
- https://developers.google.com/analytics/devguides/collection/ga4/reference/events
- https://web.dev/articles/optimize-cls
- https://web.dev/articles/optimize-lcp
- https://www.w3.org/WAI/WCAG22/Understanding/pause-stop-hide.html
- https://vercel.com/docs/headers/cache-control-headers
- https://vercel.com/docs/project-configuration/vercel-json
- https://vercel.com/docs/routing-middleware

Design and UX research, and brands observed on Dec 24:
- https://www.nngroup.com/articles/celebrating-holidays-and-special-occasions-on-websites/
- https://www.apple.com/shop/gifts
- https://www.ikea.com/us/en/

Apple:
- https://developer.apple.com/help/app-store-connect/reference/app-information/platform-version-information
- https://developer.apple.com/forums/thread/728615
- https://developer.apple.com/app-store/in-app-events/
- https://developer.apple.com/app-store/review/guidelines/
- https://developer.apple.com/distribute/app-review/
- https://developer.apple.com/app-store/custom-product-pages/

Google Business Profile and Ads:
- https://support.google.com/business/answer/6303076
- https://www.sterlingsky.ca/google-posts/
- https://www.sterlingsky.ca/do-google-posts-impact-ranking/
- https://support.google.com/adspolicy/answer/6118

Trademarks and event dates:
- https://trademarks.justia.com/866/83/prime-86683421.html
- https://www.nfl.com/news/super-bowl-lxi-event-info-overview
- https://www.nbcsports.com/nfl/profootballtalk/rumor-mill/news/super-bowl-lxii-will-be-played-on-february-13-2028
- https://aboutamazon.com/news/retail/amazon-prime-day-2026-date

Demand evidence:
- https://www.circana.com/post/how-big-is-too-big-the-push-for-xxl-tvs
- https://www.peopleforbikes.org/news/kids-bikes-sales-trends
- https://www.airtasker.com/?p=31777
- https://www.taskrabbit.com/blog/?p=15888
- https://www.taskrabbit.com/services/holidays
- https://www.taskrabbit.com/blog/college-move-in-with-taskrabbit/
- https://www.sec.gov/Archives/edgar/data/1639825/000163982521000256/pton-20210630.htm
- https://news.adobe.com/news/2025/12/adobe-cyber-monday-hits-record
- https://nrf.com/media-center/press-releases/thanksgiving-holiday-weekend-draws-a-record-203-million-shoppers
- https://www.census.gov/library/working-papers/2011/demo/marlay-01.html
- https://members.hpba.org/Resources/PressRoom/ID/2259/2023-State-of-the-Barbecue-Industry
- https://www.austintexas.gov/communications/news/power-savings-cyber-monday-bigger-power-partner-rewards
- Google Trends, pulled 2026-12-24 (raw JSON in `trends/`, tables in `trends-2022-2025.txt`, this folder).

---

## Critique log (revision 2)

Each correction was checked against the code in `C:/Users/tgbiz/aae-customer-engagement` or against its source before it was applied. **Accepted** = applied as proposed. **Accepted, modified** = applied with a change, reason given. **Rejected** = not applied, reason given. None were rejected outright.

**A. Verified-correct items**
- **Dates, Super Bowl dates, items, copy, citations.** Accepted: re-run with `revise-sim.mjs`. The LXII source was fetched and confirms Feb 13, 2028, announced Jul 24, 2026.
- **PeopleForBikes attribution.** Accepted: the doc now says crediting Circana is our inference.

**B. Design fixes**
- **B1, attribution.** Accepted, modified.
  - Verified `_attribution.js:5,27-31`, `attribution.js:48-54,70-74` and `booking.js:779`.
  - "A band click can never be credited by UTM" is slightly overstated (a direct visitor with no referrer would be), but internal UTMs are wrong anyway (Mueller, cited).
  - The field is named `promotion`, not `entry`, to avoid confusion with the existing `entryAudience`.
  - `season` was added to `CAMPAIGN_PREFIX` in both files.
- **B2, GBP blog-only (`_social-automation.js:65`).** Accepted.
- **B3, the publisher allowlist.** Accepted: the change was dropped, since `_social-publisher.js:177` says booking links are left alone.
- **B4, cue and outdoor windows.** Accepted.
  - Verified `_booking-slots.js:68,73-112` and `outdoorLatestFinish`.
  - `cueFor` now tests every displayed item and returns `validUntil`.
  - The cache is capped by it.
- **B5, hero precondition.** Accepted. Both Vercel pages were fetched. The hero is built behind the flag via middleware (PR 9).
- **B6, campaign copy storage.** Accepted. Verified `147:63-71,97-99` and `body_md NOT NULL`. A dedicated `campaign_copy` table was chosen over a program row.
- **B7, migrations and writers.** Accepted.
  - 148-155 are taken on origin/main (155 by PR #604); 156 is the next free number.
  - The single writer `api/_calendar-overrides.js` was added. The writer today is at `owner/engagement.js:467`; it was `:390` before the other session's edits.
  - The note-window refusal was added.
- **B8, guards.** Accepted.
  - G3 became a CI diff check plus a registry test.
  - G6 exempts tests.
  - G10 became a Playwright spec. On the SKIP claim: the ubuntu-24.04 runner likely ships Chrome (unverified here), so the silent SKIP is mainly a local risk. The e2e suite is still the right home: it runs after "Install browser" and cannot skip.
- **B9, no-JS blank gap and browser cache.** Accepted. The evergreen variant ships visible and is swapped in place, and `max-age` is capped at the seconds to midnight.
- **B10, universal links.** Accepted. Verified that `onOpenURL` only handles `CardSheet`. AASA is scoped to `/app/*` in one file for both apps, and 1.0.2 is merged with `feat/ios-release-1-1`.

**C. Evidence and fact errors**
- **"Sep and Oct slowest."** Accepted: false per the table, so it was reworded.
- **`big-game`.** Accepted: shortened to −14..−1. C3 moves to Feb 2, 2027, and the caps hold (min gap 21 days).
- **18-game risk.** Accepted: a yearly "confirm the big game date" alert was added.
- **Prime Day.** Accepted, modified.
  - The doorbell is in `fall-at-home`, so the doc was wrong.
  - But Prime Day 2026 ran June 23-26 (aboutamazon.com), which is inside `summer-outdoor`, so the Prime Day week does not always land in `back-to-school`.
  - The July monthly peaks still justify adding the thermostat and doorbell to `back-to-school`.
- **`new-tv-week`.** Accepted, modified. The doorbell was swapped for treadmill assembly, and `TV 76"–85"` was kept because Circana's point is XXL TVs. The Airtasker figure moved to `holiday-hosting`.
- **Four published calendar topics.** Accepted: verified in `blog/`.
- **D11.** Accepted: `_business-hours.js:1-15` is the support clock.

**D. Photos**
- **`back-to-school` duplicate.** Accepted: phash 13/256 reproduced, and the ldesk photo is also the app Office tile. It now uses bed-paneled, which is on neither surface.
- **`fall-at-home` drop unnecessary.** Accepted: Smart Entry is bundle 5, and the homepage renders `slice(0,3)`.
- **dawg-days marks.** Accepted, modified. The image was viewed: the on-screen set logo is ESPN's SportsCenter "SC", not an SEC logo. The ESPN bug and the Georgia "DAWG DAYS" marks are present. `big-game` now uses setup-console, and `new-tv-week` gets a screen-blurred derivative.
- **Crops.** Accepted: `focus` and `heroEligible` fields were added. The green-hue share was measured at 52-61%.
- **C3 `move_in_season`.** Accepted: the note was rewritten to its campaign, so covered-patio fits.
- **Social repeats.** Accepted: the drop rule now extends to social.
- **Doc line fixes.** Accepted, plus one found here: `seasonal-calendar.md:266` names `hero-real-tv-console` while the code uses dawg-days.

**E. Copy and consistency**
- **One timing rule.** Accepted: every listed string was rewritten, plus the `smart_home_fall` subject. The rule is in G7.
- **One name.** Accepted: the eyebrow and headline are bound, and G8 checks both.
- **`new-year` title.** Accepted: the organizer was swapped for an office chair.
- **Hosting CTA.** Accepted: it now points to `/book?service=furniture-assembly`.
- **Easer topics 5 and 46.** Accepted. Topics 18, 44, 45 and 50 were extended the same way.
- **"No prices on the band" misattributed.** Accepted: the owner's rule is app-only. Position: the band shows server-computed item prices.
- **Spanish.** Accepted: built behind `SEASON_ES_ENABLED` with an `es` `through` and Spanish checks. Verified "Hasta %@" at `Localizable.xcstrings:2474`.
- **Post-holiday fallback.** Accepted, modified. The fix is structural, not by refusal alone: hosting ends 12-24 and `winter-furniture` wraps from 12-25. This also covers the 3-item floor case the critic did not name. Early starts and late ends across Christmas are refused.

**F. Duplicate truth**
- **`campaignAnchor`.** Accepted: it reads `resolveEvent('thanksgiving')`.
- **Win-back fallback.** Accepted: the next campaign's note.
- **D5.** Accepted, modified.
  - Christmas − 14 for Topic 50 collides with Topic 46 in 2027 (both ISO week 49), so Topic 50 uses the first Monday on or after Christmas − 13.
  - The swap rule and G15 were added. The simulation passes 2026-2035.
- **Update list, chat assistant, `generate-llms`.** Accepted.
- **Server-only registry.** Accepted for PR 2. PR 0 stays in the catalog tonight for speed.

**G. Sequencing and owner steps**
- **Gift page month.** Accepted: February.
- **Service-page links.** Accepted, modified. Verified 54+54 generated pages, with 35 of each in the sitemap. Position: the link goes on the 8 hub pages only, via the per-city configs, so 100 pages keep their `lastmod`.
- **Evergreen FAQ.** Accepted.
- **"Website does nothing for Christmas 2026."** Accepted.
- **PR 0 false end dates.** Accepted, modified.
  - It uses the two-week big-game values (`01-31`-`02-13`, `new-year` to `01-30`), not `01-24`, because the Chairman shortened the moment.
  - It adds `winter-furniture` `02-14`-`02-29`, which the critic's version left uncovered.
  - The "1-file" wording is gone (it is 2 files).
- **PR 1.** Accepted: worktree off origin/main, a named writer, honest reach, retitle.
- **Owner reminders.** Accepted, modified. The Feb 12 backyard text replaces the big-game text so it does not linger past the game. Reminders come from PR 2b via the daily summary and Live Ops.
- **1.0.2 layout.** Accepted: verified `SuggestionCard` at `:53` and `gift.fill` at `:187`. Order and symbol de-duplication are specified.

**Chairman's ruling.** Accepted in full.
