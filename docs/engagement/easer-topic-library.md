# Easer topic library (52 weeks + 1 spare)

Owner of this file: the engagement program (docs/decisions/2026-12-22-engagement-email-program.md).
At build time this file is seeded into `engagement_content_blocks` (program `easer_weekly`), and
from then on the owner edits topics in the dashboard; the database copy is the live one.

## How it is used

- Every Monday, each active Easer's weekly note carries one topic. The topic is chosen by the
  **ISO week number** of the send date: week 1 uses Topic 1, week 52 uses Topic 52, and the rare
  week 53 uses Topic 53. No state is stored, so a topic never repeats within a year and the
  rotation keeps running with nobody touching it.
- Topics are ordered so they land in the right season (tax dates in January, April, June and
  September; outdoor in March; move-in in May; holidays in November and December).
- The owner can replace or skip any week's topic in the dashboard. A replaced week uses the
  owner's text for that year only; the library text comes back the next year.
- In the weekly statement the topic appears as the "Tip of the week" callout (title + first
  paragraph + action as a text link). In the activity-free version of the note it is the main
  body.

## Writing rules every topic follows

- Independent-contractor safe: no "you must", "required", "mandatory" or "expected to" about
  methods, hours or availability. Requirements appear only as agreement terms with their section
  number. Everything else is "customers tell us", "if you'd like", "you can".
- No assembly or mounting methods. Pointing to the manufacturer's instructions is fine.
- No hours, quotas or consequences for declining or being inactive.
- Facts and one action. No sentence explains why a rule exists.
- Business voice ("we"), no emojis, no founder name, sign-off added by the layout.
- Fee and payout figures are read from the live rules at send time
  (`getPlatformFeePct`, `EASER_REFERRAL_POLICY`, `INSTANT_PAYOUT_RULES`), never typed into copy.
  The `{tokens}` below are filled by the builder.

Action destinations: `dashboard` = /assembler/my-assignments.html, `payouts` =
/assembler/payouts.html, `profile` = /assembler/profile.html, `availability` =
/assembler/profile.html#availability, `agreement` = /assembler/contractor-agreement.html,
`referral` = /assembler/profile.html#referral.

---

### Topic 1 (ISO week 1) · A fresh profile for the new year
**Subject:** Start the year with your profile up to date
**Preheader:** Services, travel distance and availability decide which offers you see.

Offers are matched to the services, travel distance and days in your profile. A two-minute check
at the start of the year keeps the offers you see close to the work you want.

- Services: add any you now take on, remove any you no longer do.
- Travel distance: set it to how far you are willing to drive.
- Availability: mark the days you plan to work and the days you plan to take off.

**Action:** Review your profile → `profile`

### Topic 2 · Tax dates this month
**Subject:** Tax dates for January
**Preheader:** Your 1099-NEC timeline and the January estimated payment date.

If we paid you {nec_threshold} or more last year, we send you a Form 1099-NEC by {nec_due_date}
(agreement 4.3). It will use the name and tax number on your payout account, so check that both
are current this week.

The fourth estimated tax payment for last year is due {q4_estimated_due} (IRS). We do not
withhold taxes (agreement 4.2). For questions about what you owe, a tax professional or irs.gov
is the right place to ask.

**Action:** Check your tax details → `payouts`

### Topic 3 · January fitness season
**Subject:** Fitness equipment season is here
**Preheader:** Treadmills, bikes and racks book more often in January.

Treadmills, exercise bikes, rowers and power racks book more often in January than in any other
month. Many of these items are heavy and come in several boxes.

- The job card lists the model when the customer gave it. The manufacturer's manual is usually
  online if you would like to look before the job.
- If a job looks like it needs a second person, message us through the app before the job
  (agreement 7.1e).

**Action:** Set your January availability → `availability`

### Topic 4 · Messages customers appreciate
**Subject:** Messages customers mention in reviews
**Preheader:** Short, clear updates through the app.

Customers often mention communication in their reviews. The messages they bring up most are
short ones sent through the app (agreement 7.1j and 7.2):

- the day before: a quick hello and the arrival window;
- on the way: the on-my-way button in the app sends the update for you;
- at the end: what was done and anything they should know.

App messages stay on the job record.

**Action:** Open your jobs → `dashboard`

### Topic 5 · Big-game TV mounting
**Subject:** TV mounting season before the big game
**Preheader:** Large TVs book more often in the weeks before the Super Bowl.

TV mounting bookings rise in the weeks before the Super Bowl ({super_bowl_date}), and large
screens are the most common.

