# 2026-12-03: an unfinished Klarna checkout heard nothing, and its payment link could not take Klarna

## What happened
A Grand Prairie customer booked Office Assembly for the next day and chose Klarna. Klarna opened, the customer did not finish, and the payment stayed open in Stripe (`requires_action`).

- **The customer got no email.** `api/booking.js` sends the booking emails only after the payment is authorized, so a checkout that stops at Klarna sends nothing.
- **The owner found it by hand** about half an hour later and used Email Secure Payment Link.
- **That link could not have worked.** `api/booking/payment-recovery.js` rendered only a card form and confirmed it against the open Klarna payment. Stripe refuses a card on a Klarna-only payment.
- **Market Demand showed it as "Booked"** (fixed the same day in PR #509: "Payment not finished").

## Causes
1. Nothing reached out to a customer whose checkout stopped before payment. The stranded-booking alert told the owner only.
2. The recovery page assumed every open payment was a card payment.
3. Found while fixing this: a card that replaced a Klarna payment kept `payment_method_type = 'klarna'` on the booking. `booking-confirmed.js` and the webhook both refuse a payment whose method does not match the booking, so the card would have been authorized and the booking never confirmed. This already affected Klarna bookings whose payment had expired and was replaced.
4. Also found: when the email service briefly failed, the payment email was queued to resend, but the sender rolled its link token back right away. The resent email would have carried a dead link.

## Fix
- `api/cron/checkout-followup.js` (every 10 minutes): a checkout unfinished for 15 minutes gets one email with a secure link, sent by the same function as the owner's button (`sendPaymentContinuation`). Once per booking, owner or automatic. Never for test bookings, Thumbtack bookings, appointments already past, or checkouts older than 48 hours.
- The email says what happened: "Finish your booking" for an unfinished checkout, "your payment did not go through" for a decline, never "card" when it may be Klarna.
- The recovery page offers **Continue with Klarna** and **Pay by card instead**. Switching cancels the open Klarna payment under the booking's financial lock (the webhook stays out), keeps a payment that was finished a moment ago, and records the booking as a card booking.
- The page names a Klarna decline only when Stripe recorded one (`payment_method_provider_decline`).
- A queued email keeps its link. The retry queue resends it only while the booking still owes payment and that link is still the current one (`payment_continuation` in `api/_notification-retry-eligibility.js`).

## Verified
- Stripe test mode: a Klarna payment left in `requires_action` accepts a second confirmation and returns a new Klarna redirect, so "Continue with Klarna" works at the 15-minute mark.
- Stripe's Klarna guide: an abandoned Klarna attempt moves from `requires_action` to `requires_payment_method` after 3 hours; a Klarna decline moves it there at once. Both are recoverable here.
- Browser render with mocked API: Klarna mode, switch to card, and return from Klarna (with and without `redirect_status`).

## Guard
`scripts/test-checkout-followup.mjs` (in `npm run test:launch:recent`).

## Follow-up the same evening: one booking stage
At 21:50 UTC the owner was emailed "1 booking nobody is working on" for the same unpaid checkout, after the customer had been sent a link. The owner: "the system dont even understand that the customer hasnt paid ... every area has its own thing going on."

Counted, not assumed: five surfaces named a booking's stage with their own rules. Market Demand called this booking "Payment not finished", the stranded email called it a job nobody staffed ("never reached confirmed"), Live Ops left it out, and the customer's list hid it. Two of those rules were the same fact written twice (`customerCheckoutUnfinished`, `isUnfinishedCheckout`). The ops alert would have repeated the stranded email's mistake on the appointment day ("no Pro assigned").

Fix: `api/booking/_booking-stage.js` names every booking's stage once, from the rules that already own each fact. Live Ops, the stranded email, Market Demand, the customer list, the checkout follow-up and the ops alert read it. An unpaid checkout reaches the owner only when the payment email did not reach the customer, and then says so. Live Ops shows "Payment needs fixing" for a confirmed job whose payment is not ready, instead of "Needs Easer", and the screen no longer keeps its own label table. Market Demand's area panel shows how requests ended, one line per outcome, each opening into its requests. Guard: `scripts/test-booking-stage.mjs`.

Not yet on the shared stage: the remaining Live Ops alert filters (`unassigned`, `unassigned_stale`, `today_unassigned`), `_dispatch-health.js`, and the daily summary's "pending" count. None of them calls an unpaid checkout unassigned work (the first two read confirmed bookings only); dispatch health counts a confirmed job whose payment is not ready as unassigned, and the daily summary mixes unpaid checkouts with open quotes. Tracked as ONE-BOOKING-STAGE-REST.

Closed the same night (owner: "fix three"): every Live Ops category, dispatch health's "Unassigned now" and the daily summary read the shared stage. Dispatch health no longer counts a confirmed job whose payment is not ready as waiting for an Easer. The daily summary's one "Pending Bookings (total)" number, with "Action needed" above five, became one line per stage. `BOOKING_STAGE_FIELDS` names every column the stage reads; Live Ops, dispatch health and the daily summary select it, and the guard derives the list from the rules' source, so a new field cannot be left out. Two defects were caught before shipping: Live Ops' pending panels would have dropped pending bookings that carry an Easer (found by comparing old and new Live Ops on 2,640 generated bookings), and Live Ops did not select `payment_method_type`, which the quote rule reads.
