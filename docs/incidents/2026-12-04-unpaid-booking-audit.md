# 2026-12-04: an unpaid booking, audited from checkout to close

## What happened
AAE-SWYEKDE7TW: a Grand Prairie customer booked Office Assembly for 12:00 to 2:00 PM on December 4 and stopped at Klarna on December 3. The owner had sent her the secure payment link that evening (delivered). On the morning of the appointment the owner opened the booking to cancel it. The Cancel dialog said "Inside 2 hours ... 15% of the service subtotal may be charged" and offered "Waive the applicable cancellation fee".

The owner: "the same one on there i never receive a payment for. and the system dont even know. its askinmg me if to waive cancellation fee."

The server would have charged nothing (`computeCancellationFee`: no Easer accepted, no fee; and there was no card hold to charge). The dialog had its own copy of the fee policy, worked out in the browser from the clock alone.

## The audit: every step an unpaid booking goes through
Read from the code and checked against production (read-only). The 23 closed bookings that were never confirmed were counted; AAE-SWYEKDE7TW was the only open unfinished checkout.

| Step | Before | Now |
|---|---|---|
| Checkout stops at Klarna; customer gets a link after 15 minutes | PASS (PR #511) | unchanged |
| Owner alert on the appointment day ("customer has not finished paying") | PASS | unchanged |
| Reminders, no-show checks, arrival nudges, review requests | PASS (confirmed or completed bookings only) | unchanged |
| Edit: price and scope locked once Stripe has a payment; date can move | PASS | unchanged |
| Cancel dialog: what cancelling charges | **FAIL**: browser fee rules, ignored payment and the no-Easer rule; also hid the 10% fee on a rescheduled booking more than a day out, so the owner could not waive a fee the server charges | renders the server's preview (`GET /api/booking/cancel`) |
| After cancelling: what the owner is told | WARNING: "Booking cancelled", whatever happened | the server's one-line result: fee, refund, or nothing charged, and whether the customer was emailed |
| Decline button | **FAIL**: shown next to Cancel, always refused by the server once a Stripe payment exists | one closing button, decided by the server (`_decline_allowed`) |
| Resend Details & Track Link | **FAIL**: "Here are your booking details" with a date and arrival window for a booking nobody paid for | refused for an unpaid checkout; the payment link is the message |
| Customer email when the owner cancels | **FAIL**: suppressed as "never notified" although we had sent her a payment link | sent when we ever wrote to the customer about the booking (`api/booking/_customer-told.js`), and it says "Your booking is cancelled at no charge." |
| Payment link after a cancel | **FAIL**: "This page is busy for a moment ... Your booking and your place are unaffected." | "This booking is closed. Nothing was charged. Book a new time" |
| Paying after the appointment time | **P0 FAIL**: the link worked until day 7; payment would confirm the booking, offer it to Easers and email "Booking Confirmed" for a time already gone | a first payment closes when the appointment starts (`isStandardRecoveryBooking`), and the page says so |
| Closing an unpaid checkout | **FAIL**: only 7 days after it was made, by the daily job | within 10 minutes of the appointment start (`checkout-followup`), with the stale-booking engine moved to `api/booking/_pending-expiry.js`; the daily job is the backstop |
| Expiry email | WARNING: off-brand green button, "we'll get back to you", sent even to a customer we never wrote to | brand email, "Nothing was charged", Book a new time; sent only if we wrote to them |
| Booking list and Today | WARNING: labelled "Pending"; Today counted it as a job | "Payment not finished" from the server's stage; not a Today job |
| Payment badge after a cancel | WARNING: raw `authorization_released` on 13 live bookings | "Closed, Not Charged" |
| Why it was lost (Market Demand) | WARNING: would read "No Easer available" after a cancel, "Declined by you" after an expiry | "Payment not finished" |

## Verified
- `scripts/test-unpaid-booking-lifecycle.mjs` and the updated guards in `npm run test:launch`, `governance:truth`, lint, inline scripts, source-of-truth and constraint drift.
- Playwright `tests/e2e/owner-unpaid-booking.spec.mjs`: the dialog shows the server preview with nothing to waive, Confirm stays off with the reason when the preview fails, one closing button, no details resend, no Today job; the full e2e suite passes.
- The new preview run read-only against the live AAE-SWYEKDE7TW row: "The customer never finished paying. Nothing is charged, and the open payment request is closed. The customer is emailed that the booking is cancelled." At 12:05 PM Central it stops being payable and is due to close.

## Closed the same day (second change)
- **A Klarna payment finished in the minutes after the start.** The webhook's authorization path now checks the appointment before anything is confirmed or dispatched. A pending checkout whose appointment has started has its hold released at Stripe (`releaseLateAuthorization`), then closes through the expiry engine and the customer is told nothing was charged. A release Stripe does not confirm is recorded as a failed webhook and leaves the booking for the checkout job and the owner; nothing is confirmed.
- **AAE-MRJAEH07** (internal test booking, July): its open, unpaid Stripe payment (`requires_payment_method`, $0 held, $0 received) was cancelled and the booking set to `authorization_released`, with a financial audit row and a timeline entry. A sweep of all 26 closed bookings with a Stripe payment found none still open.
- **Payment link already sent:** the owner's button shows when the last link was sent and whether it arrived, and reads "Resend Secure Payment Link" once one did (`_payment_link_last` from `api/booking/list.js`).

## Live result
At 12:00:31 PM Central, 31 seconds into the appointment window, the checkout job closed AAE-SWYEKDE7TW on its own: status declined ("The appointment time passed before payment was finished"), the Klarna payment canceled in Stripe, and the customer's "Booking closed ... Nothing was charged" email delivered at 12:00:32. Both job runs since were ok.

## Where the owner sees the customer's emails
The owner looked for the closing email in IONOS. Booking emails go out from booking@assembleatease.com through the booking email service, not the IONOS mailbox, so no mailbox holds a copy. They are recorded per booking and shown on the booking's Timeline tab, but there the email read as the raw code "payment_expired delivered". About 150 types have been sent in production and only about 30 had names. Now every email on the timeline is named by the subject the customer saw ("Unpaid booking closed email ("Booking closed — AAE-SWYEKDE7TW") delivered via email to ..."), and any type without a name reads as words. Guard: `scripts/test-notification-owner-visibility.mjs` checks every type the code sends.

## Guard
`scripts/test-unpaid-booking-lifecycle.mjs` (in `npm run test:launch:recent`) and `tests/e2e/owner-unpaid-booking.spec.mjs`.