- The customer supplies the mount and any hardware specific to their TV, unless the job card
  says otherwise. You bring your tools.
- The customer approves the placement before work starts. If a wall or location looks unsafe,
  you can decline that location and message us through the app.

**Action:** Set your availability → `availability`

### Topic 6 · How ratings and tiers work
**Subject:** How ratings and tiers work
**Preheader:** What your tier is based on, and where to see yours.

Your tier is based on your completed jobs, your average customer rating and your job completion
rate. Declining an offer does not affect your tier or the offers you get for other jobs.

Your profile shows each of these for you, updated after every job. Customers rate each job from
1 to 5 and can add a written review.

**Action:** See your measures → `profile`

### Topic 7 · Completion photos
**Subject:** The completion photo
**Preheader:** One clear photo of the finished work, uploaded in the app.

Your agreement (3.10) ties the payout for a job to its completion photo. Customers tell us a good
photo also helps when they have a question later.

Photos that work well show the finished item in place, in good light, with the whole item in the
frame. Photos of people, documents or other rooms are not needed (agreement 7.1k).

**Action:** Open your jobs → `dashboard`

### Topic 8 · Choosing your offers
**Subject:** Offers that fit the work you want
**Preheader:** You choose which offers to accept. Your settings shape what you see.

You choose which offers to accept. If many offers do not fit, the settings below change what you
see:

- Services: offers come only for the services in your profile.
- Travel distance: offers come only from within your distance.
- Availability: offers come only for days you have marked available.

**Action:** Adjust your settings → `profile`

### Topic 9 · Insurance
**Subject:** Insurance for your contracting work
**Preheader:** What your agreement says, and where to look for a quote.

As an independent contractor, you carry your own insurance. Your agreement (10.1) encourages
general liability insurance for property damage and injury claims, and we do not provide
insurance for contractors.

An insurance agent can quote general liability for home-service contractors. Some policies can
be bought by the month.

**Action:** Read Section 10 of your agreement → `agreement`

### Topic 10 · Spring outdoor preview
**Subject:** Outdoor season starts this month
**Preheader:** Playsets, trampolines and patio furniture book more often from March.

Outdoor jobs book more often from March: swing sets, trampolines, grills, patio furniture and
gazebos. Many are large, take most of a day and arrive in many boxes.

- The job card shows the item and the estimated duration.
- Weather can change an outdoor job. If conditions are unsafe, message the customer and us
  through the app to move it.

**Action:** Add outdoor work to your services → `profile`

### Topic 11 · Time estimates
**Subject:** When a job runs longer than estimated
**Preheader:** The job card shows an estimate. Here is what to do if it runs over.

Every job card shows an estimated duration. Customers tell us the thing they value most when a
job runs long is hearing about it early.

If you can see a job will run well past the estimate, message the customer through the app with
a new finish time. If the work goes beyond what was booked, message us before doing the extra
work.

**Action:** Open your jobs → `dashboard`

### Topic 12 · In customers' homes
**Subject:** Working in customers' homes
**Preheader:** The conduct terms in your agreement, and what customers notice.

Section 7 of your agreement lists the conduct terms for every job, including arriving on time
(7.1a), respecting the home and family (7.1b), cleaning up debris and packaging (7.1d), using the
app for job communication (7.1j and 7.2) and photos only with permission (7.1k).

Customers often mention three more things in 5-star reviews: a drop cloth under the work area, a
check of the item list before starting, and a short walkthrough at the end.

**Action:** Read Section 7 → `agreement`

### Topic 13 · Refer an Easer
**Subject:** Know someone who would be a good Easer?
**Preheader:** {referral_reward} when a person you refer completes {referral_jobs} paid jobs.

If you know someone who does careful assembly or mounting work, you can refer them with your
link. When they are approved and complete {referral_jobs} paid jobs within {referral_window_days}
days of applying, we pay you {referral_reward}.

Your link and the status of each person you referred are on your profile.

**Action:** Get your referral link → `referral`

### Topic 14 · Your tools
**Subject:** Your tools and equipment
**Preheader:** What your agreement says about tools.

Under your agreement (Section 5), you bring the tools for each job and keep them in safe working
order. We do not supply tools, and we do not supply mounts, hardware or parts. The customer
supplies the item and its parts.

If a job card lists something you do not have the tools for, you can decline the offer.

**Action:** Read Section 5 → `agreement`

### Topic 15 · April tax dates
**Subject:** April 15: estimated tax payment due
**Preheader:** The first estimated payment for this year is due April 15.

