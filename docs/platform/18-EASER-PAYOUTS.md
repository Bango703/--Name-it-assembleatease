# Easer Earnings and Payouts

Status: target contract
As of: 2026-12-19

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
- Easer pay kept in Stripe (migration 141, `api/_easer-pay-in-stripe.js`, decision `docs/decisions/2026-12-19-held-pay-floor.md`). A Connect transfer names its charge (`source_transaction`). It always succeeds while that charge is still pending in the platform balance. Once the charge has settled it draws on the AVAILABLE balance, and Stripe's automatic daily payout may already have sent that money to the bank (AAE-JMVJPSQXFJ, December 2026). Three parts:
  - The hourly release (`api/cron/release-payouts.js`) checks the available balance before a settled transfer. When it is short, it makes no Stripe call, releases the booking's lock, marks the booking waiting for funds (`connect_transfer_waiting_since`), and audits `transfer_waiting_funds` as deferred. A transfer Stripe refuses outright releases its lock and the next attempt uses a new idempotency key after checking Stripe for an existing transfer; an ambiguous failure keeps its lock, and after 24 hours becomes a reconciliation hold. A run that resumes that lock checks Stripe for the transfer first and never marks it waiting, so it is never paid twice. The run logs `partial` when anything waited, failed or was skipped.
  - The held-pay floor (`api/cron/held-pay-floor.js`, hourly at :30) sets the platform's own Stripe minimum balance to the Easer pay owed and settled (or settling within 26 hours), plus a $20 base, so the daily payout leaves it behind. Off until `HELD_PAY_FLOOR_ENABLED=true`; while off it only records what it would set.
  - Automatic bank top-ups (same cron) pull a waiting payout's shortfall back from the bank. Off until `EASER_PAY_AUTO_TOPUP_ENABLED=true`, and made only while the floor is on and confirmed; above $1,000 per top-up or $2,000 in 7 days the owner approves it in Live Ops.
  - The Easer sees a waiting payout as Pending ("Your payout is ready and waiting to be sent."), never On Hold, and is emailed only when the transfer exists. The owner sees Live Ops alerts with the booking ref, the "Easer pay kept in Stripe" card in Financials, the line on the booking's Easer Payout section, and a Resume message that says whether Stripe has the money.
- Instant payout (`api/_instant-payout.js`, "Get paid now"): the Easer sends their own Connect balance to their bank in about 30 minutes. It needs the PLATFORM to have an active Stripe Instant Payouts daily volume limit, shared by every connected account; as of 2026-12-21 that limit is $0, so Stripe refuses every instant payout and none has ever succeeded (backlog INSTANT-PAYOUT-PLATFORM-LIMIT). The fee and the amount are Stripe's: for Express accounts Stripe bills its instant fee to the platform, and the Easer pays only a fee the platform sets in Stripe's Platform Pricing Tool (none appears to be set: on 2026-12-21 `net_available` equalled the gross amount and no application fee had ever been collected; the setting cannot be read through the API, so confirm in the Stripe Dashboard at settings/connect/platform_pricing), read from `instant_available.net_available`. Before anyone is told anything Stripe is asked again: a refused amount is called changed only if a fresh balance read differs, and a payout Stripe did not answer for is looked up (found, it is a success). After a refusal the offer is withdrawn (every Easer for the platform's $0 or used-up daily limit; one Easer for their account, card, or an amount over a limit Stripe states, held only for that amount) and the owner is emailed at most once per problem per day. Only an Easer who would otherwise be offered instant payout sees the reason; with INSTANT_PAYOUTS_ENABLED=false nobody sees a card. iPhone builds made before 2026-12-21 are not sent a fee-free offer (they would print a $0.00 fee); they get it after updating. Standard payouts are unaffected.
