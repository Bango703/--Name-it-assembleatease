# Payout email job details and presentation

Verified: 2026-11-16. Local change only; not deployed.

## Finding and root cause
The owner supplied an Easer payout email showing "Service: your job", an ISO date, and a prominent green amount panel. `release-payouts.js` passed `b.service` to the shared builder but omitted `service` from its booking projection, so it always used the fallback. The manual caller already loads the full booking. The release caller used a sliced UTC completion date while the manual caller used the appointment date.

## Change and safety boundary
Both callers continue using `buildPayoutEmail` in `api/booking/payout.js`. Its presentation now uses a sky-blue accent, one prominent amount, a readable job date and one Payouts link. The release query selects `service` and `date`; both callers supply the appointment date. Missing service/date is omitted rather than invented. Connect still says processing and uses the supplied settlement-based arrival. Manual payouts retain their method-specific wording. No payment, transfer, payout, authorization, fee, refund or scheduling calculations changed.

## Chain review
- Affected: notification HTML and its service/date inputs; Easer presentation; local preview and payout-email regression tests.
- Verified unaffected by diff: customer, booking creation/status, pricing, payment, coverage, eligibility, dispatch, assignment, completion, payout mutation and reporting.
- Similar paths checked: both `buildPayoutEmail` callers; shared `ensureEmailShell` and plain-text conversion. No changes to other notification templates.

## Design evidence
- [Postmark receipt guidance](https://postmarkapp.com/guides/receipt-and-invoice-email-best-practices): clear payment facts, recognizable transaction details, convenient related actions.
- [NSW transactional email guidance](https://email.digital.nsw.gov.au/templates/transactional-and-service): simple single-column hierarchy and key details first.

## Verification
The existing payout-truth test is extended to cover the service/date projection, readable dates, escaped values, manual-vs-Connect wording, one amount and one primary button. `scripts/preview-payout-email.mjs` renders five fictional variants through the production builder and email shell without reading credentials or sending messages. Desktop and phone browser rendering is checked separately; Gmail/Outlook and delivery remain unverified until an authorized inbox preview.