The first estimated tax payment for this year is due {q1_estimated_due} (IRS). Your Payouts page
shows everything we have paid you this year, by date, which many contractors use to work out the
amount.

We do not withhold taxes (agreement 4.2). A tax professional or irs.gov can answer questions
about what you owe.

**Action:** See this year's payouts → `payouts`

### Topic 16 · Children, pets and safety on the job
**Subject:** Children, pets and anything that feels unsafe
**Preheader:** What to do when a work area is not clear or a situation feels wrong.

Our customer terms ask customers to keep children and pets away from the work area. If they are
in the way, you can ask the customer through the app or in person.

If anything at a job feels unsafe, you can stop, leave and tell us through the app. You will not
be asked to continue a job you believe is unsafe.

**Action:** Open your jobs → `dashboard`

### Topic 17 · Reviews
**Subject:** Reviews, the honest way
**Preheader:** How customers are asked for reviews, and what your agreement says.

We ask every customer for a review after the job, whatever their experience. You can mention
our review request to any customer (agreement 7.4).

The agreement also lists what to avoid: offering anything for a review, asking only happy
customers, asking for a review to be changed or removed, or writing reviews yourself.

**Action:** Read Section 7.4 → `agreement`

### Topic 18 · Move-in season
**Subject:** Move-in season starts in May
**Preheader:** May is the busiest month for moves. Multi-item jobs become more common.

May is the busiest month for moves in the US, and the summer months follow close behind. Move-in
jobs often combine several items: bed frames, dressers, desks, shelves and a TV.

If you would like more of these jobs, check that Furniture Assembly and TV Mounting are in your
services and that your summer availability is set.

**Action:** Set your summer availability → `availability`

### Topic 19 · Room-Ready bundles
**Subject:** Room-Ready bundles on your job card
**Preheader:** A bundle is a set of items booked together for one room.

Some customers book a Room-Ready bundle, such as Bedroom Ready or Home Office Ready. A bundle is
a set of items for one room, booked together.

The job card lists every item in the bundle and the estimated earnings for the whole job. A check
of the list with the customer at arrival helps confirm everything is on site.

**Action:** Open your jobs → `dashboard`

### Topic 20 · Tips
**Subject:** Tips are yours in full
**Preheader:** How tips are charged, split and paid.

Customers can add a tip after a job. We charge it and pass the full amount to you, with no fee
taken (agreement 3.13). On a crew job, the tip is divided in proportion to each Easer's earnings
for that job.

Tips appear on your Payouts page with the job they came from, and they count as income for tax
purposes.

**Action:** See your tips → `payouts`

### Topic 21 · Summer heat
**Subject:** Working in summer heat
**Preheader:** Optional resources for hot days, garages and outdoor jobs.

Garages and outdoor jobs get very hot in summer. These resources are optional:

- The heat safety page from OSHA has plain guidance on water, rest and shade (osha.gov/heat).
- If a work area is too hot to work safely, you can talk with the customer about a cooler time
  and message us through the app to move the job.

**Action:** Open your jobs → `dashboard`

### Topic 22 · Cleanup and packaging
**Subject:** Cleanup at the end of a job
**Preheader:** What your agreement says, and the add-ons customers can book.

Your agreement (7.1d) covers cleaning up debris, packaging and materials at the end of every job.

Some customers also book "Box breakdown and packaging cleanup" or "Furniture disposal and
haul-away". When they do, it appears on the job card and is included in your estimated earnings.

**Action:** Open your jobs → `dashboard`

### Topic 23 · Payout holds
**Subject:** When a payout is on hold
**Preheader:** The reasons a payout can be held, and how each one clears.

Your agreement (3.10) lists the reasons a payout can be held: a missing completion photo, an open
customer report or damage claim, a refund review or bank dispute, or tax information we have
asked for.

When a payout is on hold, your Payouts page shows the hold reason and what you can do. Once it is
resolved, the payout is released.

**Action:** View your payouts → `payouts`

### Topic 24 · June tax date and mid-year check
**Subject:** June 15: estimated tax payment due
**Preheader:** The second estimated payment is due June 15. Here is your year so far.

The second estimated tax payment for this year is due {q2_estimated_due} (IRS). Your Payouts page
shows your total paid this year, which you can compare with the {nec_threshold} Form 1099-NEC
threshold (agreement 4.3).

We do not withhold taxes. A tax professional or irs.gov can answer questions about what you owe.

