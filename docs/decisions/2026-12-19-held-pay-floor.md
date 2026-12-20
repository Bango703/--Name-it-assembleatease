# Held Easer pay stays in Stripe, and a resumed payout pays itself

Date: 2026-12-19. Branch `fix/auto-easer-pay-after-hold`. Owner asked: make a held Easer payout that is resumed pay automatically, even after Stripe's automatic daily payout already sent that charge's money to the bank.

## What happened
AAE-JMVJPSQXFJ (Luis, $352.37). The owner paused the payout on Dec 17 (`api/_payout-pause.js`). No transfer was made, so Stripe's automatic daily payout (2-day delay, $20 minimum balance) sent the settled charge to the bank with everything else. After that the Stripe balance was $20.00 available and $130.04 pending. On the code before this change, pressing Resume would have locked the booking for good: the hourly transfer is refused with `balance_insufficient`, the lock stays, and re-pausing and refunds are blocked.

## What Stripe does (test mode, Dec 18 and 19)
- A transfer with `source_transaction` succeeds while its charge is still pending, whatever the available balance.
- Once the charge has settled and its money has left Stripe, the same transfer is refused: 400 `balance_insufficient`.
- A top-up from the bank brings the money back and the transfer then succeeds against the original charge.
- `stripe.balanceSettings.update` sets the platform's own minimum balance through the API (Stripe documents it only for connected accounts). A minimum balance holds money back from the automatic payout only; it never blocks a transfer.

## Decision
Keep owed Easer pay inside Stripe instead of switching the platform to manual payouts. One module owns the rule: `api/_easer-pay-in-stripe.js`.

