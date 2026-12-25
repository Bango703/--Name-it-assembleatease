# Seasonal and holiday calendar (Easers and customers)

Owner of this file: the engagement program (docs/decisions/2026-12-22-engagement-email-program.md).
At build time the date rules become code in `api/_engagement-calendar.js` and the notes below are
seeded into `engagement_content_blocks`. After that, the owner edits text and overrides any date
in the dashboard. Nothing here has to be re-entered each year: every date is computed.

## 1. Date rules (computed for any year)

All dates are US Central time. "Next business day" skips Saturdays, Sundays and Federal Reserve
bank holidays.

| Key | Event | Rule | Bank closed? |
|---|---|---|---|
| `new_year` | New Year's Day | Jan 1 | Yes. If Sunday, closed Mon Jan 2. If Saturday, banks stay open the Friday before (no closure). |
| `mlk` | Martin Luther King Jr. Day | 3rd Monday of January | Yes |
| `presidents` | Washington's Birthday | 3rd Monday of February | Yes |
| `memorial` | Memorial Day | Last Monday of May | Yes |
| `juneteenth` | Juneteenth | Jun 19 | Yes. Sunday moves to Monday; Saturday is not observed by the Federal Reserve. |
| `independence` | Independence Day | Jul 4 | Same Sunday/Saturday rule |
| `labor` | Labor Day | 1st Monday of September | Yes |
| `columbus` | Columbus Day / Indigenous Peoples' Day | 2nd Monday of October | Yes |
| `veterans` | Veterans Day | Nov 11 | Same Sunday/Saturday rule |
| `thanksgiving` | Thanksgiving | 4th Thursday of November | Yes |
| `christmas` | Christmas Day | Dec 25 | Same Sunday/Saturday rule |
| `black_friday` | Black Friday | Thanksgiving + 1 day | No |
| `cyber_monday` | Cyber Monday | Thanksgiving + 4 days | No |
| `super_bowl` | Super Bowl Sunday | 2nd Sunday of February (default) | No. **Owner-overridable**: the NFL sets the date. |
| `nec_due` | 1099-NEC to recipients | Jan 31, moved to the next business day | No |
| `est_tax_q1..q4` | IRS estimated tax dates | Apr 15, Jun 15, Sep 15, Jan 15 (of the next year), each moved to the next business day | No. Owner-overridable for IRS disaster extensions. |