**Action:** See your year so far → `payouts`

### Topic 25 · Wall mounting and placement
**Subject:** Mounting jobs: placement and walls
**Preheader:** The customer approves placement. You can decline a location that looks unsafe.

For mounting jobs, our customer terms say the customer approves the placement and supplies any
product-specific mount or hardware, unless the job card says otherwise.

If a wall or location looks unsafe or unsuitable, you can decline it and suggest another, or
message us through the app. Licensed electrical work is outside every booking.

**Action:** Open your jobs → `dashboard`

### Topic 26 · Travel distance
**Subject:** Your travel distance setting
**Preheader:** Offers come only from within the distance you set.

Offers come only from jobs within your travel distance. The default is {default_travel_miles}
miles from your home ZIP, and you can change it at any time.

A shorter distance means fewer, closer offers. A longer one means more offers and more driving.

**Action:** Set your travel distance → `profile`

### Topic 27 · On my way and arrived
**Subject:** The on-my-way and arrival buttons
**Preheader:** Two taps that keep the customer informed.

Your agreement (7.1a) covers arriving on time and telling the customer through the app if a
delay is unavoidable. The app does most of this for you:

- "On my way" tells the customer you are coming.
- "Arrived" lets the customer know you are at the door.

If you are running late, a short message in the app with a new time is enough.

**Action:** Open your jobs → `dashboard`

### Topic 28 · Customer cancellations
**Subject:** When a customer cancels late
**Preheader:** What you earn when a cancellation fee is collected.

When a customer cancels within two hours of the appointment, after you are on the way or on
site, or is not there at the scheduled time, and a cancellation fee is collected, you receive the
Easer share of that fee (agreement 3.12).

It appears on your Payouts page with the job it came from.

**Action:** View your payouts → `payouts`

### Topic 29 · Back-to-school preview
**Subject:** Back-to-school season starts late July
**Preheader:** Desks, dorm and apartment furniture, and bunk beds book more often.

From late July, customers book more desks, chairs, shelves, dressers and bunk or loft beds for
students moving into dorms and apartments. Many jobs are on weekends in August.

If you would like more of these jobs, check your August availability and your services.

**Action:** Set your August availability → `availability`

### Topic 30 · Office jobs
**Subject:** Office and business jobs
**Preheader:** Building access, parking and timing notes on the job card.

Office jobs often come with building details: a loading dock, a parking garage, a front desk
check-in or set hours for work.

The job card shows the access notes the customer gave. If something is missing, message the
customer through the app before the day of the job.

**Action:** Open your jobs → `dashboard`

### Topic 31 · Instant payout
**Subject:** Optional instant payout
**Preheader:** Paid in about 30 minutes, for a {instant_fee_pct} fee. Standard payouts stay free.

When instant payout is available on your Payouts page, you can choose to receive an available
balance in about 30 minutes, including weekends and holidays (agreement 3.14).

The fee is {instant_fee_pct} of the amount, with a {instant_fee_min} minimum, and the page shows
the fee and the amount you receive before you confirm. Standard payouts stay free.

**Action:** View your payouts → `payouts`

### Topic 32 · Customer details
**Subject:** Customer details and privacy
**Preheader:** What your agreement says about customer information.

The app may show limited customer contact details after you accept a job. Your agreement (7.2 and
Section 8) covers using them only for that booking and not keeping them afterward.

Photos of customers, their homes or their belongings need their permission (7.1k), apart from the
completion photo of your work.

**Action:** Read Section 8 → `agreement`

### Topic 33 · Smart home season
**Subject:** Smart home season starts in September
**Preheader:** Thermostats, doorbells and cameras book more often in the fall.

Smart thermostats, video doorbells and cameras book more often from September, as customers get
ready for cooler weather and the holidays.

- The job card shows the device and whether it replaces a wired one.
- Work stays within the booked scope. Licensed electrical work is outside every booking.

**Action:** Add Smart Home Setup to your services → `profile`

### Topic 34 · Days off
**Subject:** Your schedule is yours
**Preheader:** Mark days off and you will not receive offers for them.

You decide which days you work. Days you mark unavailable get no offers, and you can change them
at any time.

If you have travel or time off coming up, marking those days now keeps your offers to the days
you want.

**Action:** Update your availability → `availability`

### Topic 35 · Questions about a payment
**Subject:** If a payment looks wrong
**Preheader:** How to raise a question about a payout.

If a payout amount or date does not look right, reply to the payout email or message us through
the app with the job and what you expected.

