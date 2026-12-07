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

## Guard
`scripts/test-booking-look.mjs` (in `npm run test:launch:recent`): the palette size, no pale gradients, contrast of every text pair, sentence-case labels, six real photos that exist, and the scroll fix.

## Not changed
- Copy, steps, fields and their order.
- The phone item list still puts the price under the item name (it did before).
- The owner and Easer screens.