Seasonal windows are not rows here. The campaign registry (`api/_campaign-registry.js`, read only
through `api/_campaigns.js`) owns which campaign shows on which day; it takes its moving dates from
`campaignAnchor` (New Year's Day, the big game, Thanksgiving, Christmas). See
`docs/decisions/2026-12-25-seasonal-campaigns.md`. The rest of this document is corrected in seasonal PR 4.

The Federal Reserve rule (open on the Friday before a Saturday holiday) comes from the Federal
Reserve's holiday schedule (federalreserve.gov/aboutthefed/k8.htm). It differs from the federal
government's rule, and payouts follow the banks.

### Computed dates for 2027 (checked by `scripts/test-engagement-calendar.mjs`)

| Event | 2027 date | Banks |
|---|---|---|
| New Year's Day | Fri, Jan 1 | Closed |
| Estimated tax, Q4 2026 | Fri, Jan 15 | |
| Martin Luther King Jr. Day | Mon, Jan 18 | Closed |
| 1099-NEC to recipients (2026 payments) | Mon, Feb 1 (Jan 31 is a Sunday) | |
| Super Bowl LXI | Sun, Feb 14 (confirmed on nfl.com) | |
| Washington's Birthday | Mon, Feb 15 | Closed |
| Estimated tax, Q1 | Thu, Apr 15 | |
| Memorial Day | Mon, May 31 | Closed |
| Estimated tax, Q2 | Tue, Jun 15 | |
| Juneteenth | Sat, Jun 19 | Open Fri, Jun 18 |
| Independence Day | Sun, Jul 4, observed Mon, Jul 5 | Closed Jul 5 |
| Labor Day | Mon, Sep 6 | Closed |
| Estimated tax, Q3 | Wed, Sep 15 | |
| Columbus Day / Indigenous Peoples' Day | Mon, Oct 11 | Closed |
| Veterans Day | Thu, Nov 11 | Closed |
| Thanksgiving | Thu, Nov 25 | Closed |
| Black Friday / Cyber Monday | Fri, Nov 26 / Mon, Nov 29 | |
| Christmas Day | Sat, Dec 25 | Open Fri, Dec 24 |
| New Year's Day 2028 | Sat, Jan 1, 2028 | Open Fri, Dec 31 |

## 2. When each note is sent

| Note | Audience | Send rule | Category |
|---|---|---|---|
| Bank-holiday payout note | Easers with a payout expected, or a job completed, in the 5 business days before a bank closure | 3 business days before each closure | account (payout timing) |
| Christmas and New Year note | All active Easers | Tuesday of the week before Christmas, or 3 business days before Dec 25, whichever is earlier | Easer Update |
| Tax-season notes | Easers paid anything in the tax year | Confirm details: first business day of December and Jan 5. Form ready: the day the forms are filed. | account (tax) |
| Year in review | Easers with at least one completed job this year | Second Tuesday of December | Easer Update |
| Demand outlook | All Easers, inside the Monday weekly note ("Looking ahead") | The 2 weeks before each season starts | part of weekly note |
| Customer seasonal note | Past customers (rules in the program doc) | Dates in section 4 | Customer Update |

The Easer seasonal demand outlook is never a separate email. It rides in the Monday note, which
keeps Easer email to one regular message a week.

---

## 3. Easer notes

Tokens in `{braces}` are filled by the builder. Every note is signed "The AssembleAtEase Team" by
the layout. Every note follows the topic-library writing rules (contractor-safe, no methods, no
hours, no explaining why).

### 3.1 Bank-holiday payout note (template used for every closure except Christmas and New Year)

**Subject:** {holiday_name}: payout dates
**Preheader:** Banks are closed {closure_date_long}. Here is when your payout arrives.

Hi {first_name},

Banks are closed on {closure_date_long} for {holiday_name}. A payout due to arrive that day
arrives on {next_business_day_long}.

| Your payout | Expected arrival |
|---|---|
| {payout_amount}, sent {sent_date} | {expected_arrival_date} |

(Point to an arrival date on the Payouts page only once EASER-ARRIVAL-DATE ships: today the page never shows one.)

**Action:** View your payouts

Variants by holiday (one line added under the first paragraph):

- **Martin Luther King Jr. Day, Washington's Birthday, Columbus Day / Indigenous Peoples' Day,
  Veterans Day:** no extra line.
- **Memorial Day:** "Memorial Day weekend is the start of move-in season. If you would like more
  offers through the summer, your availability is in your profile."
- **Juneteenth, Independence Day:** "If you are taking time off around the holiday, mark those
  days unavailable in your profile and you will not receive offers for them."
- **Labor Day:** "September is when smart thermostats, doorbells and cameras start to book more
  often. Smart Home Setup can be added to your services in your profile."
- **Thanksgiving:** "Customers often book furniture, guest beds and TV mounting in the days before
  Thanksgiving, and TV and furniture deliveries from Black Friday arrive over the following
  weeks. If you are taking time off, mark those days unavailable."

### 3.2 Christmas and New Year (all active Easers)

This is the note in the `easer-holiday-schedule` mockup. The bank lines adapt to the year
(for example, 2027 has no Christmas closure and a Dec 31 opening for New Year's Day 2028).

**Subject:** Holiday payout dates for Christmas and New Year
(Review 2026-12-22: the subject is the payout dates only. The note has no unsubscribe link, so
the seasonal section stays short and informational and is not advertised in the subject.)
**Preheader:** Banks are closed {christmas_closure_short} and {new_year_closure_short}. Here is when payouts arrive.

Hi {first_name},

Banks are closed on {christmas_closure_long} and {new_year_closure_long}. A payout due to arrive
on a bank holiday or a weekend arrives on the next business day.

- {christmas_closure_short}: banks closed. Payouts due {christmas_window} arrive {christmas_next_business_day}.
- {new_year_closure_short}: banks closed. Payouts due {new_year_window} arrive {new_year_next_business_day}.

(Point to an arrival date on the Payouts page only once EASER-ARRIVAL-DATE ships: today the page never shows one.)

**The week after Christmas.** Furniture and fitness equipment assembly are often in higher demand
in the days after Christmas, as gifts and deliveries arrive. (TV mounting is left out: the only
TV-mounting source in the research is the Super Bowl in February.) Suspended Easers and Easers
closing their account get the payout dates only, with no offer lines; a suspended Easer is never
thanked for their work.

- If you would like offers on those days, turn on availability for them in your profile.
- If you are taking time off, mark those days unavailable and you will not receive offers for
  them.

Thank you for the care you brought to customers' homes this year. We wish you a restful holiday.

**Action:** Set your availability

### 3.3 Tax season: confirm your tax details (account)

**Subject:** Confirm your tax details for your {tax_year} Form 1099-NEC
**Preheader:** We file Forms 1099-NEC in January using the details in your payout account.

(Review 2026-12-22, as built in `api/_easer-notices.js`: the audience is every Easer paid through
Stripe in {tax_year} or paid {nec_threshold} or more by any payout. Only an Easer already paid the
threshold gets the form subject; below it the subject is "Your {tax_year} payments and tax
information" with no form claim, and the note never says a form will not come, because filing
below the threshold for tipped Easers is undecided (backlog TIP-1099 D3). An Easer who cannot open
Manage payout account (closed, closing, suspended, payouts off, or paid only outside Stripe) is
asked to email service@ instead (agreement 4.4). The note can be sent only through Jan 11, 2027.)

Hi {first_name},

If we paid you {nec_threshold} or more in {tax_year}, we send you a Form 1099-NEC by
{nec_due_long} (agreement 4.3).

The form uses the legal name, address and tax number in your payout account. If any of these has
changed, update it by {confirm_by_long} (agreement 4.4).

| {tax_year} so far | Amount |
|---|---|
| Paid to you | {paid_ytd} |
| Of which tips | {tips_ytd} |

We do not withhold taxes (agreement 4.2). For questions about what you owe, a tax professional or
irs.gov is the right place to ask.

**Action:** Check your tax details

### 3.4 Tax season: your Form 1099-NEC is ready (account)

**Subject:** Your {tax_year} Form 1099-NEC is ready
**Preheader:** Download it from your payout account.

Hi {first_name},

Your {tax_year} Form 1099-NEC is ready. It reports {nec_amount} paid to you by AssembleAtEase LLC
in {tax_year}.

You can download it from your payout account. A copy has also been filed with the IRS. If the
name, tax number or amount looks wrong, reply to this email by {correction_by_long}.

**Action:** Get your Form 1099-NEC

(Sent only to Easers above the threshold. Easers below it receive nothing about the form; their
weekly note in late January carries Topic 2.)

### 3.5 Year in review (Easer Update)

**Subject:** Your {year} with AssembleAtEase
**Preheader:** {jobs_year} jobs, {rating_year} average rating, {earned_year} earned.

Hi {first_name},

Thank you for the work you did in customers' homes in {year}. Here is your year.

| Your {year} | |
|---|---|
| Jobs completed | {jobs_year} |
| Average rating | {rating_year} ({reviews_year} reviews) |
| Final earnings | {earned_year} |
| Tips, yours in full | {tips_year} |

{best_review_block}

**Coming in {next_year}.** {owner_next_year_line}

**Tax dates.** If we paid you {nec_threshold} or more this year, your Form 1099-NEC arrives by
{nec_due_long}.

**Action:** Open your dashboard

(`{owner_next_year_line}` is one owner-edited sentence, for example a new service or city. When it
is blank the paragraph is left out.)

---

## 4. Customer notes

Rules for every customer note: business voice, signed by the layout; no emojis; one action; catalog
prices only, plus "plus sales tax"; pros bring tools, never hardware; no supply or doubt words; city
names only in the footer-free service line when the program targets a hub; one distinct real job
photo per note (never reused across notes); utm tags
`utm_source=newsletter&utm_medium=email&utm_campaign=newsletter_seasonal_<key>&utm_content=<yyyy-mm>`
(`utm_medium=email` is GA4's Email channel; `lifecycle` would land in Unassigned).

Send day: the dates below (Tuesday, 10:00 Central), subject to the program's frequency limits.

### 4.1 New Year: home gym and home office (first Tuesday of January; 2027: Jan 5)

This is the `customer-seasonal-new-year` mockup. Photo: `images/real-fitness-home-gym.jpg`.

**Subject:** A home gym and home office, ready for January
**Preheader:** Treadmills, bikes and standing desks assembled at a set price.

Hi {first_name},

If a treadmill, exercise bike or standing desk arrived over the holidays, we can assemble it and
set it up where you want it.

| Service | Price |
|---|---|
| Treadmill assembly | $219 |
| Exercise bike | $179 |
| Standing desk, electric | $199 |
| Monitor arm, added to a desk | $39 |

Prices are set before you book, plus sales tax. Your pro brings the tools; have the item and all
its parts on site.

**Action:** Book a setup

### 4.2 Big-game TV mounting (third Tuesday before the Super Bowl; 2027: Jan 26)

Photo: `images/hero-real-tv-console.jpg`.

**Subject:** Your TV on the wall before the big game
**Preheader:** TV mounting at a set price, with your pro's tools.

Hi {first_name},

The Super Bowl is on {super_bowl_long}. If a new TV is still on its stand, we can mount it before
the game.

| Service | Price |
|---|---|
| TV 41" to 55", standard wall | $119 |
| TV 56" to 65", standard wall | $149 |
| TV 66" to 75", standard wall | $189 |
| Soundbar, added below or above the TV | $55 |

Prices are set before you book, plus sales tax. Your pro brings the tools. Have your TV's wall
mount on site, and your pro confirms the placement with you before drilling.

**Action:** Book TV mounting

### 4.3 Spring outdoor (first Tuesday of March; 2027: Mar 2)

Photo: `images/real-outdoor-dome-climber.jpg`.

**Subject:** Backyard projects for spring
**Preheader:** Playsets, trampolines and outdoor storage, assembled at a set price.

Hi {first_name},

Spring is a good time to get the backyard ready. Here are three projects at set prices.

| Service | Price |
|---|---|
| Swing set or playset, sized by the hours printed on the manual | From $219 |
| Trampoline, up to 10 ft | $319 |
| Deck box or outdoor storage bench | $109 |

Gazebos and larger structures are quoted individually. Prices are set before you book, plus sales
tax. Your pro brings the tools; have the item and all its parts on site.

**Action:** See outdoor services

### 4.4 Move-in season (first Tuesday of May; 2027: May 4)

Photo: `images/real-furniture-bed-paneled.png` (served as an optimized JPG at build time).

**Subject:** Moving this summer? Set up a whole room in one visit
**Preheader:** Room-Ready bundles: a bedroom, living room or office set up together.

Hi {first_name},

If you are moving this summer, or helping someone who is, a Room-Ready bundle sets up a whole room
in one visit.

| Bundle | Includes |
|---|---|
| Bedroom Ready | Queen bed frame, dresser, nightstand and wall anchoring |
| Living Room Ready | TV mounting, media console and in-wall cord concealment |
| Home Office Ready | Desk, office chair, monitor arm and cable management |
| Move-In Setup | Queen bed frame, sofa, TV mounting and more |

Each bundle is priced item by item at our standard prices, shown before you book.

**Action:** See Room-Ready bundles

(The "Includes" column is read from `bundles[]` in `assets/js/booking-source-of-truth.js` at send
time; the rows above are the current bundles.)

### 4.5 Back-to-school and college (second Tuesday of July; 2027: Jul 13)

Photo: `images/real-office-home-ldesk.jpg`.

**Subject:** Desks, beds and shelves for the new school year
**Preheader:** Dorm, apartment and study furniture assembled at a set price.

Hi {first_name},

Getting a student ready for the new school year? We assemble desks, beds and shelves for the
bedroom, the dorm or the first apartment.

| Service | Price |
|---|---|
| Bed frame, twin or full | $99 |
| Home office chair | $89 |
| Home standing desk, electric | $199 |

Prices are set before you book, plus sales tax. Your pro brings the tools; have the item and all
its parts on site.

**Action:** Book an assembly

### 4.6 Smart home (Tuesday after Labor Day; 2027: Sep 7)

Photo: a smart-home job photo from `images/real-*` not used by another note (owner to choose in
the dashboard if none exists; the note does not send without a photo).

**Subject:** A smart thermostat and doorbell before the cooler months
**Preheader:** Installed and connected to your phone at a set price.

Hi {first_name},

Fall is a good time to set up a smart thermostat, a video doorbell or cameras. We install them and
connect them to your phone.

| Service | Price |
|---|---|
| Smart thermostat (Nest, Ecobee, Honeywell) | $99 |
| Smart doorbell, wireless | $89 |
| Smart doorbell, replacing a wired doorbell | $119 |

Prices are set before you book, plus sales tax. Have the device on site.

**Action:** Book a smart home setup

### 4.7 Holiday hosting (first Tuesday of November; 2027: Nov 2)

Photo: `images/real-furniture-dresser-wood.jpg`.

**Subject:** Ready for guests this holiday season
**Preheader:** Guest beds, dining furniture and TV mounting before Thanksgiving.

Hi {first_name},

Hosting this year? We can have a guest bed, a dresser and a mounted TV ready before your guests
arrive.

| Service | Price |
|---|---|
| Bed frame, queen | $119 |
| Dresser, up to 6 drawers | $109 |
| TV 56" to 65", standard wall | $149 |

Thanksgiving is {thanksgiving_long}. You can book any open time through the holidays at
checkout. Prices are set before you book, plus sales tax.

**Action:** Book before the holidays

### 4.8 Gift assembly (first Tuesday of December; 2027: Dec 7)

Photo: `images/real-outdoor-catio.jpg`.

**Subject:** Gifts assembled before the big day
**Preheader:** Cribs, playsets, trampolines and more, assembled and ready.

Hi {first_name},

If there is a crib, a playset or a trampoline under wraps this year, we can assemble it before the
holiday, at a set price.

| Service | Price |
|---|---|
| Crib or toddler bed | $99 |
| Swing set or playset, sized by the hours printed on the manual | From $219 |
| Trampoline, up to 10 ft | $319 |

Add a note at checkout if the work needs to stay out of sight of children. Prices are set before
you book, plus sales tax.

**Action:** Book gift assembly

### 4.9 Customers with a booking affected by a holiday (transactional, not marketing)

Customers whose existing appointment falls on a date the owner marks as closed get the existing
booking-change email, not a seasonal note. No new template is needed.

---

## 5. Price rule

Every price above is the catalog price in `assets/js/booking-source-of-truth.js` on 2026-12-22.
At send time the builder reads the catalog by item name and **refuses to send** a note whose item
is missing or whose price changed since the text was approved; the owner sees the refusal on the
Communications panel with the item name. The copy above never becomes the price source.