Your agreement (3.8) asks for compensation questions in writing within 30 days of the payment
date.

**Action:** View your payouts → `payouts`

### Topic 36 · September tax date
**Subject:** September 15: estimated tax payment due
**Preheader:** The third estimated payment for this year is due September 15.

The third estimated tax payment for this year is due {q3_estimated_due} (IRS). Your Payouts page
lists every payment we have made you this year.

We do not withhold taxes (agreement 4.2). A tax professional or irs.gov can answer questions
about what you owe.

**Action:** See this year's payouts → `payouts`

### Topic 37 · When a customer asks for your number
**Subject:** When a customer asks to book you directly
**Preheader:** What your agreement says, and an easy answer.

Customers sometimes ask to book you directly. Your agreement (Section 11) covers this: customers
you meet through AssembleAtEase are booked through AssembleAtEase, during the agreement and for
12 months after.

An easy answer: "Book through AssembleAtEase and you can request me again." Payment for a
booking goes only through the platform (7.2).

**Action:** Read Section 11 → `agreement`

### Topic 38 · If a customer reports an issue
**Subject:** If a customer reports an issue with your work
**Preheader:** How a report reaches you, and the time to respond.

Customers can report a workmanship issue within 7 days of a job. When they do, we contact you
through the app with what they reported.

Your agreement (10.3) asks for a response to a damage claim within 48 hours. Photos and a short
account of the job are the most useful things to send.

**Action:** Open your jobs → `dashboard`

### Topic 39 · Policy and fee notices
**Subject:** Where policy and fee notices appear
**Preheader:** Fee changes come with 30 days' notice.

Your agreement (3.3) gives 30 days' written notice before any change to the platform fee. Notices
like this come by email and appear in the app, and the current agreement is always in your
account.

Your current platform fee is {platform_fee_pct} of the service amount before tax (agreement 3.2).

**Action:** Read your agreement → `agreement`

### Topic 40 · Holiday season preview
**Subject:** The holiday season starts in November
**Preheader:** TV mounting and furniture book more often before Thanksgiving.

From early November, customers book more TV mounting, dining furniture, guest beds and shelving
ahead of guests and holiday hosting.

If you would like more offers in November and December, set your availability for those weeks
now, including any days you plan to take off.

**Action:** Set your holiday availability → `availability`

### Topic 41 · Weather and outdoor jobs
**Subject:** Weather and outdoor jobs
**Preheader:** How to move an outdoor job when conditions are unsafe.

Rain, wind, cold and heat can make outdoor jobs unsafe. If conditions on the day are unsafe,
message the customer and us through the app as early as you can to move the job.

The job card shows the estimated duration, for choosing a new day with the customer.

**Action:** Open your jobs → `dashboard`

### Topic 42 · Your profile photo
**Subject:** Your profile photo
**Preheader:** Customers see your first name and photo when you accept their job.

When you accept a job, the customer sees your first name and, if you have added one, your profile
photo. Customers tell us a clear, friendly photo makes the arrival easier.

Photos that work well are a head-and-shoulders shot, in good light, without sunglasses.

**Action:** Add a photo → `profile`

### Topic 43 · Payout account details
**Subject:** Keep your payout account current
**Preheader:** Your bank details and tax information live in your payout account.

Your agreement (3.7) asks you to keep your payment information current. If you change banks,
update your payout account before your next job.

Your legal name and tax number in the same account are used for your Form 1099-NEC (agreement
4.4).

**Action:** Check your payout account → `payouts`

### Topic 44 · Thanksgiving week
**Subject:** Thanksgiving week
**Preheader:** Banks close Thursday. Bookings before the holiday rise.

Customers often book furniture, guest beds and TV mounting in the days before Thanksgiving. Banks
are closed on Thanksgiving Day, so a payout due that day arrives the next business day.

If you are taking time off around the holiday, mark those days unavailable.

**Action:** Set your Thanksgiving availability → `availability`

### Topic 45 · Black Friday deliveries
**Subject:** After Black Friday: TVs and furniture arrive
**Preheader:** Online orders from the sales arrive over the following weeks.

TVs, furniture and fitness equipment bought in the Black Friday and Cyber Monday sales arrive over
the following two to three weeks, and many customers book assembly or mounting as soon as they
land.

If you would like more offers in early December, check your availability for those weeks.

**Action:** Set your December availability → `availability`

### Topic 46 · Gift assembly season
**Subject:** Gift assembly season
**Preheader:** Cribs, playsets, trampolines and bikes book more often before the holidays.

