# Easer Earnings and Payouts

Status: target contract
As of: 2026-09-24

```text
completion verified
  -> earning created
  -> earned
  -> payable
  -> payout queued
  -> processing
  -> paid
```

Blocking states:

```text
payout hold
provider failure
Connect not payout-ready
dispute
damage review
evidence review
reconciliation mismatch
```

Rules:

- Earnings freeze from verified completion and assignment snapshots.
- Easer must have a payout-enabled Stripe Connect account before payout release.
- Captured customer payment is not the same as Easer payout.
- Stripe transfer is not the same as bank payout.
- Payout retries require idempotency and provider reconciliation.
- Manual adjustments require permission, reason, before/after values, and audit.
- Owner pause (migrations 138 and 139, `api/_payout-pause.js`): the owner can hold one booking's Easer payout while a complaint is looked into. A pause names one Contractor Agreement 3.10 ground (a problem with the work, damage, a refund request, a card dispute) and a private note. It stops the hourly Connect release and a manual payout record, and leaves the customer's payment, tax and platform fee unchanged. It can only be set before the money is sent. The Easer's Payouts screen states the ground and what to do (never the note), and the Easer is emailed and pushed when it is placed and when it is lifted. Resuming records how it was resolved and returns the payout to the normal release schedule, or names what still holds it. While paused the customer gets no review request or follow-up, and Live Ops lists the pause until it is resumed.
