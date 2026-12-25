# Engagement email program for Easers and customers

**Date:** 2026-12-22
**Status:** Designed. Templates, content library and mockups are in this branch
(`feat/engagement-emails`). No sending code has changed. Every program ships OFF.
**Owner complaint this answers:** "I see no weekly engagement or professional emails being sent
to Easers. Everything is just quiet."

Companion files:

- `docs/engagement/easer-topic-library.md`: the 52 weekly Easer topics (+1 spare), fully written.
- `docs/engagement/seasonal-calendar.md`: the date rules for any year, and every holiday and
  seasonal note for Easers and customers, fully written.
- `docs/mockups/engagement-emails/`: the layout prototype (`email-layout-prototype.mjs`) and the
  11 mockups as code: `node docs/mockups/engagement-emails/build-mockups.mjs` writes them, with a
  gallery (`index.html`), into that folder, and `render-mockups.mjs` screenshots them. The written
  HTML is never committed or deployed (`.gitignore`, `.vercelignore`): a page in the repo is a page
  on the public site. The built emails are previewed in the owner dashboard (Easers > Easer
  Notices > Preview).

---

## 1. Decision in one paragraph

Build one self-running engagement system with two audiences. Easers get **one regular email a
week** (Monday: their week's money, next jobs, a review, what is coming, and a rotating topic),
plus a small set of event emails (welcome, milestones, bank-holiday payout dates, tax season,
year in review, re-activation). Customers get **service emails that protect the job they paid
for** (care check-in, AssembleCash expiry) and **at most one marketing email every 14 days**
(seasonal ideas at catalog prices, referral, win-back). Every email uses one new branded layout
(DM Serif Display and DM Sans, warm paper, ink text, sky-blue fill buttons, the AAE monogram).
Dates are computed for any year, topics rotate by week number, content is read from the
platform's own money and booking data, and the owner runs all of it from a Communications panel:
preview with real data, test-send to himself, pause per program, edit text without code, and see
delivery, clicks and unsubscribes. Nothing depends on an engineer or an AI assistant once it is
switched on.

## 2. What reaches people today (checked in the repo at 3d32f3f4)

- About 60 Easer email types exist, and every one is triggered by a transaction or a problem
  (offers, assignments, payouts, holds, nudges, coaching). Nothing is sent to an Easer on a
  schedule. `api/cron/weekly-summary.js` goes only to the owner. `api/cron/easer-announcements.js`
  sends only required-action campaigns.
- Customers get the booking emails, the review request (day 2, up to two asks), one 3-week
  follow-up (`api/cron/followup.js`), the $10 review thank-you and the AssembleCash earned email.
  AssembleCash expires silently (`api/cron/expire-assemblecash.js` sends nothing).
- 123 files under `api/` send email; 39 build their own HTML page. No email uses the brand fonts,
  the primary button is white on `#00BFFF` (2.1:1 contrast, fails WCAG), footers differ from
  email to email, and "AssembleAtEase LLC" appears in no footer.
- Reusable rails that stay as they are: `sendEmail` and `renderEmail` in `api/_email.js`,
  `governedSend` in `api/_send-governor.js`, `prepareNotification` / `settleNotification` in
  `api/_notification-policy.js`, the unsubscribe token in `api/_broadcast.js`, one-click
  unsubscribe in `api/unsubscribe.js`, the Resend delivery webhook, `loadDemoEaserIds`.

## 3. Board and panel positions

- **CEO.** Yes. Supply that hears nothing drifts away, and past customers who hear nothing do not
  rebook or refer. This is distribution through the people we already have, the cheapest growth
  there is.
- **COO.** Only if it runs itself. Every program has a computed schedule, a refusal rule when data
  is missing, and a pause switch. The owner's job is reading the panel, not remembering dates.
- **CTO / VP Engineering.** One layout module, one calendar module, one eligibility function, one
  cron. No program has its own sender, its own fee math or its own unsubscribe. Money figures are
  read from the existing earnings and AssembleCash loaders, never recomputed.
- **CPO.** Every email carries one action that moves a metric: availability turned on, payout
  account current, a booking, a referral. Emails with no action are not built.
- **VP Design / seat 13 (Brand).** One design system for every email the platform sends, built
  from the /book tokens. Sky blue is a fill with ink text, never thin text on white. The AAE
  monogram is the only logo, unchanged. No green anywhere, including "success" states.
- **Seat 15 (Content Voice).** Fact and action, never why. Easer register: operational. Customer
  register: plain. No processor mechanics or status codes in customer copy. Every string passes
  `api/_customer-language.js` and the contractor wording rule below.
- **VP Marketplace Ops / VP Supply.** The weekly note is the single most useful thing we can send
  an Easer: what they earned, when it lands, what is next. Precedent: Uber's Monday statement,
  Thumbtack's weekly summary. Pay predictability is the best-documented retention lever for gig
  workers (Wharton Mack Institute; Berkeley Haas).
- **VP Customer Success / VP Service Quality.** The care check-in on day 5 sits inside the 7-day
  Workmanship Guarantee window, so a loose bolt becomes a fixed bolt instead of a bad review.
- **VP Marketing.** Seasonal notes follow real demand (January fitness, the weeks before the
  Super Bowl, spring outdoor, May moves, back-to-school, fall smart home, holiday hosting, gift
  assembly) with real catalog prices and real job photos. No discounts in routine mail; premium
  positioning holds.
- **VP Finance / seat 12 (Payments).** Easers see final, estimated, tips, sent-to-bank and hold
  lines separately, from `toEaserEarningDto` / `summarizeEaserEarnings`. Never the customer's
  total. The referral reward is new money and stays off until the owner sets the amount.
- **General Counsel.** Two exposures, both handled in design: (1) CAN-SPAM, so every commercial
  email has the postal address, a working unsubscribe and the one-click header; (2) worker
  classification, so Easer copy informs and never controls (section 6). Marketing stays email-only:
  Texas SB 140 (effective 2025-09-01) brings marketing texts under the state's telephone
  solicitation registration. Lawyer item outside email: the Texas marketplace-platform condition
  about not accepting service requests by telephone (section 16).
- **Head of Trust & Safety.** Owner addresses, test bookings, demo Easers, closed Easers and
  suppressed addresses are excluded before any send. Unsubscribe links are signed per address and
  category.
- **Head of Data.** Measure clicks and bookings within 14 days, not opens (Apple Mail inflates
  opens). Win-back timings and seasonal lifts are labelled "estimated" until our own data
  replaces them.
- **Seat 9 (DevOps).** One new cron, not six. Engagement sends spend at most 60% of the remaining
  daily email budget so booking emails are never starved. Every run is logged with counts.
- **Seat 8 (Security).** The owner endpoints use `verifyOwner`. Preview and test-send are
  read-only against real data and send only to the owner address. The preference page accepts
  only a signed token.
- **Seat 7 (QA).** Each template renders in Playwright at 640px and 390px, light and dark, and the
  guards in section 15 fail CI on wording, footer, contrast, size and money-layout regressions.

## 4. Email categories and consent

| Category | What it holds | Unsubscribe | Counts toward the marketing cap |
|---|---|---|---|
| `transactional` | Job, payment, payout, receipt, care check-in (warranty information) | No (full footer, no unsubscribe) | No |
| `account` | Easer weekly statement, payout timing notes, tax notes, AssembleCash balance reminders | Preference link only; the weekly statement and balance reminders can be turned off there | No |
| `easer_updates` | Holiday note, standards note, milestones, re-activation, year in review, owner announcements of type info | One-click unsubscribe + preferences | Yes (Easer cap) |
| `customer_updates` | Seasonal notes, referral, win-back | One-click unsubscribe + preferences | Yes (customer cap) |

- CAN-SPAM is opt-out based: we may email past customers and Easers without prior consent, as
  long as every commercial email has an honest From and subject, the postal address and a working
  opt-out honored within 10 business days (FTC compliance guide). We honor within minutes.
- Gmail and Yahoo bulk-sender rules: SPF and DKIM, DMARC, one-click unsubscribe (RFC 8058 headers)
  on commercial mail, spam rate under 0.3% (target under 0.1%), unsubscribes honored within 2
  days. `sendEmail` already adds the RFC 8058 headers for marketing types.
- An Easer who unsubscribes from Easer Updates keeps every job offer, payout notice and tax form.
  The footer says so in one sentence.
- A spam complaint suppresses every commercial category for that address (today the webhook
  records complaints but does not suppress; the build fixes this).
- Do not use the "ADV:" subject label. It applies only to unsolicited mail to people with no
  business relationship, and federal law largely preempts it.

## 5. The programs

Every email below goes through `sendEmail` with `meta = { notificationType, recipientType,
recipientUserId, notificationKey, routine: true, preheader }`, plus `listUnsubscribe` for
commercial categories. Bulk runs go through `governedSend`. The dedup key is
`engagement_sends (program_key, period_key, email)`, unique, so a re-run of the same period sends
nothing twice. Quiet hours (8 AM to 8 PM recipient time) come from `prepareNotification`.

### 5.1 Easer program

| # | Email (mockup) | Trigger and cadence | Data it reads | Consent / category | Governor and dedup | Owner controls |
|---|---|---|---|---|---|---|
| E1 | **Weekly note** (`easer-weekly-statement`) | Mondays 9:00 AM Central, covering the previous Monday to Sunday. Version A (statement) when the Easer had a completed job, money in flight or an upcoming job. Version B (short Easer Update: topic + outlook) when they had none. Skipped entirely for Easers not yet approved, closed or demo. | `loadLedgerFirstFinanceRows` then `toEaserEarningDto` / `summarizeEaserEarnings` (final, estimated, payout status, holds with the 3.10 reason); `loadEaserTips`; upcoming jobs from bookings; new reviews; `loadOpenWork` for the outlook; topic by ISO week | A: `account` (can be turned off). B: `easer_updates` | `period_key = YYYY-Www`. B counts toward the Easer cap; A does not | Mode, edit topic for a week, skip a week, preview any Easer, test-send |
| E2 | **Payments explainer** (`easer-how-you-are-paid`) | Approval + 1 day, once | `getPlatformFeePct`, agreement 3.7 / 3.13 / 3.14 terms, `INSTANT_PAYOUT_RULES`, instant payout enabled flag (the instant section is left out while instant payout is off) | `account` | key `welcome_pay:<easer_id>` | Mode, edit text |
| E3 | **In customers' homes** (`easer-in-customers-homes`) | Approval + 3 days if no job yet completed; also Topic 12 each year | Agreement Section 7 text (quoted with section numbers) | `easer_updates` | key `welcome_standards:<easer_id>` | Mode, edit optional-tips block (agreement quotes are locked to the agreement) |
| E4 | **Milestones** (`easer-milestone-10-jobs`) | The morning after the 1st, 10th, 25th, 50th and 100th completed, paid, non-test job; one-year anniversary of approval | Completed job count, average rating and review count, final earnings and tips to date, latest 5-star review | `easer_updates` | key `milestone:<n>:<easer_id>` | Mode, edit text per milestone |
| E5 | **Bank-holiday payout note** (seasonal-calendar 3.1) | 3 business days before each Federal Reserve closure, only to Easers with a payout expected or a job completed in the 5 business days before it | Calendar; payouts in flight with expected arrival | `account` | key `bank_holiday:<event>:<year>:<easer_id>` | Mode, override any date, skip a holiday |
| E6 | **Christmas and New Year note** (`easer-holiday-schedule`) | All active Easers, the Tuesday before Christmas (or 3 business days before Dec 25 if earlier) | Calendar | `easer_updates` | key `holiday_note:<year>` | Mode, edit text |
| E7 | **Tax: confirm your details** (seasonal-calendar 3.3) | First business day of December and Jan 5, to Easers paid anything in the tax year | `loadContractorTaxYear`, `NEC_THRESHOLD_CENTS` | `account` | key `tax_confirm:<year>:<n>` | Mode, dates |
| E8 | **Tax: your 1099-NEC is ready** (seasonal-calendar 3.4) | The day the owner marks the year's forms filed on the panel; only Easers at or above the threshold | `loadContractorTaxYear` | `account` | key `tax_ready:<year>` | A "Forms filed" button that starts the send |
| E9 | **Year in review** (seasonal-calendar 3.5) | Second Tuesday of December, Easers with one or more completed jobs that year | Year totals from the same loaders | `easer_updates` | key `year_review:<year>` | Mode, the one "Coming next year" sentence |
| E10 | **Re-activation** (`easer-reactivation`) | Approved Easers with no accepted job in 30 days. At most once per 30 days; stops after two sends with no response (no click, no availability change, no accepted job) | `loadOpenWork` counts by service within their travel distance; availability state | `easer_updates` | key `reactivate:<easer_id>:<yyyy-mm>`; a counter on `engagement_sends` | Mode, edit text |
| E11 | **Owner announcement to all Easers** | When the owner sends one from the panel (policy, fee change with 30 days' notice, new service, new city) | Owner text | `easer_updates` (type `info` in `easer_announcements`, new rule "all active Easers, informational, once") | existing announcement delivery table | Compose, preview, test-send, send |

**Easer cap:** at most two `easer_updates` emails in any 7 days per Easer. Transactional and
`account` emails do not count. If a send would break the cap, the lower-priority email waits
(order: E11, E6, E4, E3, E10, E9, then the weekly note B, which is simply skipped that week).

**Monthly "what's new":** there is no separate monthly newsletter. The first weekly note of each
month carries an optional owner-edited "What's new" block (new services, bundles, hubs, policy
reminders). This keeps Easers on one regular email a week.

### 5.2 Customer program

| # | Email (mockup) | Trigger and cadence | Data it reads | Consent / category | Governor and dedup | Owner controls |
|---|---|---|---|---|---|---|
| C1 | **Care check-in** (`customer-care-check-in`) | Day 5 after a completed, charged, non-test booking. Skipped if a case is open (`bookingsWithOpenCase`) or the customer already reported an issue | Booking items, Easer first name and last initial, completion date, guarantee deadline (completion + 7 days, from the Terms) | `transactional` (warranty information about a completed purchase; no promotion inside) | key `care:<booking_id>`; `canSendPostjobMessage` gate | Mode, edit care tips per service |
| C2 | **AssembleCash expiring** (`customer-assemblecash-expiring`) | 30 days and 7 days before a credit lot expires, balance at least $1.00, no open booking that will use it | `getAvailableBalanceCents`, ledger expiry dates, `ASSEMBLECASH` rules | `account` (balance information; can be turned off) | key `ac_expiring:<lot_id>:<30|7>` | Mode |
| C3 | **Seasonal note** (`customer-seasonal-new-year`; all eight in seasonal-calendar section 4) | Dates in the calendar: Jan (two), Mar, May, Jul, Sep, Nov, Dec; 10:00 AM Central | Catalog prices by item name, one unused real job photo, Super Bowl / Thanksgiving dates from the calendar | `customer_updates` | key `seasonal:<key>:<year>` | Mode, edit text, swap photo, skip a month |
| C4 | **Referral** (`customer-referral`) | Day 21 to 30 after a completed job rated 4 or 5, or unrated with no case. Replaces the current 3-week follow-up in `api/cron/followup.js` (one email, not two) | Referral code, reward amount from the new referral policy constant | `customer_updates` | key `referral:<booking_id>` | Mode; **reward amount (owner decision, flag stays off until set)** |
| C5 | **Win-back 1** (`customer-win-back`) | 90 days after the last completed job, nothing booked since, no open booking | Seasonal idea for the current month, AssembleCash balance and expiry | `customer_updates` | key `winback90:<email>:<last_booking_id>` | Mode, timing (labelled estimated) |
| C6 | **Win-back 2** | 180 days, same rules. Carries an offer only if the owner sets a budget; otherwise the next seasonal idea. Seasonal mail stops after this if there is no click or booking | Same | `customer_updates` | key `winback180:<email>:<last_booking_id>` | Mode, optional offer and budget |
| C7 | **Receipt care line** | Added to the existing receipt, not a new email: one care tip for the service and the "report within 7 days" line in the Terms' words | Booking items | `transactional` | existing receipt key | Edit care tips (shared with C1) |

**Customer cap:** at most one `customer_updates` email per 14 days and two per calendar month;
none while a booking is open; none in the 7 days after a job other than the existing review
request; seasonal mail stops after 12 months with no click and no booking. The existing review
request and $10 thank-you are unchanged.

**Who is excluded before any customer send:** test bookings (`is_test_booking`), owner and staff
addresses (owner email env, service@ and the owner-test list in memory: owner name, owner emails,
owner phone), suppressed addresses, addresses with an open case, and anyone whose only booking was
cancelled before service.

**Rulings made in review (2026-12-24, recorded here so the code and this table agree):**

- **Job holds come first.** No C2 to C6 email reaches a customer whose job has a return visit,
  a paused payout, a card dispute or a damage review open (`jobHoldReason` in
  `api/_postjob-notifications.js`, the same rule the review request uses). C1 has the same gate.
- **C2 follows the open-booking and 7-day rules too.** Only C1 is exempt. An AssembleCash
  reminder about credit the customer is about to spend at a booking already made is noise;
  the next due lot is sent once the job is done. Owner may overrule (backlog ENG-C2-OPEN).
- **The 7-day quiet runs from the last service,** refunded jobs included, not only from the
  last charged job (`lastServiceAt`).
- **C1 is transactional and ignores the marketing opt-out list.** A customer who stopped all
  marketing mail still gets the care check-in for a job they paid for; the contact block list and
  open cases still hold it.
- **Turning off "Project ideas and news" (`customer_updates`) stops every marketing email to that
  address,** from any sender (follow-ups, broadcasts, rebook invites, review requests, seasonal
  notes, win-backs). `sendEmail()` reads it through `marketingCategoryOptOut()` after the full
  opt-out list. Easers: `easer_updates`. A spam complaint is never overwritten by a later
  opt-out or link click.
- **A failed send is not resent; a skipped send is.** Rows in `sent` or `queued` count as sent.
  A `failed` row shows as "failed earlier" with its reason and waits for the owner. A `skipped`
  row (cancelled by the notification guard) is planned again under a new key (`retryPeriod`).
- **Links:** `utm_source=newsletter` (C3, C5, C6) or `account` (C2), `utm_medium=email` (GA4's
  Email channel; `lifecycle` lands in Unassigned), `utm_campaign=newsletter_seasonal_<key>`,
  `newsletter_win_back_<90|180>` or `assemblecash_expiring`,
  `utm_content=<yyyy-mm>` of the send.
- **Win-back credit** names the whole AssembleCash balance and the first lot that expires, read
  again before the send; under $1.00 it is not mentioned. The win-back idea skips a seasonal idea
  the address already had in the last 45 days and any idea whose event date has passed.

## 6. Contractor wording rule (Easer copy)

Background: the IRS weighs behavioral control and says "periodic or ongoing training about
procedures and methods is even stronger evidence" of employment; the Department of Labor's final
rule announced 2026-11-19 restores a control-and-opportunity test where "specific directions
about how, when, or where work is performed could still indicate control"; Texas 40 TAC
815.134(b)(2) requires, in contract and in fact, that the platform not set hours, not require
methods and not hold mandatory meetings or training. Handy's 2023 $6M California settlement cited
uniform and scripted customer-interaction rules.

The rule, enforced by `scripts/test-engagement-copy.mjs`:

1. Easer copy never says "you must", "required", "mandatory", "expected to", "make sure you",
   "always" or "never" about methods, hours or availability. It says "customers tell us", "Easers
   who get repeat requests often", "if you would like more offers, you can".
2. The only requirements an email may state are agreement terms, quoted with their section number
   (3.10 completion photo, 7.1 conduct, 7.2 on-platform communication and payment, 7.4 review
   integrity, 7.5 damage, Section 11 non-solicitation).
3. No hours, quotas or consequences for declining or for being inactive. Re-activation never
   mentions deactivation.
4. Any resource is optional and labelled optional. Nothing tracks whether an Easer read it, and
   nothing about offers depends on it.
5. No assembly or mounting methods. Pointing to the manufacturer's instructions is fine.
6. No exclusivity, no competitor names.
7. Money is itemized: final, estimated, tips (yours in full), sent to bank, on hold. Never the
   customer's total.
8. The channel is called "Easer Update", never training or newsletter.

## 7. Self-running design

### 7.1 Calendar engine (`api/_engagement-calendar.js`)

Pure functions, no network:

- `federalReserveClosures(year)`: the 11 holidays with the Federal Reserve rule (Sunday moves to
  Monday; Saturday is not observed, banks open the Friday before).
- `nextBusinessDay(date)`, `addBusinessDays(date, n)`.
- `seasonalEvents(year)`: Thanksgiving, Black Friday, Cyber Monday, Super Bowl (second Sunday of
  February by default), move-in, back-to-school, post-holiday, `nec_due`, estimated tax dates.
- `resolveEvent(key, year)`: computed date, then `engagement_calendar_overrides` (owner date or
  skip) on top.

The 2027 table in `docs/engagement/seasonal-calendar.md` is the fixture for its test. Super Bowl
LXI is Sunday, February 14, 2027 (nfl.com; the supply research note's Feb 7 was wrong, and the
computed rule gives Feb 14).

### 7.2 Topic rotation

Topic = ISO week number of the send date (1 to 52; week 53 uses the spare). Stateless, so it never
repeats within a year and survives restarts. The owner can replace or skip a week; a replacement
applies to that year only. A topic whose token cannot be filled (for example, the referral reward
is missing) falls back to Topic 53, and the run log shows why.

### 7.3 Data-driven weekly note

The builder reads, in order: earnings DTOs for the week, payouts with expected arrival (holiday-
adjusted by the calendar), holds with their 3.10 reason, tips, upcoming jobs (estimated earnings),
reviews received in the week, and open work within the Easer's travel distance for the outlook.
Any block with no data is left out; the note never shows "$0.00 earned" or an empty table. If the
earnings loader fails, that Easer's note is skipped and logged as `skipped: earnings_unavailable`,
never sent with a guess.

### 7.4 Editable text without code

`engagement_content_blocks` holds subject, preheader, headline, body (a restricted Markdown:
paragraphs, bullets, bold, links), action label and target for every block. The owner edits in a
form with a live preview. The save endpoint runs the same checks as CI (contractor words,
justifying phrases, customer-forbidden terms, emojis, founder name, first person singular,
hardware promises, supply words, unknown tokens, preheader length) and refuses with the exact
sentence and rule when one fails. Every save is a new version; "Revert" restores the previous one.
Agreement quotes in E3 are read from the agreement, not editable.

### 7.5 Refusal rules (the system says no rather than sending something wrong)

- A catalog item in a seasonal note is missing or its price changed: that note does not send;
  the panel shows the item.
- A required photo is missing or already used by another live note: does not send.
- A token cannot be filled: block falls back or the send is skipped, logged with the token name.
- The daily email budget would drop below 40% of the ceiling: the run stops and resumes on the
  next day's run (dedup keys make the resume safe).
- Mode is `off` or `ENGAGEMENT_EMAILS_ENABLED` is not `true`: nothing is evaluated.

### 7.6 One cron

`api/cron/engagement.js`, daily at 15:00 UTC (9 AM CST, 10 AM CDT), `CRON_SECRET`-verified. It
decides which programs are due today from the calendar and their rules, builds each audience,
applies eligibility and caps, and sends through `governedSend`. Vercel has 35 crons scheduled
today; this adds one (check the plan's limit before merge).

### 7.7 Failure and retry

A failed send stays in `notification_log` and is retried by the existing
`api/cron/notification-retries.js` (a new branch in `_notification-retry-eligibility.js` re-checks
preferences, caps and Easer status before retrying). A failed run is logged in `engagement_runs`
with the error and shown red on the panel. No engagement failure can touch a booking, a payment or
a payout.

## 8. Owner Communications panel (`owner/index.html`, new "Communications" view)

API: `api/owner/engagement.js` (GET overview, POST actions), `verifyOwner` on every call.

1. **Programs.** One row per program: audience, category, mode (Off / Shadow / Live), next send
   date, last run (eligible, sent, skipped by reason), and a pause switch. Shadow mode computes
   every recipient and shows them, sending nothing.
2. **Calendar.** The next 90 days as a timeline (bank holidays, tax dates, seasonal notes, weekly
   notes), and a full-year view. Any computed date can be moved or skipped for one year.
3. **Preview.** Pick a program and a real Easer or customer; the panel shows exactly the HTML the
   person would receive (rendered by the same builder), with the subject and preheader. If that
   person would be skipped, it says why.
4. **Test-send.** Sends the preview to the owner address with "[TEST]" in the subject. Never
   counts in stats, never writes a dedup key.
5. **Edit text.** The block editor in 7.4, with version history.
6. **History and stats.** Per run and per program: sent, delivered, bounced, complained, clicked,
   unsubscribed, and for customer programs bookings within 14 days. Every number opens the rows it
   counts (the count-is-the-list rule). Unsubscribe counts by category, and the current suppression
   list size.
7. **Compose an Easer Update** (E11): text, preview, test-send, send to all active Easers.

The existing `owner/email.html` customer broadcast moves into this view, and its past-customers
audience gains the test-booking and owner-address exclusions it lacks today.

## 9. Feature flags (all default OFF)

- `ENGAGEMENT_EMAILS_ENABLED=true` (env): master switch. Off means the cron returns immediately.
- `engagement_programs.mode` per program: `off` (default), `shadow`, `live`.
- `CUSTOMER_REFERRAL_ENABLED=true` (env): required in addition for C4, after the owner sets the
  reward.
- `EMAIL_DAILY_CEILING` stays the governor's single budget; engagement uses at most 60% of what
  remains.

Recommended switch-on order: layout first (all existing emails), then E2/E3/E4 (new Easers,
small volume), E1 in shadow for one week then live, E5 to E9 by calendar, C1 and C2, then C3 and
C5/C6, then C4 once the reward is set.

## 10. Email design system

One frame for every email the platform sends. The prototype is
`docs/mockups/engagement-emails/email-layout-prototype.mjs`.

**Where it goes in the code (decided from the codebase map):** `ensureEmailShell()` in
`api/_email.js` is already the single house frame for every sender that does not build its own HTML page (84 of 123 sending files). The build
adds `api/_email-layout.js` (tokens and component fragments: eyebrow, h1, h2, lead, p, stat row,
money table, callout, button, steps, bullets, schedule rows, quote, photo, footer) and changes
`ensureEmailShell` to wrap every body in the new frame and footer. `buildStatusEmail` becomes a
thin call into the layout. The 39 hand-built pages move onto the layout in follow-up PRs, one
group at a time, each with a snapshot test. There is no second frame.

**Tokens** (from the /book page, so site and email match):

| Role | Light | Dark |
|---|---|---|
| Background (warm paper) | `#F7F6F2` | `#0B1620` |
| Card | `#FFFFFF` | `#111C27` |
| Lines | `#E3E1DA` | `#22303D` |
| Headings, totals (ink) | `#0D1117` (18.9:1) | `#E8EDF2` |
| Body text | `#334155` (10.4:1) | `#C9D3DD` |
| Labels, footer | `#526277` (6.2:1 on white) | `#9FB0C2` |
| Sky blue (fill only: button, 4px top bar, callout edge, bullets) | `#00BFFF` | same |
| Text on sky blue | `#002B3A` (7.0:1) | same |
| Dark sky (decoration, dashed link box) | `#0099CC` | same |
| Tint (stat row, callouts, date blocks) | `#E8F7FE` | `#0F2A38` |
| Links | `#006E94` underlined (5.7:1), needs seat 13 sign-off; fallback ink underlined | `#7FDBFF` |
| Action needed | `#FFF4E0` / `#7A4B00` | |
| Failure | `#FDECEC` / `#9B1C1C` | |

No green, including "success": success uses the tint.

**Type:** headings `'DM Serif Display', Georgia, 'Times New Roman', serif`, regular weight only;
body `'DM Sans', 'Helvetica Neue', Helvetica, Arial, sans-serif`. Loaded with the site's Google
Fonts stylesheet (which declares the `@font-face` rules) inside a block Outlook skips; Outlook
gets a rule forcing Arial and Georgia. Apple Mail and iOS Mail show the DM fonts; Gmail and
Outlook show the fallbacks, which were chosen to keep the same look (caniemail: about a quarter
of clients load web fonts). Scale: H1 30/36 (26/32 on phones), H2 22/28, lead 17/27, body 16/26,
small 14/22, labels 12/16 semibold capitals with 0.08em tracking, stat figures 30/34 serif (24/28
stacked on phones), footer 12/18. Nothing below 12px.

**Frame:** `<html lang="en" dir="ltr">` with the Office namespaces; charset, viewport,
`x-apple-disable-message-reformatting`, `format-detection` off, `color-scheme` and
`supported-color-schemes` "light dark", `<title>` = subject, Outlook 96 PPI. Hidden preheader
first in the body (90 characters or fewer) followed by filler. Paper background table; a 600px
ghost table for Outlook; a card up to 600px with a 4px sky top bar and 8px corners; 40px padding
(24px on phones).

**Header:** the AAE monogram (`images/favicon-96.png`, the existing PNG of the logo, unaltered)
at 44px on a 48px white rounded tile, so dark mode shows a deliberate tile instead of a stray
square; then "AssembleAtEase" as live serif text at 21px, so the name shows with images blocked.
The logo appears once.

**Components:** eyebrow label, headline, greeting, stat row (stacks below 620px), money table (a
real data table: label left, amount right, `white-space:nowrap`, tabular figures, 2px ink rule
above the total, two decimals, $ and commas, credits as "-$5.00"), callout (one per email; info,
action-needed, failure), bulletproof button (VML roundrect for Outlook, 14px by 28px padding,
48px tall, full width on phones, one per email), numbered steps, square bullets, schedule rows
(date block, details, right-aligned figure), review quote, real job photo (fluid, alt text, never
text inside images), dashed personal-link box.

**Sign-off:** "Best regards, The AssembleAtEase Team", once, from the existing sign-off slot.

**Footer** (on paper, centred, 12/18): "AssembleAtEase" in serif; "AssembleAtEase LLC" and the
postal address from `businessPostalAddress()`; phone, service@ and the website; one line saying
who the email is for ("You are receiving this as an AssembleAtEase Easer." / "... customer."), never
with "because", which the copy guard rejects; "Email preferences" for
`account`, plus "Unsubscribe" (Easers: "Unsubscribe from Easer Updates") for commercial
categories. "Texas Professional Network" and "Handyman" are retired.

**Accessibility and size:** every layout table `role="presentation"`; alt text on every image;
contrast at least 4.5:1 for all text; each email under 80KB (Gmail clips near 102KB; the mockups
are 12 to 23KB); a plain-text part from the existing converter.

**Rendering check:** the 11 mockups were rendered in Chromium at 640px and 390px, light and dark,
and reviewed image by image. Not yet checked in real Gmail, Outlook for Windows or Outlook mobile;
`scripts/preview-emails-send.mjs` sends `[PREVIEW]` copies to the owner's inboxes for that check
before switch-on.

## 11. Measurement

| Program | Primary measure | Guardrails |
|---|---|---|
| Easer weekly note | Easers with at least one accepted offer in the following 14 days; availability changes within 7 days | Unsubscribe rate under 0.5%, complaint rate under 0.1% |
| Holiday and payout notes | "Where is my payout" messages around holidays (should fall) | Delivery rate |
| Milestones, standards | Rating and completion rate of Easers who received E3 vs before (estimated, small numbers) | |
| Re-activation | Share of recipients who accept an offer within 30 days | Stops after two non-responses |
| Care check-in | Issues reported inside the guarantee window vs after it; review score | Unsubscribe not applicable |
| AssembleCash expiring | AssembleCash used before expiry vs expired, in dollars | |
| Seasonal, referral, win-back | Clicks, and bookings within 14 days by the recipient (email match + utm), revenue from those bookings | Unsubscribe rate, complaint rate |

Opens are not used. The webhook gains `email.clicked` handling (a `clicked_at` column on
`notification_log`). Every figure on the panel that is based on assumptions (win-back timing,
seasonal lift) is labelled "Estimated".

## 12. Build plan

### 12.1 Files

New:

- `api/_email-layout.js`: tokens and components (promoted from the prototype).
- `api/_engagement-calendar.js`: date rules (7.1).
- `api/_engagement.js`: program registry, audiences, eligibility and caps (one pure
  `decideEngagementSend(person, program, history, now)` used by the cron, preview and tests),
  block loading, token filling, copy checks shared with the save endpoint.
- `api/_engagement-builders.js`: one builder per program, each returning `{ subject, preheader,
  html, category }` from the loaders listed in section 5.
- `api/cron/engagement.js`: the single daily cron.
- `api/owner/engagement.js`: panel API (overview, preview, test-send, mode, block save and revert,
  calendar override, compose Easer Update, mark 1099s filed).
- `api/email-preferences.js` and `email-preferences.html`: signed preference centre (categories
  per audience; "unsubscribe from all marketing").
- `api/migrations/147_engagement_email_program.sql`: tables below.

Changed:

- `api/_email.js`: `ensureEmailShell` uses the layout; new types join `MARKETING_NOTIFICATION_TYPES`
  where commercial; `listUnsubscribe` takes a category.
- `api/unsubscribe.js`: category-aware (writes `email_preferences`); the no-category link keeps
  today's behaviour.
- `api/webhooks/resend.js`: complaint suppresses all commercial categories; `email.clicked` stored.
- `api/_notification-policy.js`: new Easer types join the Easer status-snapshot pattern.
- `api/_notification-retry-eligibility.js`: a branch for engagement types.
- `api/assembler/notifications.js`: `NOTIFICATION_COPY` entries for in-app copies of E4, E6, E11.
- `api/_announcements.js`: the "all active Easers, informational, once" rule.
- `api/cron/followup.js`: replaced by C4 when C4 is live (behind the flag; today's email stays
  until then).
- `api/cron/expire-assemblecash.js`: unchanged; C2 runs before expiry.
- `owner/index.html`: Communications view; `owner/email.html` folded in.
- `docs/platform/12-NOTIFICATION-TYPE-INVENTORY.txt`: every new type.
- `vercel.json`: the one cron.
- `scripts/test-customer-language.mjs` and `scripts/test-external-copy-boundary.mjs`: add the new
  modules to their file lists.
- `docs/knowledge-index.md`: entries for the new modules.

### 12.2 Migration 147 (the next free number; `aae-quote-agent-pr2` is based on 145, so re-check
the number at merge)

```sql
-- 147_engagement_email_program.sql
create table if not exists public.email_preferences (
  email        text not null,
  category     text not null check (category in ('easer_weekly','easer_updates','customer_updates','customer_reminders')),
  opted_out_at timestamptz,
  source       text not null default 'preference_center'
               check (source in ('preference_center','one_click','owner','complaint')),
  updated_at   timestamptz not null default now(),
  primary key (email, category)
);

create table if not exists public.engagement_programs (
  key        text primary key,
  audience   text not null check (audience in ('easer','customer')),
  category   text not null check (category in ('transactional','account','easer_updates','customer_updates')),
  mode       text not null default 'off' check (mode in ('off','shadow','live')),
  settings   jsonb not null default '{}'::jsonb,
  updated_by text,
  updated_at timestamptz not null default now()
);

insert into public.engagement_programs (key, audience, category) values
  ('easer_weekly','easer','account'),
  ('easer_welcome_pay','easer','account'),
  ('easer_welcome_standards','easer','easer_updates'),
  ('easer_milestone','easer','easer_updates'),
  ('easer_bank_holiday','easer','account'),
  ('easer_holiday_note','easer','easer_updates'),
  ('easer_tax_confirm','easer','account'),
  ('easer_tax_ready','easer','account'),
  ('easer_year_review','easer','easer_updates'),
  ('easer_reactivation','easer','easer_updates'),
  ('customer_care_check_in','customer','transactional'),
  ('customer_assemblecash_expiring','customer','account'),
  ('customer_seasonal','customer','customer_updates'),
  ('customer_referral','customer','customer_updates'),
  ('customer_win_back','customer','customer_updates')
on conflict (key) do nothing;

create table if not exists public.engagement_content_blocks (
  id            uuid primary key default gen_random_uuid(),
  program_key   text not null references public.engagement_programs(key),
  block_key     text not null,
  year          int,
  version       int not null default 1,
  subject       text,
  preheader     text check (preheader is null or char_length(preheader) <= 90),
  headline      text,
  body_md       text not null,
  action_label  text,
  action_target text,
  status        text not null default 'active' check (status in ('active','skipped','retired')),
  saved_by      text,
  created_at    timestamptz not null default now(),
  unique (program_key, block_key, year, version)
);

create table if not exists public.engagement_calendar_overrides (
  event_key  text not null,
  year       int not null,
  event_date date,
  skip       boolean not null default false,
  note       text,
  updated_by text,
  updated_at timestamptz not null default now(),
  primary key (event_key, year)
);

create table if not exists public.engagement_runs (
  id          uuid primary key default gen_random_uuid(),
  program_key text not null references public.engagement_programs(key),
  period_key  text not null,
  mode        text not null check (mode in ('shadow','live')),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  eligible    int not null default 0,
  sent        int not null default 0,
  skipped     jsonb not null default '{}'::jsonb,
  error       text,
  unique (program_key, period_key, mode)
);

create table if not exists public.engagement_sends (
  id                  uuid primary key default gen_random_uuid(),
  program_key         text not null references public.engagement_programs(key),
  period_key          text not null,
  recipient_type      text not null check (recipient_type in ('easer','customer')),
  recipient_id        uuid,
  email               text not null,
  block_key           text,
  category            text not null,
  status              text not null check (status in ('sent','skipped','failed')),
  skip_reason         text,
  notification_log_id uuid,
  sent_at             timestamptz not null default now(),
  clicked_at          timestamptz,
  converted_booking_id uuid,
  unique (program_key, period_key, email)
);
create index if not exists engagement_sends_email_sent_idx on public.engagement_sends (email, sent_at desc);

alter table public.notification_log add column if not exists clicked_at timestamptz;

alter table public.email_preferences           enable row level security;
alter table public.engagement_programs         enable row level security;
alter table public.engagement_content_blocks   enable row level security;
alter table public.engagement_calendar_overrides enable row level security;
alter table public.engagement_runs             enable row level security;
alter table public.engagement_sends            enable row level security;
-- No policies: service role only, matching migrations 046 and 057.

notify pgrst, 'reload schema';
```

Seed data for `engagement_content_blocks` is generated from the two Markdown files by
`scripts/seed-engagement-content.mjs` (idempotent, version 1, year null), run once by the owner
after the migration.

### 12.3 Type registration (every new type, or CI fails or copy goes unchecked)

Inventory entry in `docs/platform/12-NOTIFICATION-TYPE-INVENTORY.txt`; `MARKETING_NOTIFICATION_TYPES`
for commercial ones; `meta.routine: true`; the Easer status-snapshot pattern; a retry-eligibility
branch; an inbox entry where an in-app copy exists; the copy-guard file lists.

Types: `easer_weekly_note`, `easer_update_note`, `easer_welcome_pay`, `easer_welcome_standards`,
`easer_milestone`, `easer_bank_holiday_notice`, `easer_holiday_note`, `easer_tax_confirm`,
`easer_tax_form_ready`, `easer_year_review`, `easer_reactivation`, `easer_update_announcement`,
`customer_care_check_in`, `customer_assemblecash_expiring`, `customer_seasonal`,
`customer_referral`, `customer_win_back`.

### 12.4 Tests and guards (wired into `npm run test:launch`)

- `scripts/test-engagement-calendar.mjs`: Federal Reserve closures for 2026, 2027 and 2028 match
  the published schedule (including Saturday holidays not observed and Jul 4, 2027 moving to Jul
  5); Super Bowl 2027 = Feb 14; `nec_due` 2027 = Feb 1; next-business-day across MLK 2028
  (Jan 15, 2028 is a Saturday, Jan 17 is MLK Day, so the Q4 date is Jan 18, 2028).
- `scripts/test-engagement-copy.mjs`: 53 topics present with unique subjects, each with one
  action; every block in both Markdown files and every seeded block passes: no emojis, no founder
  name, no first person singular, contractor words (Easer copy), `JUSTIFYING_PHRASES`,
  `CUSTOMER_FORBIDDEN_TERMS` (customer copy), supply words, hardware promises ("we provide",
  "we bring", "includes the mount"), known tokens only, preheader 90 characters or fewer.
- `scripts/test-engagement-emails.mjs`: renders every builder with fixtures through the layout:
  `lang` set; footer has "AssembleAtEase LLC" and the postal address; commercial categories carry
  the unsubscribe link and RFC 8058 headers; transactional ones do not; Easer emails never contain
  "Total charged", "customer paid" or the booking total; money cells right-aligned and nowrap; no
  font-size under 12px; button fill `#00BFFF` with `#002B3A` text; every `<img>` has alt; size under
  80KB; every price in a customer note equals the catalog price.
- `scripts/test-engagement-eligibility.mjs`: the decision function: caps (2 per 7 days Easer;
  1 per 14 days and 2 per month customer), open booking, 7-day post-job quiet, open case, demo
  Easers, test bookings, owner addresses, suppressed and per-category opt-outs, closed Easers,
  mode off and shadow, dedup on re-run, re-activation stop after two.
- `scripts/test-engagement-owner-panel.mjs`: every count equals its list; test-send writes no
  dedup row and no stats; pause stops a run mid-way; a failed copy check returns the sentence.
- Extend `scripts/test-email-compliance.mjs` for category-aware unsubscribe, and
  `scripts/test-email-shell.mjs` for the new frame on every `ensureEmailShell` path.
- `brand-color-lint --strict` and `check-emdash-density` already cover the new files.

### 12.5 PR sequence (no unrelated changes bundled)

1. Layout: `api/_email-layout.js` + `ensureEmailShell` + footer, with a before/after render of
   every existing type. Largest visual blast radius, no behaviour change.
2. Migration 147, preferences page, category-aware unsubscribe, webhook complaint suppression and
   click capture.
3. Calendar, engine, cron, Easer programs E1 to E10, owner panel (programs, calendar, preview,
   test-send, history).
4. Customer programs C1, C2, C3, C5, C6; broadcast folded into the panel; block editor.
5. Customer referral (C4) and its reward mechanics: money change, audit before code, behind
   `CUSTOMER_REFERRAL_ENABLED`.

## 13. Time-sensitive this week (today is Tue, Dec 22, 2026)

- **Christmas and New Year payout dates.** Banks close Fri, Dec 25 and Fri, Jan 1. The note in
  `easer-holiday-schedule` is written for this year. The system above will not exist by Dec 24, so
  this one note should go out as a one-off through the existing send path today or tomorrow.
- **Tax details.** The platform files the 2026 1099-NECs (Stripe Express platforms file, not
  Stripe), the filing is due in Stripe before Jan 22, 2027, and recipient copies are due Mon,
  Feb 1, 2027. The "Confirm your tax details" note (seasonal-calendar 3.3) should go to every
  Easer paid in 2026 in the first week of January.

## 14. What was not changed

No sending code, cron, migration, template or guard was modified. No email was sent. The
mockups use sample people (first name and last initial) and catalog prices.

## 15. Open questions only the owner can answer

1. **Footer postal address.** The code default is "AssembleAtEase LLC, 9169 W State St #3847,
   Garden City, ID 83714" (`api/_broadcast.js`, matching the Terms and Privacy pages). Confirm it
   is the mailbox to print on every email, or set `BUSINESS_POSTAL_ADDRESS`.
2. **Customer referral reward.** The mockup shows $20 off for the friend and $20 in AssembleCash
   for the referrer as a placeholder. Set the amounts (or no reward), and the referral stays off
   until then.
3. **Win-back 2 offer.** Send the 180-day note with an offer, and if so, what budget; or no offer.
4. **Holiday hours.** Do you want any day marked closed (no appointments) around Thanksgiving,
   Christmas or New Year? Today booking stays open every day.
5. **Tips on the 1099-NEC.** Stripe supports reporting qualified tips from tax year 2026. Decide
   with a tax adviser before the January notes go out.
6. **Link colour.** Approve `#006E94` (a darker shade of our sky blue that passes contrast) for
   links, or use ink underlined.

## 16. Backlog items created

Added to `business-artifacts/backlog.md`: the program build (P1), the Christmas/New Year Easer note
and January tax note as one-offs (P0, this week), the Texas marketplace-platform phone-booking
legal review (P1), the email layout upgrade for all existing emails (P1), and the complaint-to-
suppression webhook gap (P1).

## 17. Chairman's ruling

What the seats missed, and the call:

- **Volume is the risk, not silence.** The fix for "quiet" is not more email; it is one useful
  email a week to Easers and one well-timed note at a time to customers. The caps in section 5 are
  part of the product and are not owner-optional; the owner can tighten them, not loosen them.
- **Never let the email be the money truth.** Every amount in every email is read from the same
  loaders the dashboards use. If the loader fails, the email does not go.
- **Classification exposure outweighs engagement gains.** Any Easer copy that fails the
  contractor rule is not sent, however good it sounds. Agreement quotes are the only commands.
- **Build it complete, switch it on in order.** Everything in section 12 is built, flag-gated and
  OFF; the owner turns programs on from the panel in the order in section 9, starting with the
  holiday note this week.

Ruling: approved as designed. Ship the layout first, then the Easer weekly note, and send this
week's holiday payout note as a one-off now.

## Sources

- FTC CAN-SPAM compliance guide: https://www.ftc.gov/business-guidance/resources/can-spam-act-compliance-guide-business
- Gmail sender guidelines and FAQ: https://support.google.com/a/answer/81126, https://support.google.com/mail/answer/14229414
- Yahoo sender best practices: https://senders.yahooinc.com/best-practices
- Federal Reserve holiday schedule: https://www.federalreserve.gov/aboutthefed/k8.htm
- FRB Services 2026 ACH holiday schedule: https://frbservices.org/news/fed360/issues/121625/ach-2026-holiday-schedule
- Stripe payouts timing: https://stripe.com/us/resources/more/payouts-explained
- Stripe 1099s for platforms: https://support.stripe.com/questions/1099-forms-for-platforms-and-marketplaces, https://docs.stripe.com/connect/platform-express-dashboard-taxes-communication
- Super Bowl LXI date: https://www.nfl.com/news/super-bowl-lxi-event-info-overview
- IRS contractor vs employee: https://www.irs.gov/taxtopics/tc762
- DOL final independent contractor rule (Nov 2026): https://www.dechert.com/knowledge/onpoint/2026/11/dol-finalizes-independent-contractor-rule--greater-flexibility-a.html
- Texas 40 TAC 815.134: https://law.cornell.edu/regulations/texas/40-Tex-Admin-Code-SS-815-134
- Handy settlement: https://sfdistrictattorney.org/district-attorney-brooke-jenkins-announces-a-6-million-settlement-and-permanent-injunction-in-worker-protection-lawsuit/
- Texas SB 140 (texts): https://www.morganlewis.com/pubs/2025/09/texas-telephone-solicitation-law-now-covers-text-messages
- Gig pay predictability: https://mackinstitute.wharton.upenn.edu/2020/living-from-paycheck-to-paycheck-the-implications-of-paycheck-dispersion-for-gig-economy-workers/
- Seasonal demand: https://business.adobe.com/blog/super-bowl-shopping-signals, https://www.census.gov/content/dam/Census/library/working-papers/2011/demo/2009-Seasonality.pdf, https://nrf.com/media-center/press-releases/back-to-school-season-begins-early-for-majority-of-shoppers, https://www.airtasker.com/?p=31777
- Email fonts and rendering: https://www.caniemail.com/features/css-at-font-face/, https://www.litmus.com/blog/a-guide-to-bulletproof-buttons-in-email-design, https://www.litmus.com/blog/the-ultimate-guide-to-dark-mode-for-email-marketers
- Contrast: https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html
