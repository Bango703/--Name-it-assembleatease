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