In December, customers book gift assembly: cribs, toddler beds, playsets, trampolines, basketball
hoops and bikes. Many want the work done before a set date and out of sight of children.

The job card shows any timing or privacy notes the customer gave.

**Action:** Open your jobs → `dashboard`

### Topic 47 · Year-end records
**Subject:** Year-end records
**Preheader:** Your year of payouts, in one place.

Your Payouts page lists every payment we made you this year, with dates and jobs.

Many contractors also keep mileage logs and tool receipts. A tax professional can tell you which
records apply to you.

**Action:** See this year's payouts → `payouts`

### Topic 48 · Holiday availability
**Subject:** Set your holiday availability
**Preheader:** Mark the days you plan to work and the days you plan to take off.

The weeks around Christmas and New Year are some of the busiest for assembly, and also when many
people travel.

Marking your days now means offers come only for the days you want to work.

**Action:** Set your holiday availability → `availability`

### Topic 49 · Holiday payout dates
**Subject:** Holiday payout dates
**Preheader:** Here is when payouts arrive over Christmas and New Year.

We send payouts as usual through the holidays. Banks are closed on Christmas Day and New Year's
Day. Payouts due on those days arrive the next business day.

(Lead with what continues. Owner, 2026-12-22: a payout-dates note must not read as discouraging.)

(Point to an arrival date on the Payouts page only once EASER-ARRIVAL-DATE ships: today the page never shows one.)

**Action:** View your payouts → `payouts`

### Topic 50 · The week after Christmas
**Subject:** The week after Christmas
**Preheader:** Gifts and new furniture make this one of the busiest weeks for assembly.

The days between Christmas and New Year are one of the busiest times for assembly, as gifts and
deliveries are opened.

If you would like offers on those days, turn on availability for them. If you are taking time
off, mark them unavailable.

**Action:** Set your availability → `availability`

### Topic 51 · Thank you
**Subject:** Thank you for this year
**Preheader:** Your year in review arrives by email this month.

Thank you for the work you did in customers' homes this year. Your year in review, with jobs
completed, ratings and total earnings, arrives by email this month.

We wish you and your family a restful holiday.

**Action:** See your year → `dashboard`

### Topic 52 · Tax details for next year
**Subject:** Confirm your tax details
**Preheader:** Your 1099-NEC uses the name and tax number in your payout account.

If we paid you {nec_threshold} or more this year, we send you a Form 1099-NEC by
{nec_due_date} (agreement 4.3). It uses the legal name and tax number in your payout account.

If either has changed, update it this week (agreement 4.4).

**Action:** Check your tax details → `payouts`

### Topic 53 (spare, used only in years with an ISO week 53) · Your agreement at a glance
**Subject:** Your Easer agreement at a glance
**Preheader:** Where to find pay, conduct, taxes and tools in your agreement.

Your Easer agreement is always in your account. The sections Easers ask about most:

- Section 3: pay, fees, payout timing, holds and tips.
- Section 4: taxes and the Form 1099-NEC.
- Section 5: tools and equipment.
- Section 7: conduct in customers' homes.

**Action:** Read your agreement → `agreement`

---

## Token sources (filled at send time, never typed)

| Token | Source |
|---|---|
| `{nec_threshold}` | `api/owner/_contractor-tax.js` `NEC_THRESHOLD_CENTS` ($2,000.00 for 2026 payments) |
| `{nec_due_date}` | holiday calendar: Jan 31 of the next year, moved to the next business day |
| `{q1_estimated_due}` ... `{q4_estimated_due}` | holiday calendar: Apr 15, Jun 15, Sep 15, Jan 15, each moved to the next business day |
| `{super_bowl_date}` | holiday calendar: second Sunday of February, owner-overridable (Feb 14, 2027 verified on nfl.com) |
| `{referral_reward}`, `{referral_jobs}`, `{referral_window_days}` | `api/_easer-referrals.js` `EASER_REFERRAL_POLICY` ($75, 2 jobs, 90 days today) |
| `{instant_fee_pct}`, `{instant_fee_min}` | agreement 3.14 via `api/_instant-payout.js` (1.5%, $1.00) |
| `{platform_fee_pct}` | `api/_source-of-truth.js` `getPlatformFeePct()` |
| `{default_travel_miles}` | `api/_source-of-truth.js` `TRAVEL_RADIUS_MILES` default (50 miles today) |

A topic whose token cannot be filled is skipped for that week and the builder uses Topic 53
instead; it never sends a blank or a guess.
