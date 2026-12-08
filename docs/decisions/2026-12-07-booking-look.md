# The booking page's look: one small palette, real photos, plain labels

Date: 2026-12-07. Owner, 2026-12-06: "i feel like its dull but bright at the same time." Then: "fix it please. must feel welcoming and easy to read and understand."

## What was measured first
Live `/book`, desktop and phone, every step:

- 97% of the first screen was white or near-white; 1.2% was colour.
- `book.html` used 82 colours: 44 near-white tints, 13 mid blues, 9 near-blacks, 22 pale gradients, 80 shadows, 43 font sizes.
- The brand sky blue (#00BFFF) appeared only in the logo and as hairlines. Buttons, prices, links and icons were a darker blue (#0077a8), chosen earlier so white text stays readable (white on sky blue is 2.1:1).
- Prices were light blue on step 1 (2.8:1, hard to read) and dark blue on step 2. Green bars ("Next available", "Almost done") added a third colour family.
- Labels were small tracked capitals. Most boxes sat inside other boxes at nearly the same tone.
- The six service cards showed icons. Photo slots already existed in the CSS but were hidden, and pointed at staged stock pictures.
- On a phone, a new step opened with its heading under the sticky step bar.

## Research
- One column, label above the field: fewer skipped and misread fields ([Baymard, form design](https://baymard.com/blog/form-design); [avoid multi-column forms](https://baymard.com/blog/avoid-multi-column-forms)).
- Sentence case is easier and more approachable for labels than capitals ([Stanford accessibility](https://uit.stanford.edu/accessibility/learn-about/typography/all-caps); [LogRocket](https://blog.logrocket.com/ux-design/casing-letters-enhances-visual-hierarchy)).
- Show the price early and the same way throughout ([SimplyBook](https://simplybook.me/en/blog/what-clients-want-from-online-booking); [Xola](https://www.xola.com/articles/12-checkout-ux-best-practices-to-turn-more-visitors-into-customers/)).

## Decision
One palette, declared once on `.book-page`:

| Token | Value | Used for |
|---|---|---|
| `--bk-page` | #f7f6f2 | the page: the warm paper tone the site header already uses |
| `--bk-wash` | #e8f7fe | the one tint: selected rows, the job-plan summary |
| `--bk-line` | #e3e1da | the one hairline |
| `--bk-field` | #8491a2 | a field's edge (3.2:1, visible without hunting) |
| `--bk-sky` / `--bk-sky-deep` | #00BFFF / #0099CC | the brand fill: main button, chosen day, active step |
| `--bk-on-sky` | #002b3a | text on the fill (7.0:1), the same pair the emails' "Book again" button uses |
| `--teal` | #0077a8 | text-safe blue for links (5.0:1), unchanged |

Rules of the look:

- One filled button per screen, sky with ink-navy text.
- Labels are sentence case. Prices are ink, everywhere.
- A surface is the paper, white, or the one tint. No pale gradients.
- Green is kept for a true success message only ("Online booking is available in this Texas ZIP").
- The service cards show real finished jobs (`images/real-*`), six different photos. The custom-quote row has none.
- A new step scrolls its heading clear of the sticky step bar.

## What changed
- `book.html`: CSS only, plus one line of the step-scroll script and the share-preview image. No booking, pricing or payment logic.
- 22 pale gradients and 35 near-white tints replaced in place; 68 hairlines unified; the off-brand greens removed; a theme layer at the end of the page's style block carries the rest.
- The six unused `images/booking-service-*.jpg` stock pictures are deleted; the page's share image is now `og-real-tv-console.jpg`.

## Result
- 32 colours (was 82), 4 near-white tints (was 44), no pale gradients (was 22).
- First screen: about 26% photo and colour (was 1.2%).
- Checked in a browser on desktop, tablet and phone: all four steps, the item list, a selected item, validation errors, the custom-quote row and the payment review.

## The item picker on a phone (2026-12-08)
Owner, with five phone screenshots of the item screen: the category pills wrapped into several rows, the section name repeated, and the search box moved from service to service.

Measured, both widths, all six services (with "Back to services" in view):

| | Before | After |
|---|---|---|
| Rows of pills | 1 to 5, by service and width | 1, always |
| Height of the pill row | 53px to 264px | 54px |
| Search box, from the top | 226px to 437px | 204px on every service |
| First bookable item | 391px to 602px | 316px on every service |
| Section name printed | 3 times | 2 (its pill, its list) |

**Cause.** Two rules styled the one pill row and disagreed. `.item-section-switcher` (2026-08-22) said one swipeable row. An older `#item-section-switcher` rule (2026-07-01) set `flex-wrap: wrap`, and an id selector always wins, so the August fix never reached a phone.

**Which pattern, and why** (owner: "which you think is the best way, do research"):
- Past two rows of chips, use one scrolling row; several rows are harder to scan ([Material chips](https://m2.material.io/components/chips)).
- A scrolling row's weakness is that options off-screen can be missed, and its cue must be visible; keep the scrolling area short so it does not catch vertical scrolls ([Baymard, horizontal tabs](https://baymard.com/research-articles/avoid-horizontal-tabs); [Baymard touch guideline](https://baymard.com/guidelines/1096-tall-horizontal-scroll-areas-on-mobile); [NN/g, horizontal scrolling](https://www.nngroup.com/articles/horizontal-scrolling/)).
- Sticky bars cost screen on a phone ([Smashing Magazine](https://www.smashingmagazine.com/2023/05/sticky-menus-ux-guidelines/)); this screen already has a sticky step bar and a sticky action bar.

Chosen: one row of pills that scrolls sideways, 44px tall, with the edge fading while more sections sit beyond it and the chosen pill kept in view (`syncSectionSwitcher`). Not sticky. A dropdown was rejected because it hides every option behind a tap; a full accordion because the other sections end up below a long open list.

The layout is one block ("Item picker on a phone" in `book.html`), and every service renders through `renderSectionSwitcher`, so there is nothing per service. A screen that scrolls itself into view now stops below the sticky step bar (`scroll-margin-top`).

Guards: `tests/e2e/mobile-item-picker.spec.mjs` (all six services at 390px and 360px) and section 7 of `scripts/test-booking-look.mjs`.

## Guard
`scripts/test-booking-look.mjs` (in `npm run test:launch:recent`): the palette size, no pale gradients, contrast of every text pair, sentence-case labels, six real photos that exist, and the scroll fix.

## Not changed
- Copy, steps, fields and their order.
- The phone item list still puts the price under the item name (it did before).
- The owner and Easer screens.