1. **The release cron stops failing (no flag).** `api/cron/release-payouts.js` reads the available balance once per run. A settled charge with too little available gets no Stripe call: the lock is released, the booking is marked waiting (`connect_transfer_waiting_since`, `connect_transfer_last_error`), and one deferred `transfer_waiting_funds` audit is written per Chicago day. A definitive refusal releases the lock and moves to a new idempotency key (`transfer-booking-<id>-r<n>`) after checking Stripe for an existing transfer. An ambiguous failure keeps its lock and key; after 24 hours it becomes a reconciliation hold. The cron logs `partial` with the refs.
2. **The held-pay floor (flag).** `api/cron/held-pay-floor.js`, hourly at :30, sets the platform minimum balance to the Easer pay owed and settled (or settling within 26 hours) plus a $20 base. Stripe's daily payout keeps running; it leaves the owed pay behind. Every decision is a row in `platform_held_pay_floor`; the first row is the baseline to roll back to.
3. **Automatic top-ups (flag).** When owed pay is already in the bank, the same cron creates a Stripe top-up for the shortfall (`easer_pay_funding`, statement descriptor `AAE EASER PAY`). Above $1,000 per top-up or $2,000 in 7 days it waits for the owner's OK in Live Ops. Stripe is polled for the result; the critical webhook is not touched. Before any new top-up key is used, Stripe's own list of the platform's top-ups (last 30 days, newest first, up to 300) is read once (`listRecentStripeTopups`):
   - A pending or succeeded top-up whose `metadata.bookingId` is a booking being planned, and whose id no `easer_pay_funding` row holds, is adopted onto the row with its `metadata.seq` (else that booking's latest row): `stripe_topup_id`, Stripe's status and date, failure fields cleared, a `easer_pay_topup_adopted` audit row. The write is conditional on the row having no `stripe_topup_id`, and the id is unique (migration 141), so two runs never adopt it twice; a conflict is skipped. No new top-up is made for that booking. This closes the double pull after a request Stripe never answered: `syncTopups` marks such a row `failed` after 23 hours without a top-up id, though Stripe may have made it under the old key.
   - A pending top-up no row holds and that names no booking (the owner's Dashboard Balance > Add funds) counts as money on its way, once, like an open top-up of ours.
   - If the list cannot be read, no new top-up is made that run (`stripe_unreadable`, in the cron log) and Try again now refuses with the reason. A row already asked keeps its own key in `syncTopups`, which cannot pull twice; that same-key window (23 hours) starts at the owner's approval when there is one.
   - A top-up Stripe refused (it moved nothing) is asked again by the hourly run after `EASER_PAY_TOPUP_RETRY_HOURS`, as a new row under a new key, inside every gate. One that failed, was canceled or was returned waits for the owner's Try again now (`retryTopup`), which reads Stripe's list first and adopts rather than asks again.
   - No bank transfer is made for a payout something else holds: `waitingRowEligible` reads `owedReason` (paused, reconciliation, dispute, damage, refund review, completion photo requested).
4. **What people see.**
   - Easer: a waiting payout has no lock, so it reads "Pending: Your payout is ready and waiting to be sent." It never shows "On Hold" and never mentions Stripe, balances, banks or top-ups. The transfer email is sent only when the transfer exists.
   - Owner, Live Ops (`api/owner/live-ops.js`, alerts built by `buildEaserPayAlerts`): `easer_payout_waiting_funds` (high, critical after 72 hours), `connect_transfer_failed`, `easer_pay_topup_needs_ok` (button "Approve bank transfer", action `approve_easer_pay_topup`), `easer_pay_topup_refused` / `_failed` / `_canceled` / `_reversed` (button "Try again now", action `retry_easer_pay_topup`), `held_pay_floor_unavailable`, `held_pay_floor_capped`, `held_pay_floor_off`. Each names its booking; an alert about several bookings carries them in `rows` and its amount is their sum. A transfer refusal and a failed top-up are no longer repeated as raw MONEY rows while these alerts load. A button appears, and a time is promised ("We ask Stripe again at 7:30 PM CT on Dec 20"), only where the server would act: bank transfers on, the floor active (`heldPayFloorActive`), and nothing else holding the payout; otherwise the alert says the bank transfer waits until Stripe keeps Easer pay back, or that bank transfers are off. Over a cap the words say the retry comes back for the owner's OK. A top-up Stripe never answered reads "Stripe never answered the request to move $X from your bank, so whether money moved is not known", and Try again now checks Stripe for it before asking again. A top-up found in Stripe and adopted, or a run that could not read Stripe's list, is in the cron's log (`partial`).
   - Owner, Financials: the card "Easer pay kept in Stripe" (`GET /api/owner/easer-pay-in-stripe`): available, pending, kept back for Easers, short by, minimum balance, last change, open bank transfers. Each amount opens its rows. "Set aside (do not spend)" now counts manual payouts in full (`total_pending_manual` from `api/owner/payouts.js`) and, for Stripe Connect, only what Stripe is short of.
   - Owner, Payouts tab: a waiting payout reads "Waiting for Stripe funds · REF" (label from `api/owner/_finance-ledger.js`).
   - Owner, booking: one server line in the Easer Payout section (`fundingStatusForOwner`), for example "Waiting for Stripe funds: $20.00 of $352.37 since Dec 19, 9:00 AM."
   - Owner, Resume message (`resumeTiming` in `api/_payout-pause.js`, preview by `previewReleaseFunding`): covered or still pending keeps "It is sent to the Easer at the start of the next hour."; short says "Stripe has $X of the $Y." and then what happens next for the flags that are on (route `auto`, `needs_ok`, or `retry_later`: "Stripe refused the last bank transfer.", the step if known, and when we ask again); an unreadable preview says "Its sending time could not be checked. Live Ops shows it within the hour."
   - Daily summary: Connect payouts read "{n} Easer payouts wait in Stripe ($X): REF, REF; Stripe is short $Y." in a block of its own, because it counts a different set (cancellation payouts too) from the owed list. The manual sentence appears only when a manual payout is owed.

## Flags (all default off or safe)
| Flag | Default | Meaning |
|---|---|---|
| `HELD_PAY_FLOOR_ENABLED` | false | Off: compute and record only (`computed_only`). The one Stripe write while off is restoring a floor this module wrote. |
| `HELD_PAY_FLOOR_BASE_CENTS` | 2000 | Today's $20 minimum balance. |
| `HELD_PAY_FLOOR_LOOKAHEAD_HOURS` | 26 | Pay settling within this window is counted. |
| `HELD_PAY_FLOOR_MAX_CENTS` | 500000 | Never written above; `held_pay_floor_capped` alert. |
| `EASER_PAY_AUTO_TOPUP_ENABLED` | false | Off: no top-up is ever created; Approve bank transfer and Try again now are refused and their buttons are not shown. On: top-ups are made only while the floor is on and its latest decision is `applied`, `unchanged` or `capped` (`heldPayFloorActive`), automatically or on the owner's OK. |
| `EASER_PAY_AUTO_TOPUP_MAX_CENTS` | 100000 | Per top-up; above it the owner approves. |
| `EASER_PAY_AUTO_TOPUP_WEEKLY_MAX_CENTS` | 200000 | Rolling 7 days; above it the owner approves. |
| `EASER_PAY_AUTO_TOPUP_AFTER_HOURS` | 0 | How long a payout waits before a top-up. |
| `EASER_PAY_TOPUP_RETRY_HOURS` | 24 (minimum 1) | After Stripe refuses a top-up, the first :30 run at least this long after the refusal asks again under a new key. |

## Owner steps
1. Apply `api/migrations/141_held_pay_floor.sql` before merging. If it is missing, payouts still transfer (release-payouts falls back to the old select) and Live Ops shows "could not load Easer pay waiting in Stripe".
2. Merge with both flags off. The release fixes go live at once; the floor cron records what it would set; the Finance card shows it.
3. Read-only check on live: `stripe.balanceSettings.retrieve()` should show `schedule.interval: daily` and `minimum_balance_by_currency.usd: 2000`.
4. First yes: `HELD_PAY_FLOOR_ENABLED=true` in Vercel. Stripe's bank deposits then leave the owed Easer pay behind.
5. Second yes: `EASER_PAY_AUTO_TOPUP_ENABLED=true`. This authorizes debiting the business bank account within the caps.
6. For Luis: read `financial_reconciliation_required_at` and `financial_operation_key` on AAE-JMVJPSQXFJ before Resume. Then Resume; the toast says how much Stripe has. The :00 run marks it waiting, the :30 run moves the rest from the bank, and the first :00 run after the top-up succeeds sends $352.37 against his original charge.

## Rollback
- Floor: set `HELD_PAY_FLOOR_ENABLED=false`. The next :30 run writes the saved baseline back and records `restored`. Or Stripe Dashboard > Settings > Payouts > Minimum balance > $20. After rollback, held pay that settles goes to the bank again, and `held_pay_floor_off` says so.
- Top-ups: set `EASER_PAY_AUTO_TOPUP_ENABLED=false`. No top-up is created after that, automatically, by Approve bank transfer or by Try again now. A pending top-up can be canceled in the Dashboard with the owner's approval.
- Code: revert the PR. Migration 141 is additive; leave it in place.

## Still unverified on live
- That live accepts `balanceSettings.update` on the platform account. If refused: a `refused` row, cron `partial`, and a critical Live Ops alert naming the exact Dashboard amount.
- That the automatic payout respects a floor set by API (documented for the Dashboard setting).
- Whether this account can create live top-ups at all (none has ever been made), and the ACH timing and fee. A refusal is recorded with Stripe's reason; retained revenue still pays the Easer, later.
- The read of Stripe's top-up list (`stripe.topups.list` with `created.gte`, before any new key) has run only against the test fake, not against Stripe test or live mode. If it fails on live, no new top-up is made and the cron says so; nothing moves.
- The live error code for a short transfer (`balance_insufficient` in test). The pre-check avoids the call; any 4xx is treated as a definitive refusal.
- Whether a check constraint added by hand on live `financial_event_audit.status` refuses `'deferred'` (none in the repo; `073_AUDIT_constraints_not_in_migrations.sql` would find one).
- The Vercel cron count (35) against the plan limit: the docs say 100 on every plan.

## Where this departs from the spec, and why
- Review fixes (2026-12-19):
  - A resumed ambiguous lock (our own `payout:connect` lock from a run whose transfer got no answer) is never released into "waiting". The run checks Stripe for that transfer first and adopts it, and otherwise sends the same key; a real shortfall comes back as a definitive refusal, which checks, releases and moves the key. Releasing it would drop the key Stripe replays, and a run after the key expires would pay the Easer twice.
  - `syncTopups` closes a top-up as `not_needed` only once Stripe says `succeeded`. While Stripe says `pending` the row stays `pending`, stays open, and counts as covered, so a re-pause and resume never debits the bank twice, and Stripe's later answer is still mirrored.
  - No top-up without the floor (`heldPayFloorActive`): without it the next automatic payout can sweep the money back to the bank, and the booking would wait forever behind a `succeeded` row.
  - The Resume message promises an automatic bank transfer only when the planner would make one; over a cap or after a failed one it says the transfer needs the owner's OK in Live Ops.
  - A waiting mark is cleared by any non-funds refusal and by an unready Easer account, and every owner surface shows "waiting for Stripe funds" only when money is the one thing holding the payout.
  - The Finance card says "Kept back for Easers" only while the floor is on and Stripe's minimum balance covers the owed pay; otherwise "Easer pay owed".
- The Resume message for "short, top-up on" says "We move the rest from your bank automatically" instead of "within the hour". The top-up is created at :30 only after a :00 release run has marked the payout waiting, so a resume early in the hour waits up to about 85 minutes. "Within the hour" would not be true (Article 16).
- A "no minimum balance" baseline is stored as null and restored by unsetting it, not by writing 0.
- `fundingStatusForOwner` turns a bare Stripe code into words ("account invalid") and names the Easer's account not being ready, so no code or column name reaches the owner.
- The waiting alert is not raised for a booking that already has a top-up alert (needs OK, refused, failed), so each booking appears once in "Needs you now".
- The Payouts-tab waiting label is read with a separate, optional query in `_finance-ledger.js`, so the Easer earnings load never depends on migration 141.

## Guards
`scripts/test-held-pay-floor.mjs`, `scripts/test-release-payouts-funding-truth.mjs`, `scripts/test-easer-pay-topup.mjs`, `scripts/test-easer-pay-copy.mjs`, `scripts/test-easer-pay-select-parity.mjs` (all in `test:launch:recent`), plus `scripts/test-owner-payout-pause.mjs`, `scripts/test-self-diagnosed-failures.mjs`, `scripts/check-status-constraint-drift.mjs`. Browser: `tests/e2e/owner-payout-pause.spec.mjs`, `tests/e2e/easer-payout-hold-reason.spec.mjs`, `tests/e2e/owner-financials-console.spec.mjs`. Manual test-mode proof (not CI): `scripts/stripe-test-held-pay-floor.mjs` (refuses any key that is not `sk_test_`).
