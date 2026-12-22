# Quote and Case Agent: design and build spec

> **CORRECTION, 2026-12-19 (after this design was approved; read it before anything below).**
>
> - **Mark's case was not an unanswered lead.** Case AAE-CS-MW113CR5-84C65FF6 (Mark, Fischer, a playhouse and a dome climber, opened 2026-11-03) was followed the next day by booking AAE-WWWTOIWDQH from the same household under another first name (Bianca G.): created 2026-11-04 Central (2026-11-05 UTC), same city and ZIP, a playset and a climbing frame, completed 2026-11-14, payment captured. Checked read-only in production.
> - **Every premise built on "Mark waited 46 days" is void**: in sections A.3, A.6, B ("Unanswered cases are escalated"), C, D (activation step 1), E (LEAD-QUEUE-SLA's "why", MARK-PLAYHOUSE-LEAD), F and the Chairman's final pass. The lead queue, deadlines and alarm ladder still stand on their own: contact-form and phone requests had no response-time alarm, which is true without Mark.
> - **The household match replaces those premises. Superseded on 2026-12-20 by the section "Round 3: asymmetric household rule" below; this bullet and the next record rounds 1 and 2.** `householdMatch` and `confirmHouseholdBooking` in `api/_lead-queue.js` decide whether the household booked since the request. "Strong" (Likely booked, no alarm, one-tap close "Close as booked") needs the same email or phone; the same full name with the place or an item; the same private email domain with the place and an item; or the same family name with the same ZIP and one shared item concept, or the same city and two (surname rule v2, below). Place and items alone, or the family name alone, is only "possible": a hint that keeps the alarm. Mark's case is strong by the family-name rule (his email is his initial and the household's family name; same city; a playhouse and a dome climber against a playset and a climbing frame, two item concepts). Guard: `scripts/test-lead-queue-truth.mjs`.
> - **Surname rule v2 (review, 2026-12-19; superseded by round 3, below).** The first surname rule searched raw substrings of an email and compared a booking's surname with every word of the requester's name, so "nicole.martin" linked to the family name Cole, "edwardjones" to Ward, "jhillman" and "mark.hillman" to Hill, "amy.johnson" to John, "jamesm1987" to James, "Scott Miller" to "Linda Scott", two Property Management firms to each other, and "Junior" counted as a family name; the same family name with the city and one TV was strong, two bookings under one family name were not ambiguous, and a family-name-only hint outranked a spouse's booking at the same place for the same items. v2, one rule in `api/_lead-queue.js` (`surnameOf`, `surnameLinks`) used by `householdMatch` and `confirmHouseholdBooking` alike: (1) a surname is the last word of a person's name after a generational suffix (Jr, Sr, II, III, IV, V, Junior, Senior) is dropped, split at hyphens and apostrophes into parts of 4+ letters (the joined whole also counts), never a word such as "Customer", and a name with a business word (Management, Property, Realty, Homes, Group, LLC and others) has none; (2) names link surname to surname, never to a first name; (3) an email links when a whole word of its local part (split at every non-letter, digits included, the owner's own first name dropped) equals the surname, or when the whole local part is the owner's name in a usual shape (first+surname, initial+surname, surname+first, surname+initial, or the surname alone; only the surname alone when the owner gave no name), never a substring, and never when the surname is the other person's first name; (4) the link is strong only with the same ZIP and one shared item concept, or the same city and two; (5) two or more bookings linked to the request by the family name alone (no email, phone or full name) all drop to possible, "More than one booking shares this surname"; (6) a hint is ranked by evidence: the same place and an item, then the family name or a private domain with the place or an item, then the family name or the name alone; (7) the evidence names the family by its initial ("Surname G. in the request's email"). Read-only production check 2026-12-19 under v2: `confirmHouseholdBooking` for case AAE-CS-MW113CR5 against AAE-WWWTOIWDQH is still strong (the request's email is the initial-plus-surname shape; same city Fischer; two item concepts; one booking in the 30-day window, so no surname ambiguity).
> - **Section 9.3's question to Mark must NOT be sent.** The household booked and the job is complete. The backlog item MARK-PLAYHOUSE-LEAD from section E is absorbed by CASE-BOOKING-MATCH and is not to be acted on.
> - **Migration 145 shipped smaller than section 8.1.** Sections 5 and 6 of the 8.1 SQL (`bookings.quote_price_source`, `bookings.quote_proposal_id`, their two CHECK constraints, and the `CREATE OR REPLACE` of `prepare_hybrid_quote` with its REVOKE/GRANT) moved to PR 3's migration (147 unless that number is taken by then), with the code that writes them (CTO and Payments seats: PR 1 ships no pricing change). **Moved again, 2026-12-21:** PR 2 drafts proposals and writes no booking, so it needs no migration; PR 3, the one-tap send, is the first code that calls `prepare_hybrid_quote` with an agent price, so provenance ships there. Compare the live `prepare_hybrid_quote` with `pg_get_functiondef` before replacing it. The 8.2 rollback shrinks to the four tables. Backlog: QUOTE-PROVENANCE. The PR 1 row in section D ("The RPC gains provenance") no longer applies.
> - **PR 2 (backend) built on feat/quote-agent-drafts, 2026-12-21.** What differs from sections 7 and 8 as written: no migration (above); the retry ladder is 10 minutes, then 30, then final after the third counted failure, and a try given back by an AI outage or the day's budget waits 2 hours without counting; the model's risk view raises a level one step at most; a text price request from a number we have no record of opens a phone lead (`source_ref` `sms:<conversation>`); the research loop allows 10 turns; and only the quote agent, intake triage, AI assist and case reviews record spend in `ai_runs` (the other six model callers are backlog AI-RUNS-COVERAGE). Nothing in PR 2 sends to a customer or an Easer.
> - **PR 2 (owner surfaces) built on the same branch, 2026-12-21; PR 2 is complete there, not yet merged or deployed.** What it adds to section 6: the proposal card (`owner/assets/quote-agent.js`), opened from "Review draft" on the Leads board and mounted under a case in Cases, shows only the server's view (today's price from `previewProposal`, lines, tax, total, Easer pay, what we keep, scope, crew and time, questions, product facts, market prices, sources as links, confidence and reasons, the risk check, the run's cost and model, earlier drafts). Actions are Dismiss (a reason; refused when the draft changed since the card was read), Re-run, "Use this price" on a booking quote (opens the existing quote window filled with the server's total and lines; the browser's own tax split is skipped on that path; quote-approve still decides the money) and "Use this reply" on a case (fills the case's update box). Both send only through the paths that already exist, by the owner's hand. The agent panel above the board shows On, Off, Paused or Unknown, web research, today's spend against the daily cap, the last run in plain words, Pause and Resume, open drafts by status, and AI runs today and this month. Added beyond section 6: **Spam and Scam** on a held or flagged contact-form or phone request (`markLeadVerdict`: compare-and-set of the risk check's verdict, level block, the case closed with no message to the sender; after Scam the board offers the sender block, which stays in Cases). Flags, all as shipped in the backend: `QUOTE_AGENT_ENABLED` (off unless `true`), `QUOTE_AGENT_WEB_RESEARCH` (on unless `false`), `QUOTE_AGENT_MAX_LEADS_PER_RUN` (2), `QUOTE_AGENT_BACKFILL_DAYS` (60), `QUOTE_AGENT_RUN_CAP_CENTS` (150), `QUOTE_AGENT_DAILY_BUDGET_CENTS` (500), `INTAKE_RISK_ENABLED`, `INTAKE_RISK_MODEL_VIEW`; `QUOTE_AGENT_AUTOSEND_ENABLED` is read and does nothing until PR 5. Cron: its own function, `api/cron/quote-agent.js`, every 5 minutes at minute 2 (`2-59/5 * * * *`, `maxDuration` 300, the 36th cron), not folded into ai-assist, so a long research run never delays message replies and each job has its own budget and log. AI prices: `PRICE_TABLE_VERSION` `2026-11` in `api/_ai-cost.js`, stored on every `ai_runs` row. Quote provenance (`quote_price_source`, `quote_proposal_id`) is PR 3, with the one-tap send (backlog QUOTE-PROVENANCE). Still no migration in PR 2.
> - Customer names in this copy are first name and last initial; no customer email address or phone number is recorded here. Paths under the session scratchpad listed at the end were working files and may no longer exist.

## Round 3: asymmetric household rule (Chairman, 2026-12-20)

**Why.** Two review rounds on the household match found the same failure each time: a fuzzy route that could silence a real customer. In round 1 a stranger who booked a TV mount in the same ZIP put a real request in Likely booked and stopped its alarm. In round 2 the family-name rule read email substrings and given names as surnames, linked two firms to each other, and missed accents, suffixes, particles, two-word family names and brokerage domains. Each fix closed one hole and the next review found another. The two errors are not the same size: silencing a real customer loses a booking and their trust, while a false hint costs the owner one tap. So the rule is asymmetric: almost nothing may silence a request, and anything may suggest.

**The decision.**
1. **One route silences a request** (Likely booked: no deadline, no alarm, the one-tap close offered as the default). All three must hold:
   - **Exact identity.** The email is identical after trimming and lowercasing (for gmail.com and googlemail.com only, dots and a +tag are dropped as well), never the research tools' fuzzy match; or the phone is identical as E.164 digits, 10 or more.
   - **The same kind of job.** The request's service categories are all in the booking's when both sides have one; otherwise at least one item head concept is shared. Each item contributes one head concept, read from the request's item and project fields and the customer's own words, never from our intake template lines, the caller, email or address lines, or a sign-off.
   - **The timing.** The booking is not cancelled, declined or refunded, and was created no more than 30 days before and no more than 30 days after the request (narrowed by round 4, below: at or after the request, confirmed, and nothing that says it is someone else).
2. **Every other link is a hint**: the same email or phone for another job, the same full name, the family name, a private email domain, or the same place and items. The request stays in its lane, keeps its deadline and still pages. The board card, the ops-alert row, the daily summary and the started-quote email show the same line, "Already booked? AAE-..., H. family, same city Fischer, same items", and the card offers "Already booked, close". Ranking decides which hint shows first: exact; the same email or phone; a person link with the place and an item; the place and an item; a person link with the place or an item; a person link alone.
3. **The close re-checks on the server.** `confirmHouseholdBooking` accepts the owner's close for the exact match or any hint, refuses a ref the queue does not link, and the note and the `linkage_updated` event say which it was (`matchKind`).
4. **Automation waits on any link.** `householdHoldsAutomation(match)` is true while any link exists. PR 1 sends no automatic reply or quote on a lead: the contact-form acknowledgement is a receipt that goes to every sender (owner decision, backlog HELD-SENDER-ACKNOWLEDGEMENT), AI assist sends automatically only on booking messages and texts (`maybeAutoSend` in `api/_ai-assist-runner.js`), never on a case, and an AI case close sends nothing. So the predicate is exported, shipped on every lead as `automationHeld`, and tested; PR 2's automatic replies and quotes must wait on it.
5. **Hints stay accurate.**
   - Accents fold everywhere a name is keyed, the full name included.
   - Suffixes (Jr, Sr, II to V, 2nd to 4th, Junior, Senior, MD, PhD, DDS, Esq) and business words drop from the full name.
   - Particles (de, del, de la, della, van, von, da, dos, du, le, la, st, saint) join, so the spaced and joined forms match.
   - Both words of a two-word Hispanic family name count.
   - Only role words are not surnames. "Guest" counts only as a whole name and "Family" only alone; "<Surname> Family" is the surname; House, Sales and Home are surnames.
   - Someone who gave a full name has no other family read from their email, so no given, middle or spouse name becomes a surname.
   - The place is the stated City and ZIP. A city in free text counts only when none is stated, and never from the caller, email, address or sign-off lines, an email address, a street ("Austin Street") or the requester's own name ("Austin Reed"). ZIP+4 is the ZIP.
   - Brokerage, franchise and apartment-company domains (`SHARED_EMAIL_DOMAINS`: kw.com, compass.com, greystar.com and the rest) are shared, like public mailboxes.

**What it supersedes.** The "strong" and "possible" split and surname rule v2's strong conditions, in the two correction bullets above. Mark's request is now a hint, the household's booking ranked first ("Already booked? AAE-WWWTOIWDQH, G. family, same city Fischer, same items"), and it pages until the owner closes it. It is already resolved in production. Read-only production check, 2026-12-20, under this rule: Mark's request (on an in-memory copy marked open) links first to AAE-WWWTOIWDQH as a hint, not a silence, the board keeps it in Needs you and paging, and `confirmHouseholdBooking` accepts the owner's close; of the two open real leads in production, none is in Likely booked and none carries an exact match outside it.

**Guards.**
- `scripts/test-lead-queue-truth.mjs`:
  - every counter-example from both review rounds stays in its lane and pages;
  - Mark-shaped requests get the right hint first, and the owner's close is accepted;
  - exact identity with the same job silences, and with another job does not;
  - gmail.com against mail.com is two people;
  - across every fixture (114 on 2026-12-20), the board lane, `householdMatch`, `confirmHouseholdBooking` and the automation hold agree.
- `tests/e2e/owner-lead-queue.spec.mjs` draws it in a browser.
- Each rule part was broken once on 2026-12-20 (51 mutations of `api/_lead-queue.js` and its readers: the exact email and phone keys, the job check, the categories, the timing, every widened silence, the lane, the alarm, the close, the automation hold, each name, place and item rule, the shared domains, the ranking, each reader's hint line, and after the rebase on PR #557 the unfinished-booking source, its clock, its daily listing, its read, its email table and our "Asked to wait" prefix, the shared link count and the quote reply-time copy) and a test failed every time.

**What would change it.** If hints page so often that the owner starts ignoring the ladder, narrow what earns a hint (for example, the family name only with the place). Never widen what silences.

**Unfinished bookings join the queue (rebased on PR #557, 2026-12-20).** Main now saves a customer the booking page asked to wait as a lead (`market_requests` source booking_wait, `api/booking/_wait-lead.js`). The queue owns that membership too: `LEAD_SOURCES.BOOKING_WAIT` ("Unfinished booking") is read with started quotes, after the same two quiet hours, with no reply clock (alarm channel `daily_started_quote`), and the daily started-quote email lists it in its own table from the queue's `startedQuotesToTell`, so the cron no longer reads `market_requests` itself. The household rule is unchanged: the same phone or email booking the same service silences it; anything else is a hint. Our prefix "Asked to wait at ..." is never read as an item.

**Known edge, resolved by round 4 (backlog LEAD-EXACT-PRIOR-BOOKING).** The exact route counted a booking made up to 30 days before the request, so the same customer writing again about a job they already booked sat in Likely booked with no alarm. Round 4 limits the exact route to bookings made at or after the request.

## Round 4: what the exact route may not silence (review, 2026-12-20)

**Why.** Reviewers reproduced 13 findings against the round-3 commit. Each P0 and P1 was a request the exact route silenced while the customer still needed an answer: a TV to mount over a bed frame they had booked, a damage complaint about a job done last week, an unfinished booking from a past customer, a phone request from a placeholder number, a leasing office's request about another property. The Chairman's rule stands (silencing a real customer loses a booking; a false hint costs one tap), so every fix below only narrows what silences.

**The decision.** The exact route now needs all of these; any one missing makes the link a hint, and the evidence says which ("Not counted as booked: ..."):
1. **The job, read from the head of each phrase.** A word that places the thing beside something else ends the phrase (above, over, under, below, behind, beside, next, across, between, beneath, onto, against, underneath, atop), so "a TV over the bed" asks for a TV. When the request has no service category, a shared item proves the job only if the catalog files it under one kind of job, the booking's (`catalogConceptCategories`, `conceptProvesJob`). TV, shelf, bed and bike, and every head the catalog files under more than one kind of job (desk, chair, table, cabinet, rack and others), never prove it alone. A headboard is no longer read as a bed. If the catalog cannot be read, no shared item proves a job.
2. **A booking made at or after the request.** One made before it is a hint, "booked before this request": the request may be about that job.
3. **A confirmed booking**: confirmed, on the way, arrived, in progress or completed. An open custom quote, or a booking still waiting to be confirmed, is a hint.
4. **Nothing that says it is someone else**: the request's stated City or ZIP (or a Texas city its words name) is not another place than the booking's; the two full names do not differ; the email or phone is not on bookings under more than one name; a placeholder phone (one digit repeated, the 555 area code, counted digits, an area code or exchange starting with 0 or 1) is no phone at all.
5. **They have not written since the booking.** A customer who wrote again after it asked something it does not answer. When their messages could not be read, no booking silences the request, and the owner's close reads the same messages, so the note and the board agree.

Also in this round:
- A booking quote now shows the same customer's later booking as a hint (never another family's booking at the same place), so `automationHeld` is true while they may have booked it another way. It is never silenced.
- A link that covers the job ranks above the same customer's booking for another job (Mark-shaped: the household's playset booking first, not his own TV booking).
- Names on cards and alerts are first name and last initial from the parsed name: "Hartwell Family" is "H. family", "Smith, John" is "John S.", titles and suffixes drop. A booking row in the ops alert is named the same way.
- A silenced started quote or unfinished booking has no case to close: its step reads "No reply needed. Nothing to close.", and the daily email says "nothing to close" on that row instead of "close them on the Leads board". A server-checked way to take those off the board is backlog MARKET-REQUEST-CLOSE.
- The AI close path: `verifyCaseClose` refuses booking_resolved for a request for work that is not linked to a booking, and refuses booking_resolved or duplicate while a booking may cover the case; `bookingMatchesCasePerson` uses the exact email and phone keys (pat.q@mail.com no longer closes on pat.q@gmail.com's booking, and a near-miss address is named for the owner instead); an unlinked case is a duplicate only of an earlier case that is still open.

**Guards.** `scripts/test-lead-queue-truth.mjs` section (f) holds every reproduced case; `scripts/test-case-close-proof.mjs` and `scripts/test-ai-research-agent.mjs` hold the AI close path. Each new rule part was broken once and a test failed (the list is in the PR description).

**Request:** the owner's request of 2026-12-19 covers the NordicTrack X16, and asks for "an actual real agent that is able to do research and provide the best quote to AssembleAtEase standard ... detect scam, spam or fake requests".

**Seats:** CEO, COO, CTO, CPO, VP Ops, VP Finance, General Counsel, Head of Trust & Safety and Head of Data & AI, then the Chairman.

**How this was checked:**
- **Code:** read at origin/main 3feb101f with `git show`. No repo file was edited.
- **Production:** read only, with the service key. Nothing was written, and no email, text or Stripe call was made.
- **Live site:** the public catalog file and the live /book page source were fetched read-only.
- **Web research:** done 2026-12-19 by the research investigators. Sources are cited where they are used.
- **Unchecked items:** anything not checked is marked UNVERIFIED.
- **Paths:** repo paths are relative to C:/Users/tgbiz/Handyman-marketplace.

---

## A. Straight answers

### 1. Why you don't have this agent
Three gaps, all verified in code:
- **The AI assist cannot price or research the web.** The AI assist (`api/_ai-assist.js`, `api/_ai-agent.js`, `api/_ai-assist-runner.js`) reads cases, but:
  - The HARD_STOP word list and `draftProblems` (which rejects `$`) bar it from prices.
  - It has no web tool; its research tools read only our own database.
  - When a lead goes unanswered, it writes internal notes and nothing else.
- **Leads arrive three ways, and only one way has an alarm.**
  - Quote bookings get the 60-minute ops alert, by email (`api/cron/ops-alert.js`).
  - Contact-form and phone requests become cases with no response-time alarm.
  - Started quotes get a daily email.
- **The design exists on paper but was never built.** The "AI quote advisor" is specified in docs/business-rules/pricing-model-v1.md section 7, and section 10 marks it as not built. It is backlog P1 PRICING-AI-QUOTE-ADVISOR (business-artifacts/backlog.md line 556).

### 2. The X16 request was answered, but by hand
- **Request:** Josh B. used the contact form at 5:40 PM CT on Dec 10 (case AAE-CS-MXI7A6L6-F6ADAA34).
- **Reply:** at 6:30 PM CT a reply from your signed-in dashboard quoted "$299 plus sales tax ($323.66 total)". It was delivered.
- **Who sent it:** the session transcript the investigators read shows a Claude Code session you directed researched, typed and sent that reply ("YOU DO RESARCH FINES DECENT PRICE AND SEND QUOTE"). The case record shows only "Owner". So he did get an answer. What you lack is a standing agent.
- **The total was typed, not server-priced:**
  - $299 plus 8.25% tax is $323.67.
  - The X16 catalog line added that evening checks out at **$329.08** live, because the $5 service-call fee is added.
- **It added a step:** the reply sent him into the two-step custom-quote flow.
- **He has not booked.** There are 0 bookings under his email, and no booking since Dec 10 mentions an X16 (verified).

### 3. The real miss is Mark
- **Case:** AAE-CS-MW113CR5-84C65FF6, from Fischer, TX. He asked about a small playhouse and a dome climber for a 2-year-old on Nov 3 at 12:35 PM CT.
- **No reply in 46 days.**
- **AI reviews:** the AI reviewed the case 8 times (Nov 26 to Dec 16). Each time it kept the case open and wrote internal notes only.
- **The dashboard opened it at least twice without a reply.** The draft history shows:
  - an open-triggered draft on Nov 27, when the case was already too old for the cron to draft;
  - a "New suggestion" on Dec 3.
  - Who opened it is UNVERIFIED.
- **Broken promise:** the contact page says replies come "usually within one business day".

### 4. Speed matters, but it is not enough
Real quote requests since Sep 19, tests excluded (verified):

| Outcome | Count | Detail |
|---|---|---|
| Requests | 7 | |
| Priced | 5 | Time to price: 0.6, 0.6, 1.4, 27.1 and 31.2 hours |
| Approved | 1 | Brenda L., AAE-QOFHQEHYB9, $378; later cancelled |
| Declined after pricing | 4 | $849, $899, $1,895, $650 |
| Never priced | 2 | One out of scope; one "found someone else" while waiting |
| Completed jobs | 0 | |

- The two slowest quotes were declined, and so were the two fastest.
- So every proposal must carry a cited market price range, and win rate is tracked by speed and by price position.

### 5. What to build
One system with two halves, both extending what already exists:
- **Case and lead half** (no AI needed):
  - one server-decided queue of every request;
  - a response deadline on each request;
  - a spam/scam score computed in code;
  - an alarm ladder.
- **Quote half:**
  - web research on the item;
  - recommended catalog lines, or hours and crew;
  - server pricing;
  - a one-tap "Send" for you;
  - automatic sending that is earned later behind a gate enforced in code.
- Everything is flag-gated, with migration 145.

### 6. What to do today, before any code (section 9)
- Send Josh a one-step booking link at **$296.71**. His first-booking 10% is applied, and the total is below the $323.66 he was promised.
- Send Mark one question.
- Both texts are ready for your approval.

---

## B. Current state (verified)

| Area | Result | Evidence |
|---|---|---|
| A booking quote request reaches the owner | PASS | Owner email at submit. ops-alert sends a HIGH email after 60 min and repeats every 6 h. Live Ops has a "quote needs pricing" group. |
| A contact-form or phone quote reaches a quote path | FAIL | It becomes a case with no ZIP, date or booking, and nothing converts it. |
| Unanswered cases are escalated | FAIL | Mark waited 46 days. 8 AI reviews produced internal notes only. ops-alert ignores cases. |
| Product research | FAIL | No web tool exists in api/. The X16 research was a one-off session. |
| Quote totals come from the server | FAIL | The Dec 10 total was typed. The owner modal prefill does browser tax math without the $5 fee (owner/index.html `quoteItemTotals`). Owner-typed quotes get their subtotal by dividing by 1.0825, and no source is recorded (api/owner/quote-approve.js). |
| Spam/scam detection | WARNING | The booking quote path has a honeypot, an 8-second timing check and link checks. The contact form has none of these. The AI "spam" close reason counts as proven for every unlinked contact-form case (`caseCloseCandidate`), and `verifyCaseClose` passes it through. Josh's reviews carried the proven reason "spam". |
| Pitch volume | WARNING | 10 of 13 contact-form cases since Oct 20 were sales pitches: AutoMaxRevenue 6, Hey Lending 2, FleetTix 1, Bidsembly 1. The repeat sender was blocked by hand on Dec 18, after 6 cases. |
| AI outage visibility | FAIL | From Dec 6 6:50 PM to Dec 7 4:10 PM CT, 257 ai-assist runs failed with "credit balance is too low". ai-assist has no owner alert (partner-outreach has one). |
| Research loop on Opus 5.5 | WARNING | `api/_ai-agent.js` line 67 forces `tool_choice` on the last turn, and Opus 5.5 returns a 400 for that. It is latent: 0 hits in 30 days of cron_log. |
| Customer status while a quote is unpriced | FAIL | `api/booking/_customer-status.js` shows "Booking received / We will confirm your appointment shortly." |
| AI cost visibility | FAIL | API usage is not recorded, and there is no budget. |
| AI date handling | WARNING | The Dec 18 note on Josh's case says the owner replied "2026-12-11" (a UTC date) and cites "activity dated 2026-12-16". There is no such event. |

---

## C. Board positions

- **CEO.** Silence and speed lost these customers, not a lack of intelligence:
  - Mark waited 46 days.
  - Jeff I. (AAE-9BOAMQQDNS) went elsewhere while his quote was unpriced.
  - The two slowest priced quotes were declined.
  - Turn on the deadline machinery first, because it needs no model.
- **COO.** Your job becomes one tap: Send, Edit, Release or Spam.
  - Research, scope, crew, Easer notes and the follow-up clock are prepared for you.
  - Nothing depends on remembering.
  - An AI outage must never silence the alarms.
- **CTO.** Extend, don't fork. Reuse:
  - the same research loop (`researchAndDecide`);
  - the same claim/idempotency pattern;
  - the same quote lifecycle (`prepare_hybrid_quote`);
  - the same block list.
  - Add new tables only for risk, proposals, AI runs and the pause switches.
  - Fix the forced-`tool_choice` 400 first. Web research makes runs longer, so they will reach the last turn.
  - Position: run the quote pass inside the existing ai-assist cron. *(Overruled by the Chairman.)*
- **CPO.** The customer gets either a price they can act on in one step, or at most two questions. No "we're working on it" messages: the acknowledgement already went out at submit.
- **VP Ops.** Crew size, scope and heavy-item notes must travel from the proposal to the booking and to the Easer's job screen. An Easer must never find out on site that the quote promised a carry-in.
- **VP Finance.**
  - Prices come from the server only.
  - Agent labor drafts use the flat 30% fee.
  - Profit floor: $25. Crew floor: $45 per person-hour.
  - For the X16: send the catalog price without the promo ($329.08), with a one-line explanation of the $5.42. *(Overruled.)*
- **General Counsel.**
  - No product claims to customers without a manufacturer source.
  - No personal data in web searches.
  - No automatic blocks.
  - Replies are transactional email to the requester only.
  - No texts or calls to numbers found in free text.
  - The acknowledgement copy must stay true once anything sends automatically.
  - Add one Privacy Notice sentence.
- **Head of Trust & Safety.**
  - Code signals come first. The model comes second and can only escalate.
  - A hold never drops a request.
  - "Block" exists only after you say so.
  - The problem we actually see is human sales pitches, not bots. So velocity and pitch signals matter more than a captcha.
- **Head of Data & AI.**
  - Measure: time to first answer, deadline hit rate, unchanged-send rate, win rate by speed and price position, estimated vs actual on-site time, and cost per lead.
  - Use one model, `claude-opus-5-5`, for every step. A cheaper sub-step model would save under $1 a month at this volume and add a second behavior to evaluate.
  - Ban date arithmetic by the model.

---

## 1. Trigger and coverage

**Sources and how each one enters the queue:**

| Source | Where it lands today | Joins the lead queue |
|---|---|---|
| Booking quote request (/book "Custom Quote", "Request a custom quote", or `customQuote` catalog items) | `bookings`, status pending + payment not_required/card (`isQuoteAwaitingPrice`) | At insert |
| Started quote (email typed, not submitted) | `market_requests` with source quote_started (8 rows ever) | At insert. Listed for you; never contacted automatically. |
| Unfinished booking (asked to wait while booking, PR #557) | `market_requests` with source booking_wait | After two quiet hours, like a started quote. Listed for you; never contacted automatically. |
| Contact form | `operations_cases`, source contact_form | At insert. Triage decides intent. |
| Phone (Telnyx assistant, topic custom_quote/new_service) | `operations_cases`, source system, with structured details | At insert |
| A text or booking message asking for a price | AI assist stops on price words and leaves a draft | AI assist opens a case (source system, topic custom_quote) |
| A customer's email reply to a case | The support inbox; invisible to cases | A case-inbox cron threads it into the case by case ref (flag; needs mailbox access) |

**The queue is computed, not stored.**
- `api/_lead-queue.js` `buildLeadQueue(sb)` derives membership, state, next actor and deadline from the source tables every time.
- Everything else imports it: Live Ops, ops-alert, the daily summary, quote-lead-alert and the agent sweep. So they cannot disagree (Articles 1-3).
- Owner tests (`is_test_booking`) and owner-opened cases are excluded.

**Pickup:** a new cron, `api/cron/quote-agent.js`, runs every 5 minutes, staggered 2 minutes after ai-assist. Each run:
1. Computes a code-only risk assessment for every lead that doesn't have a current one. This costs nothing.
2. Triages intent for new cases (model, effort low).
3. Researches and proposes for up to 2 quote leads, oldest deadline first. It claims each lead by inserting a pending proposal; a 23505 unique violation means another run already has it.
4. Sends scheduled automatic sends whose grace window has ended (only when automatic sending is on).
5. Reconciles proposals against what was actually sent.

**The sweep catches anything missed.**
- Membership is recomputed every run, so a lead the agent never saw is picked up on the first run after activation. That covers the X16 and Mark.
- `QUOTE_AGENT_BACKFILL_DAYS=60` covers Mark (46 days old).

**Response deadline (SLA):**
- **"Answer"** means the first message the customer can see after intake: a quote email, a case update with a price or questions, or a decline.
- **Due:** one business day, via `api/_business-hours.js`. The default `SUPPORT_HOURS` is Mon-Sat 8 AM-6 PM CT; that is your call.
- **Alarm ladder** (ops-alert, email; it works even when the agent is down):
  - at 60 min unanswered (today's booking-quote rule, extended to cases and phone leads);
  - at 75% of the deadline ("Reply due by 3:00 PM");
  - at breach ("Reply overdue");
  - then every 6 h (the existing dedup).
- **Held leads do not page you.** A hold with no hard signal turns into "review" after 24 h, so a false positive cannot sit forever.
- **An unanswered lead is never closed automatically.** `stale_lead` requires that our last message the customer could see is 21 days old, with no reply from them.

**Agent health:**
- Live Ops shows the last successful run.
- No successful run for 30 min while the agent is enabled: you get an alert.
- AI credit or auth failure: one owner email per 6 h. This is a shared helper extracted from partner-outreach and also wired into ai-assist, which closes the Dec 6-7 gap.

---

## 2. Research

### Tools
- **Anthropic server tools:**
  - `web_search_20260318`: `max_uses` 5; `user_location` set to the lead's hub city, US; `blocked_domains: ['assembleatease.com']` so we never cite ourselves as market evidence.
  - `web_fetch_20260318`: `max_uses` 6; `citations` enabled; `max_content_tokens` 12000.
  - Web fetch only opens URLs that already appear in the conversation (in the customer's text or in search results).
- **Our read-only tools** (extend `RESEARCH_TOOLS` in `api/_ai-research.js`):
  - existing: `find_person`, `get_booking`, `get_case`, `get_texts`;
  - new: `match_catalog` wraps `_mcp-tools.js` catalog search, so a known item maps to an exact catalog line;
  - new: `price_preview` wraps `priceQuoteDraft`, so the model sees server numbers while it judges;
  - new: `lead_history` returns this sender's earlier requests and owner verdicts, without email or phone.
- **Decision tool:** `submit_quote_proposal`, with `strict: true` and **no price fields**.

### Facts the agent must establish
- **Identity:** brand, model and SKU. Ask if ambiguous: "X16" is both a treadmill (NTL29225) and an elliptical (NTEL71625).
- **Packaging:** boxed weight and box count.
- **Assembled unit:** weight and footprint.
- **Crew size,** according to the manual.
- **Assembly time,** from the manual or a timed review.
- **Access:** stairs, crate, pallet.
- **Power or anchoring needs.**
- **Market prices** for the same or a comparable job.

### Code checks the citations
- Every URL in `product_facts` and `market_anchors` must appear in this run's `web_search_tool_result` or `web_fetch_tool_result` blocks. Otherwise the fact is dropped and confidence falls.
- A market price read from a fetched page is checked for that price string in the fetched text.
- A price seen only in a search result is marked "search result, not opened".
- Every fact carries `estimate: true|false`, and your screen shows an "Estimate" tag on it.

### What customer text may say
Customer text carries only scope, price, a booking link and at most two questions. It never includes product facts (power, weight, ceiling height) unless a manufacturer source was retrieved and you approve the wording.

### Privacy
- The model receives:
  - the first name;
  - the request text, with phone numbers, emails and street addresses removed by code (Mark's message body contains his phone number);
  - city and ZIP;
  - our own records.
- Search queries are logged in `ai_runs.search_queries` and checked for the customer's name, email, phone or street. A match flags the run and emails you.

### Dates
Research tools return times already formatted in America/Chicago, with "days ago" computed by code. The prompt forbids date arithmetic.

---

## 3. Pricing

### The AssembleAtEase standard, as rules the code applies
These come from pricing-model-v1 sections 4, 5 and 7 and your crew ruling.
1. **Catalog first.** If the item maps to a catalog line, that line is the price, and the customer can book it directly.
2. **Off-catalog work:** the model proposes hours (0.5-24, half-hour steps), crew (1-4) and scope. Code sets the rate and prices it:
   - Rate: default $55 per person-hour, clamped to the $45-$65 guidance band.
   - Priced with `customerQuoteForEarnings` at the **flat 30%** fee.
   - Not the stepped schedule: without a selected Easer offer, `prepare_hybrid_quote` nulls the offer fee and dispatch pays 70%. Stepped pricing would pay the Easer less than the estimate.
3. **Two-person jobs pay two people.**
   - Easer pay ÷ (crew × high-end hours) must be at least $45 per person-hour.
   - Otherwise the proposal is flagged "under-priced for crew".
   - Your ruling: "If a job requires 2 people then the cost of the job is not enough. The owner will not take a loss."
4. **Profit floor:** contribution (platform fee minus estimated card fee) of at least $25 (`QUOTE_MIN_CONTRIBUTION_CENTS`).
5. **Premium-but-fair:**
   - At or above the median of comparable cited market prices.
   - No more than 15% above the highest comparable price.
   - Otherwise flagged; flagged proposals are never sent automatically.
6. **Tools only:** scope never promises hardware, mounts, anchors or parts.
7. **Promotions:** if the site's first-booking promo is on and the sender has no bookings under that email, the stated price includes it. The price we state must equal what checkout charges.

### The pricer
**`api/booking/_quote-draft.js` `priceQuoteDraft({ zip, catalogLines, labor, promo, env })`** is pure and server-only:
- **Catalog lines:** `calculateBookingPricing`. Exact names are required, and an unknown name is rejected. Gives the taxable subtotal, including the $5 service-call fee and any multi-service discount.
- **Labor:** earnings = hours × crew × rate, then `customerQuoteForEarnings(earnings, { feePct: getPlatformFeePct(false) })`.
- **Promo:** `applyPromotionToPricing` on the catalog part only. Labor is excluded, because promos never apply to quote requests.
- **Totals:** tax = round(subtotal × `SALES_TAX_RATE`), then the total.
- **Splits:** Easer pay via `computeBookingSplit`; card fee via `estimateStripeFeeCents`; contribution; per-person-hour pay; profit-floor check; total capped at $25,000.
- **Returns:** `pricing_version` and `catalog_hash`.

**The model never states a price:**
- The decision tool has no price fields.
- The customer message uses `{total}` and `{book_link}` placeholders, which code fills from the priced snapshot.
- `quoteMessageProblems` rejects any `$`, digits next to currency words, links, phones, emails, emoji, AI-talk, words on the customer-language list (`api/_customer-language.js`), and sentences that justify a rule.

### Confidence
Code takes the lowest of these levels and the model's own rating:

| Level | Requires |
|---|---|
| high | Either an exact catalog line, or labor with at least two agreeing sources for time and weight. Also: the item is unambiguous, every fact that decides the price is known (Texas ZIP, floor or stairs), the price is inside the market range, and risk is normal. |
| medium | The item is identified, with one unknown (for example stairs) that the message names as something that changes the price. |
| low | The item is ambiguous or a deciding fact is missing. Outcome: `needs_info`, with at most 2 questions. |

### One-tap send
- **Booking source:**
  - "Send at $X" posts `{ bookingId, proposalId, proposalUpdatedAt, date, time }` to api/owner/quote-approve.js. **No amount is sent from the browser.**
  - The server re-prices the stored lines with the live catalog. If the total changed, it returns 409 "Price changed since the draft; refresh".
  - It passes the draft's exact subtotal and tax (no division) and the provenance to `prepare_hybrid_quote`. The RPC locks the proposal and marks it sent in the same transaction (migration 145).
  - If you edit the amount, today's owner-typed path still runs. It is recorded as `owner_typed` with the proposal id, and the proposal becomes `edited_sent`.
- **Case source:**
  - "Send reply" posts `{ proposalId, updatedAt }` to api/owner/quote-agent.js.
  - The server renders the message, with price and link filled by code.
  - It posts the case public update through the existing case-update function.
  - It moves the case to waiting_customer. An open case goes through acknowledged first, because open cannot go straight to waiting_customer.
  - It marks the proposal sent.
  - If you edit the text and it contains a dollar amount that differs from the server total, the screen warns you before sending.
- **One-step booking for contact-form leads:**
  - **Catalog-only proposals** use the existing cart link `/book?add=<service>|<item>|<qty>&promo=<code>`. It is live, documented in the /book source, and server-priced at checkout.
  - **Proposals with labor** use a single-use `/book?proposal=<token>` link (`QUOTE_PROPOSAL_LINKS_ENABLED`). This changes the booking path, so it needs Article 10 authorization.
  - **Until then,** a labor proposal asks the customer to submit the custom-quote form. When the matching quote booking arrives (same email, open proposal, same scope), the agent issues the price you already approved (`QUOTE_AGENT_HONOR_APPROVED_PRICE`).

### Automatic sending
It is off. It needs `QUOTE_AGENT_AUTOSEND_ENABLED`, your dashboard switch **and** a gate in code that flags cannot bypass. Every condition must hold:
- **Track record:** at least 20 agent proposals sent by you, at least 90% of them unchanged (pricing-model section 7), measured from `ai_quote_proposals`.
- **Confidence and risk:** confidence high; risk normal.
- **Price:** total at most $500.
- **Basis:** catalog lines only, or labor with a selected Easer price.
- **Market, profit and crew:** price inside the market range; profit floor met; crew floor met.
- **Volume:** at most 5 automatic sends a day, and one per customer.
- **Copy:** the acknowledgement copy no longer says "A real person checks your notes".
- **Grace window:** 30 minutes. You get "Sends at 6:10 PM unless you stop it", and you can stop or edit it.

Replies that only ask questions (no price) have a lower gate: 10 question replies sent unchanged (`QUOTE_AGENT_AUTOSEND_QUESTIONS`).

---

## 4. Trust & Safety

### Hard signals
Any one of these means at least "hold". None of them alone means "block".

| Code | Check |
|---|---|
| `honeypot_filled` | The decoy field has a value: on booking quotes and quote-lead (existing), and on the contact form (new). |
| `bot_speed` | Submitted under 8 s (booking quote, existing) or under 3 s (contact form, new). |
| `payment_redirect` | Mentions of overpaying, refunding the difference, cashier's checks, money orders, gift cards, wire transfers, Zelle, Cash App, Venmo, crypto or Western Union. |
| `third_party_payer` | Someone else paying, for example "my assistant / secretary / husband / company / client will pay", or "pay you by check". |
| `off_platform_ask` | Asks for our pro's personal phone, email or bank, or asks to pay the pro directly. |
| `contact_blocked` | The sender is on your block list. The case path already silences these; bookings are deliberately not gated. |

### Soft signals
Points add up: 30 or more means review, 60 or more means hold. These are the v1 weights, to be validated against the 13 real contact-form texts and the 7 real quote requests as masked test fixtures.

| Code | Check | Points |
|---|---|---|
| `sales_pitch` | Talk of SEO, leads, rankings, marketing services, funding, loans, lending, "book a call" or partnerships, with no service named | 35 |
| `repeat_sender` | 2 or more earlier requests from the same email or domain in 14 days (45 points at 3 or more) | 30 |
| `duplicate_text` | Same normalized text as another request in 30 days | 30 |
| `disposable_email` | Domain is on the disposable-email list (`isDisposableEmail` moves from `_waitlist-core.js` to a shared `api/_email-quality.js`) | 25 |
| `no_mx` | Email domain has no MX record. 1.5 s DNS timeout; on timeout the check is skipped. | 15 |
| `links_2plus` | 2 or more links. One product link is evidence, not spam: Lyndi G. pasted a playset URL. | 20 |
| `link_in_name` | A link in the name field (existing) | 40 |
| `gibberish_name` | A keyboard-mash name | 20 |
| `zip_mismatch` | A ZIP outside Texas, or a ZIP and city that disagree | 15 |
| `past_date` | The requested date has already passed | 10 |
| `ai_instructions` | Text aimed at an AI ("ignore previous instructions") | 20 |
| `owner_legit_before` | You marked this sender as legitimate before | −40 |

**Not signals, by design:**
- **Writing style, or "sounds AI-written".** Detectors are unreliable: OpenAI withdrew its classifier in July 2023 at 26% recall and 9% false positives. Customers legitimately use AI to write requests.
- **Google Voice numbers.**
- **Personal email domains.**

**The model's view is second.** Triage returns a verdict (legit, unclear, spam or scam) with quoted phrases. It can raise the level one step (normal to review, or review to hold). It can never lower a level, and it can never set "block".

**Payment phrases:** a parity test keeps every payment-redirect phrase in `_intake-risk.js` matched by AI assist's HARD_STOP. This avoids refactoring HARD_STOP (Article 9) while preventing drift.

### What happens at each level

| Level | Agent | Customer | Owner |
|---|---|---|---|
| normal | Researches and proposes; eligible for automatic sending | Normal flow | "Quote ready" email |
| review | Researches and proposes; never sends automatically | Normal flow, after your tap | Card shows "Check before sending" with the signals |
| hold | No research spend, no reply | Nothing beyond the acknowledgement they already got | Listed under Held in Live Ops and in the daily summary; no immediate email. Soft-only holds move to review after 24 h. |
| block | Nothing | Nothing (as today: blocked senders get a silent success) | Only reachable through your verdict or your block list. A database CHECK enforces it. |

### False positives
- **"Real customer" button:** releases the lead, re-runs the agent at once and records your `legit` verdict. Future requests from that sender start at −40.
- **Late releases:** if the deadline has passed, the reply opens with "Sorry for the slow reply."
- **Spam:** closes the case.
- **Scam:** closes the case and offers a block through the existing contact-block API. Public email providers can only be blocked as single addresses; the existing `PUBLIC_EMAIL_PROVIDERS` guard enforces this. The agent can never write to `contact_blocks`.
- **Weekly review:** your verdicts are compared with the computed levels (precision and recall). Weights change only through a `rules_version` bump in a PR, never by themselves.

**The spam-close proof is tightened.**
- The "spam" close reason in `caseCloseCandidate` will require one of:
  - a hold or block with a hard signal;
  - a pitch from a repeat sender;
  - an earlier spam verdict from you on this sender or domain.
- A model-only "spam" can no longer close a case.
- A case whose intent is "quote" is never closed as spam without you.

**Customer copy:** hold, review, spam, scam and block produce no message to the customer. A risk level is never shown to a customer.

**What would have happened (illustrative, using the v1 weights):**
- Josh, Mark and Brenda: normal.
- AutoMaxRevenue: review on the 1st pitch, hold on the 2nd. You would get one-tap "Spam, block domain", instead of six emails and a manual block on Dec 18.
- Hey Lending: review, then hold.
- FleetTix and Bidsembly: review.

---

## 5. Customer experience

| When | Booking quote request | Contact-form or phone request | Held request |
|---|---|---|---|
| Seconds | "Quote request received" email (exists) | "We received your message" email (exists) | The same acknowledgement |
| 5-15 min | Agent proposal is ready for you | Same | Nothing |
| Your tap (target: same business day) | "Review and approve your quote" email (exists); the track page shows the price | Case reply with the price and a one-step link, or at most 2 questions | After release: the normal flow; past the deadline, the first line is "Sorry for the slow reply." |
| Deadline | Alarms go to you; nothing extra goes to the customer | Same | A soft hold becomes review after 24 h |
| Approval or booking | Existing quote approval and card flow; charged after the work | They book through the link; charged after the work | |

### Copy changes (seat 15)
- **Track page, unpriced quote:** label "Quote requested"; detail "We'll email your price, usually within one business day."
- **Quote acknowledgement, step 1:** "We review the scope: we check your notes and email your price, usually within one business day." This replaces "A real person checks your notes before confirming availability", which becomes false once anything sends automatically.
- **Contact acknowledgement:** add "We'll reply, usually within one business day." This matches the contact page.
- **Automatically sent quotes and replies:** one added line, "Prepared automatically from our standard prices." The Privacy Notice already says automatic replies are marked.
- **Reply skeleton.** The model writes the sentences; code fills `{total}`, `{book_link}` and the sign-off "The AssembleAtEase Team".
- **Questions skeleton:** "Hi {first}, to price your {item}, please reply with {question}. We'll reply with your price, usually within one business day."
- **Out of scope:** the existing decline copy, unchanged.

### Article 16 limits
- No "we're preparing your quote" message.
- No time promise that the alarm ladder doesn't enforce. The "usually within one business day" copy goes live with PR 1.
- No product-requirement claims without a manufacturer source.
- Never a price the server did not compute.

---

## 6. Owner surfaces

### Leads board (Live Ops)
- **One view, four columns:** Agent working, Needs you, Waiting on customer, Held.
- **Each card shows:** first name and last initial, item, source, age, deadline, risk badge and proposal total.
- **Counts equal rows.** The "Needs you: N" chip is the length of the Needs-you list, which `api/_lead-queue.js` decides on the server. The browser renders it and never filters.
- **Replaces** the separate "quote needs pricing" group, whose "has a saved card" text has been stale since Oct 21.

### Proposal card
The component is `owner/assets/quote-agent.js`, mounted in the quote modal and the case view. It shows:
- the server total, with a line breakdown;
- Easer pay, and pay per person-hour;
- our margin after the card fee;
- confidence, with reasons;
- the market range, with links;
- product facts, with links and Estimate tags;
- Easer notes;
- "Price changes if";
- questions;
- risk level and signals;
- why automatic sending is blocked, in plain words;
- the cost of the run;
- history.

Buttons: **Send at $X**, Edit, Dismiss (with a reason), Re-run.

### Quote modal
The browser prefill is replaced by a server price preview. No more browser tax math, and the $5 fee is included (Article 4).

### Risk panel
Signals with their evidence. Buttons: Real customer, Spam, Scam (close, plus an optional block through the existing API).

### Agent panel
- On/off and automatic-sending switches, effective instantly.
- Last successful run.
- AI cost today and this month, against the budget.
- Automatic-sending progress: "Sent unchanged: x of 20 (y%)".
- Your verdicts compared with the risk levels.
- Catalog gaps: items asked for 2 or more times that have no catalog line. The agent reports gaps and never edits the catalog.
- Every number opens the rows behind it.

### Audit trail
- **Every model call** writes an `ai_runs` row with: the model requested and the model that answered, tokens, web searches and fetches, cost, duration, stop reason, and search queries.
- **Every action** writes an `operational_events` `quote_agent.*` row, plus a case internal note or a booking timeline entry.
- **Sent quotes** carry `quote_price_source` and `quote_proposal_id` on the booking.

### Notifications
- One email per ready proposal ("Quote ready: NordicTrack X16 for Josh B., $296.71").
- The deadline ladder.
- Outage and budget emails.
- Daily summary lines: leads answered, waiting on you, held; AI cost yesterday.

The desktop layout is the priority.

---

## 7. Model and API

### Model
- **`claude-opus-5-5` for every step** (`QUOTE_AGENT_MODEL = AI_ASSIST_MODEL`).
  - Adaptive thinking.
  - Effort **high** for research and pricing, because the work is intelligence-sensitive and low-volume.
  - Effort **low** for triage and the model's risk view.
- **No cheaper sub-step model.** At about 20-40 requests a month, Haiku or Sonnet would save under $1 a month and add a second behavior and cache namespace to evaluate.
- **When to revisit:** if this agent's monthly spend goes over $50.

### Research request (sketch)
This uses the same SDK call pattern already proven in production by `callModel`, with SDK 0.39 passing the new parameters through.

```js
const res = await client.beta.messages.create({
  model: QUOTE_AGENT_MODEL,
  max_tokens: 16000,
  thinking: { type: 'adaptive' },
  output_config: { effort: 'high' },            // triage: 'low'
  betas: ['server-side-fallback-2026-07-01'],
  fallbacks: 'default',
  system: [{ type: 'text', text: QUOTE_AGENT_SYSTEM, cache_control: { type: 'ephemeral' } }],
  tools: [
    { type: 'web_search_20260318', name: 'web_search', max_uses: 5, blocked_domains: ['assembleatease.com'],
      user_location: { type: 'approximate', city: hubCity, region: 'Texas', country: 'US', timezone: 'America/Chicago' } },
    { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 6, citations: { enabled: true }, max_content_tokens: 12000 },
    ...QUOTE_RESEARCH_TOOLS,     // find_person, get_booking, get_case, match_catalog, price_preview, lead_history
    SUBMIT_QUOTE_PROPOSAL,       // strict: true; outcome, catalog_lines, labor{hours,crew,scope}, crew_size, onsite_minutes_low/high,
                                 // product_facts[{fact,value,unit,urls,estimate}], market_anchors[{label,amount_text,scope,url,comparable}],
                                 // scope_included[], price_changes_if[], questions[<=2], easer_notes[], risk_notes[], model_confidence,
                                 // customer_message (placeholders only). No price fields.
  ],
  tool_choice: { type: 'auto' }, // forced 'tool'/'any' is a 400 on Opus 5.5
  messages,
}, { timeout: 150_000, maxRetries: 2 });
```

### Loop rules
These are added to `api/_ai-agent.js`. They also fix the latent bug for case-close reviews.
- **Append-only history.** Append `res.content` unchanged, including thinking and server-tool blocks.
- **`pause_turn`:** append the content and call again, up to 5 resumes, counted against the turn cap.
- **Client tools:** answer `tool_use` blocks with `tool_result`.
- **Last turn:** append `{ role: 'system', content: 'Last turn: call submit_quote_proposal now; put unknowns in questions.' }`, a mid-conversation system message. **No forced `tool_choice`.**
- **Bad stop reasons:**
  - `refusal`, after the server-side fallback: `AI_REFUSED`; the lead goes to you.
  - `max_tokens`: `AI_INCOMPLETE`.
  - No decision: `AI_NO_DECISION`.
- **Web tool errors** arrive inside the result with HTTP 200. They are recorded on the run, and confidence falls.
- **Turn cap:** 10.
- **Fallback provenance:** record `res.model`. If the fallback model answered, the card says so.

**Streaming:** the skill default is streaming for long requests. Non-streaming is acceptable here because 16000 max tokens is under the SDK's non-streaming threshold, and the pinned SDK's beta streaming helper is not verified. Switch to `.stream().finalMessage()` after the SDK upgrade (backlog).

### Errors, retries and timeouts (Article 13)
- **Error codes:** reuse the `aiServiceError` codes, plus `AI_REFUSED`, `AI_NO_DECISION`, `AI_BUDGET`, `AI_TIMEOUT` and `AI_PRIVACY`.
- **Retries:** after 10 min, 30 min, then 2 h; at most 3 attempts. After that the card says "The agent could not prepare this; price it yourself". The alarm ladder runs regardless.
- **Timeouts:** 150 s per request; 240 s per run (cron `maxDuration` 300). *As built (PR 2 review, 2026-12-22):* every request is sized to the time left before 265 s (`SWEEP_REQUEST_END_MS`, `requestOptionsFor`), at most 150 s for research and 60 s for triage, with no SDK retries (a timed-out request is `AI_TIMEOUT`, retried by the sweep's own ladder); a draft or a triage starts only with 150 s left; 30 s stays for saving, closing the run and `cron_log`. Research requests also send top-level automatic caching (`cache_control: { type: 'ephemeral' }`) beside the system breakpoint, so each turn re-reads the history from the cache; a draft that reaches its per-run cap is final (`AI_BUDGET`), since the same research would cost the same again.
- **Claims:** a run that dies leaves a pending proposal row, which is retried after 10 min (the existing claim pattern).

### Cost
**`api/_ai-cost.js`:** $ per million tokens equals micro-dollars per token, so `cost_microusd = input×4.00 + cache_write×5.00 + cache_read×0.20 + output×20.00 + searches×10,000`.
- Priced by the model that answered.
- The price table is versioned (`'2026-11'`; confirm the cache-write rate at build time).
- **Caps:**
  - per run: $1.50 (stop issuing turns);
  - per day: $5 for the quote agent (the next run is code-only, plus one email to you);
  - web searches: 5 per lead.

**Estimates:**

| Step | Cost per lead |
|---|---|
| Triage | about $0.03 |
| Research | about $0.25-$0.70 (40k-120k input mostly cached, 3k-8k output, up to 5 searches) |
| Total | about $0.30-$0.75 |

That is roughly $6-$30 a month at 20-40 leads. Pitches cost triage only.

### Observability (Article 14)
- `cron_log` rows for `quote-agent` (ok, partial or failed, with `error_text`).
- `ai_runs` rows.
- `operational_events` rows.
- Owner emails on outages, budget, privacy flags and cron stalls.
- Every refusal states its reason on the card (autosend blockers, hold signals, agent error in plain words).

**Missing-migration detection:**
- Use a normal `select ... limit 1` and check for PGRST205.
- **Don't use `head: true`.** A HEAD count on a missing table returned no error in this check, while a normal select returned 404 PGRST205.
- If the tables are missing, the agent turns itself off and logs "migration 145 missing" (the same pattern as ai-assist with migration 135).

### Pause switches
- `QUOTE_AGENT_ENABLED=false`: deploy-level, takes effect after a redeploy.
- `ai_agent_controls.paused` and `autosend_paused`: the dashboard toggles, effective instantly.
- `QUOTE_AGENT_WEB_RESEARCH=false`: web tools off; catalog-only proposals continue.

### Reversibility (Article 15)
- **Migration 145 is additive.**
- **The RPC change is backward compatible:** callers without the new keys behave as today. The old RPC ignores extra jsonb keys, so the code is safe even before 145 is applied.
- **A sent quote can still be changed or withdrawn before approval** with the existing "Change Amount & Resend" and decline.
- **Proposal links are single-use and revocable.**
- **Holds can be released.**
- Rollback SQL is in 8.2.

---

## 8. Build spec

### 8.1 Migration `api/migrations/145_quote_case_agent.sql`

All four table names and both booking columns were checked as free in production (PGRST205 / 42703).

```sql
-- 145_quote_case_agent.sql
-- Quote and Case Agent (owner, 2026-12-19): "why i dont have an special agent checking all cases
-- or booking request for quotes? ... agent must also be able to detect scam, spam or fake requests".
-- Additive. bookings, operations_cases and market_requests stay the source of truth for what was
-- asked, said and charged. These tables record what the agent found, what the server priced for
-- it, what risk the code measured, what each model run cost, and what became of each proposal.
-- Written only by the service role. No customer or Easer reads them.

BEGIN;

-- 1. Every model run: cost, outcome, provenance, privacy audit.
CREATE TABLE IF NOT EXISTS public.ai_runs (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent               TEXT NOT NULL,
  step                TEXT NOT NULL,
  booking_id          UUID REFERENCES public.bookings(id) ON DELETE SET NULL,
  case_id             UUID REFERENCES public.operations_cases(id) ON DELETE SET NULL,
  market_request_id   UUID REFERENCES public.market_requests(id) ON DELETE SET NULL,
  model_requested     TEXT NOT NULL,
  model_used          TEXT,
  effort              TEXT,
  status              TEXT NOT NULL DEFAULT 'running',
  error_code          TEXT,
  error_text          TEXT,
  stop_reason         TEXT,
  turns               SMALLINT NOT NULL DEFAULT 0,
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  web_search_requests SMALLINT NOT NULL DEFAULT 0,
  web_fetch_requests  SMALLINT NOT NULL DEFAULT 0,
  cost_microusd       BIGINT NOT NULL DEFAULT 0,
  price_table_version TEXT NOT NULL,
  search_queries      JSONB NOT NULL DEFAULT '[]'::jsonb,
  privacy_flags       JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at         TIMESTAMPTZ,
  duration_ms         INTEGER,
  CONSTRAINT ai_runs_agent_check CHECK (agent IN ('quote_agent', 'intake_risk', 'ai_assist', 'case_review', 'partner_outreach', 'call_summary', 'blog')),
  CONSTRAINT ai_runs_status_check CHECK (status IN ('running', 'ok', 'failed', 'refused', 'no_decision', 'budget_stopped', 'timeout')),
  CONSTRAINT ai_runs_effort_check CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high', 'xhigh', 'max')),
  CONSTRAINT ai_runs_counts_check CHECK (input_tokens >= 0 AND cache_write_tokens >= 0 AND cache_read_tokens >= 0
    AND output_tokens >= 0 AND web_search_requests >= 0 AND web_fetch_requests >= 0 AND cost_microusd >= 0)
);
COMMENT ON TABLE public.ai_runs IS 'One row per AI model call: tokens, web tool use, cost, outcome. Never the record of what was said.';
CREATE INDEX IF NOT EXISTS idx_ai_runs_agent_started ON public.ai_runs (agent, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_runs_case ON public.ai_runs (case_id, started_at DESC) WHERE case_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_runs_booking ON public.ai_runs (booking_id, started_at DESC) WHERE booking_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_runs_running ON public.ai_runs (started_at) WHERE status = 'running';

-- 2. Intake risk: one current assessment per request. Code sets the level; the model can only
--    raise it; 'block' exists only with the owner's verdict or the owner's block list.
CREATE TABLE IF NOT EXISTS public.intake_risk_assessments (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_kind       TEXT NOT NULL,
  booking_id        UUID REFERENCES public.bookings(id) ON DELETE CASCADE,
  case_id           UUID REFERENCES public.operations_cases(id) ON DELETE CASCADE,
  market_request_id UUID REFERENCES public.market_requests(id) ON DELETE CASCADE,
  intent            TEXT NOT NULL DEFAULT 'unknown',
  score             SMALLINT NOT NULL,
  level             TEXT NOT NULL,
  signals           JSONB NOT NULL DEFAULT '[]'::jsonb,
  model_view        JSONB,
  model_run_id      UUID REFERENCES public.ai_runs(id) ON DELETE SET NULL,
  rules_version     TEXT NOT NULL,
  hold_expires_at   TIMESTAMPTZ,
  owner_verdict     TEXT,
  owner_verdict_at  TIMESTAMPTZ,
  owner_note        TEXT,
  superseded_at     TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT intake_risk_source_check CHECK (
    (source_kind = 'booking' AND booking_id IS NOT NULL AND case_id IS NULL AND market_request_id IS NULL)
    OR (source_kind = 'case' AND case_id IS NOT NULL AND booking_id IS NULL AND market_request_id IS NULL)
    OR (source_kind = 'market_request' AND market_request_id IS NOT NULL AND booking_id IS NULL AND case_id IS NULL)
  ),
  CONSTRAINT intake_risk_intent_check CHECK (intent IN ('quote', 'booking_help', 'support', 'out_of_scope', 'pitch', 'unknown')),
  CONSTRAINT intake_risk_level_check CHECK (level IN ('normal', 'review', 'hold', 'block')),
  CONSTRAINT intake_risk_score_check CHECK (score BETWEEN 0 AND 100),
  CONSTRAINT intake_risk_signals_check CHECK (jsonb_typeof(signals) = 'array'),
  CONSTRAINT intake_risk_owner_verdict_check CHECK (owner_verdict IS NULL OR owner_verdict IN ('legit', 'spam', 'scam')),
  CONSTRAINT intake_risk_verdict_time_check CHECK ((owner_verdict IS NULL) = (owner_verdict_at IS NULL)),
  CONSTRAINT intake_risk_block_needs_owner CHECK (
    level <> 'block' OR owner_verdict IN ('spam', 'scam') OR signals @> '[{"code": "contact_blocked"}]'::jsonb
  )
);
COMMENT ON TABLE public.intake_risk_assessments IS 'Spam/scam/fake score per request. Code decides; the model can only escalate; only the owner blocks.';
CREATE UNIQUE INDEX IF NOT EXISTS idx_intake_risk_current_booking ON public.intake_risk_assessments (booking_id) WHERE booking_id IS NOT NULL AND superseded_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_intake_risk_current_case ON public.intake_risk_assessments (case_id) WHERE case_id IS NOT NULL AND superseded_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_intake_risk_current_market ON public.intake_risk_assessments (market_request_id) WHERE market_request_id IS NOT NULL AND superseded_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_intake_risk_open_levels ON public.intake_risk_assessments (level, created_at DESC) WHERE superseded_at IS NULL;

-- 3. Proposals: what the agent recommended (never a price) and what the server priced for it.
CREATE TABLE IF NOT EXISTS public.ai_quote_proposals (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_kind           TEXT NOT NULL,
  booking_id            UUID REFERENCES public.bookings(id) ON DELETE CASCADE,
  case_id               UUID REFERENCES public.operations_cases(id) ON DELETE CASCADE,
  market_request_id     UUID REFERENCES public.market_requests(id) ON DELETE CASCADE,
  status                TEXT NOT NULL DEFAULT 'pending',
  outcome               TEXT,
  catalog_lines         JSONB NOT NULL DEFAULT '[]'::jsonb,
  labor                 JSONB,
  crew_size             SMALLINT,
  onsite_minutes_low    SMALLINT,
  onsite_minutes_high   SMALLINT,
  scope_included        JSONB NOT NULL DEFAULT '[]'::jsonb,
  price_changes_if      JSONB NOT NULL DEFAULT '[]'::jsonb,
  questions             JSONB NOT NULL DEFAULT '[]'::jsonb,
  easer_notes           JSONB NOT NULL DEFAULT '[]'::jsonb,
  product_facts         JSONB NOT NULL DEFAULT '[]'::jsonb,
  market_anchors        JSONB NOT NULL DEFAULT '[]'::jsonb,
  sources               JSONB NOT NULL DEFAULT '[]'::jsonb,
  rationale             TEXT,
  customer_message      TEXT,
  zip                   TEXT,
  subtotal_cents        INTEGER,
  tax_cents             INTEGER,
  total_cents           INTEGER,
  promo_code            TEXT,
  promo_discount_cents  INTEGER,
  easer_due_cents       INTEGER,
  platform_fee_cents    INTEGER,
  est_card_fee_cents    INTEGER,
  contribution_cents    INTEGER,
  fee_pct               NUMERIC(5,2),
  per_person_hour_cents INTEGER,
  meets_profit_floor    BOOLEAN,
  market_position       TEXT,
  pricing_version       TEXT,
  catalog_hash          TEXT,
  priced_at             TIMESTAMPTZ,
  confidence            TEXT,
  confidence_reasons    JSONB NOT NULL DEFAULT '[]'::jsonb,
  risk_assessment_id    UUID REFERENCES public.intake_risk_assessments(id) ON DELETE SET NULL,
  autosend_eligible     BOOLEAN NOT NULL DEFAULT FALSE,
  autosend_blockers     JSONB NOT NULL DEFAULT '[]'::jsonb,
  autosend_at           TIMESTAMPTZ,
  link_token_hash       TEXT,
  link_expires_at       TIMESTAMPTZ,
  link_used_booking_id  UUID REFERENCES public.bookings(id) ON DELETE SET NULL,
  sent_total_cents      INTEGER,
  sent_via              TEXT,
  decided_by            TEXT,
  decided_at            TIMESTAMPTZ,
  dismiss_reason        TEXT,
  attempts              SMALLINT NOT NULL DEFAULT 1,
  next_attempt_at       TIMESTAMPTZ,
  error_code            TEXT,
  error_text            TEXT,
  run_id                UUID REFERENCES public.ai_runs(id) ON DELETE SET NULL,
  model                 TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ai_quote_proposals_source_check CHECK (
    (source_kind = 'booking' AND booking_id IS NOT NULL AND case_id IS NULL AND market_request_id IS NULL)
    OR (source_kind = 'case' AND case_id IS NOT NULL AND booking_id IS NULL AND market_request_id IS NULL)
    OR (source_kind = 'market_request' AND market_request_id IS NOT NULL AND booking_id IS NULL AND case_id IS NULL)
  ),
  CONSTRAINT ai_quote_proposals_status_check CHECK (status IN ('pending', 'drafted', 'sent', 'edited_sent', 'auto_sent', 'dismissed', 'superseded', 'failed')),
  CONSTRAINT ai_quote_proposals_outcome_check CHECK (outcome IS NULL OR outcome IN ('priced', 'needs_info', 'out_of_scope', 'not_a_quote')),
  CONSTRAINT ai_quote_proposals_priced_check CHECK (outcome IS DISTINCT FROM 'priced' OR (total_cents IS NOT NULL AND pricing_version IS NOT NULL AND priced_at IS NOT NULL)),
  CONSTRAINT ai_quote_proposals_money_check CHECK (
    total_cents IS NULL OR (subtotal_cents IS NOT NULL AND tax_cents IS NOT NULL
      AND total_cents = subtotal_cents + tax_cents AND total_cents BETWEEN 100 AND 2500000)
  ),
  CONSTRAINT ai_quote_proposals_questions_check CHECK (jsonb_typeof(questions) = 'array' AND jsonb_array_length(questions) <= 2),
  CONSTRAINT ai_quote_proposals_crew_check CHECK (crew_size IS NULL OR crew_size BETWEEN 1 AND 4),
  CONSTRAINT ai_quote_proposals_confidence_check CHECK (confidence IS NULL OR confidence IN ('high', 'medium', 'low')),
  CONSTRAINT ai_quote_proposals_market_check CHECK (market_position IS NULL OR market_position IN ('below_band', 'in_band', 'above_band', 'no_band')),
  CONSTRAINT ai_quote_proposals_decided_by_check CHECK (decided_by IS NULL OR decided_by IN ('owner', 'agent')),
  CONSTRAINT ai_quote_proposals_decided_check CHECK (status NOT IN ('sent', 'edited_sent', 'auto_sent', 'dismissed') OR (decided_at IS NOT NULL AND decided_by IS NOT NULL)),
  CONSTRAINT ai_quote_proposals_auto_check CHECK (status <> 'auto_sent' OR decided_by = 'agent'),
  CONSTRAINT ai_quote_proposals_sent_via_check CHECK (sent_via IS NULL OR sent_via IN ('quote_approve', 'auto_quote_approve', 'case_update', 'auto_case_update')),
  CONSTRAINT ai_quote_proposals_attempts_check CHECK (attempts BETWEEN 1 AND 10)
);
COMMENT ON TABLE public.ai_quote_proposals IS 'Agent quote recommendations with the server price, sources, confidence and outcome. bookings stay the quote record.';
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_quote_proposals_open_booking ON public.ai_quote_proposals (booking_id) WHERE booking_id IS NOT NULL AND status IN ('pending', 'drafted');
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_quote_proposals_open_case ON public.ai_quote_proposals (case_id) WHERE case_id IS NOT NULL AND status IN ('pending', 'drafted');
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_quote_proposals_open_market ON public.ai_quote_proposals (market_request_id) WHERE market_request_id IS NOT NULL AND status IN ('pending', 'drafted');
CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_quote_proposals_link ON public.ai_quote_proposals (link_token_hash) WHERE link_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_quote_proposals_status ON public.ai_quote_proposals (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_quote_proposals_autosend ON public.ai_quote_proposals (autosend_at) WHERE autosend_at IS NOT NULL AND status = 'drafted';

-- 4. Instant pause switches the owner flips from the dashboard (no redeploy).
CREATE TABLE IF NOT EXISTS public.ai_agent_controls (
  agent           TEXT PRIMARY KEY,
  paused          BOOLEAN NOT NULL DEFAULT FALSE,
  autosend_paused BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by      TEXT NOT NULL DEFAULT 'owner',
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ai_agent_controls_agent_check CHECK (agent IN ('quote_agent', 'intake_risk', 'ai_assist'))
);
INSERT INTO public.ai_agent_controls (agent, paused, autosend_paused)
  VALUES ('quote_agent', FALSE, TRUE), ('intake_risk', FALSE, TRUE)
  ON CONFLICT (agent) DO NOTHING;

-- 5. Provenance on the booking: where a sent quote's price came from (pricing-model 9a).
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS quote_price_source TEXT,
  ADD COLUMN IF NOT EXISTS quote_proposal_id UUID REFERENCES public.ai_quote_proposals(id) ON DELETE SET NULL;
ALTER TABLE public.bookings DROP CONSTRAINT IF EXISTS bookings_quote_price_source_check;
ALTER TABLE public.bookings ADD CONSTRAINT bookings_quote_price_source_check CHECK (
  quote_price_source IS NULL OR quote_price_source IN ('owner_typed', 'easer_offer', 'agent_proposal')
);
ALTER TABLE public.bookings DROP CONSTRAINT IF EXISTS bookings_quote_agent_price_check;
ALTER TABLE public.bookings ADD CONSTRAINT bookings_quote_agent_price_check CHECK (
  quote_price_source IS DISTINCT FROM 'agent_proposal' OR quote_proposal_id IS NOT NULL
);

-- 6. prepare_hybrid_quote: same signature and behavior as migration 129, plus provenance and an
--    atomic compare-and-set on the agent's draft. Callers that send no new keys behave as before.
CREATE OR REPLACE FUNCTION public.prepare_hybrid_quote(
  p_booking_id UUID, p_expected_payment_status TEXT, p_expected_token TEXT,
  p_offer_id UUID, p_expected_offer_updated_at TIMESTAMPTZ, p_quote JSONB
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  b public.bookings%ROWTYPE;
  o public.quote_price_offers%ROWTYPE;
  pr public.ai_quote_proposals%ROWTYPE;
  v_proposal_id UUID := NULLIF(p_quote->>'quote_proposal_id', '')::UUID;
  v_source TEXT := COALESCE(NULLIF(p_quote->>'quote_price_source', ''),
    CASE WHEN p_offer_id IS NULL THEN 'owner_typed' ELSE 'easer_offer' END);
  v_decided_by TEXT := COALESCE(NULLIF(p_quote->>'decided_by', ''), 'owner');
BEGIN
  SELECT * INTO b FROM public.bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND OR b.status <> 'pending'
    OR b.payment_status IS DISTINCT FROM p_expected_payment_status
    OR b.quote_token_hash IS DISTINCT FROM p_expected_token
    OR b.quote_approved_at IS NOT NULL OR b.stripe_payment_intent_id IS NOT NULL
    OR b.financial_operation_key IS NOT NULL OR b.financial_operation_type IS NOT NULL
    OR b.financial_operation_started_at IS NOT NULL
    OR b.financial_reconciliation_required_at IS NOT NULL
    OR b.cancellation_reconciliation_required_at IS NOT NULL THEN
    RAISE EXCEPTION 'Quote changed; refresh before sending' USING ERRCODE = '40001';
  END IF;
  IF NOT (b.payment_status IN ('card_saved', 'quote_pending_approval')
    OR (b.payment_status = 'not_required' AND b.payment_method_type = 'card')) THEN
    RAISE EXCEPTION 'Booking is not an open quote' USING ERRCODE = '40001';
  END IF;
  IF p_offer_id IS NOT NULL THEN
    SELECT * INTO o FROM public.quote_price_offers WHERE id = p_offer_id AND booking_id = b.id FOR UPDATE;
    IF NOT FOUND OR o.status NOT IN ('submitted', 'selected')
      OR o.updated_at IS DISTINCT FROM p_expected_offer_updated_at
      OR o.earnings_cents IS DISTINCT FROM (p_quote->>'quote_offer_earnings_cents')::INTEGER THEN
      RAISE EXCEPTION 'Easer price changed; refresh before sending' USING ERRCODE = '40001';
    END IF;
  END IF;
  IF (p_quote->>'quote_amount_cents')::INTEGER NOT BETWEEN 100 AND 2500000
    OR (p_quote->>'quote_amount_cents')::INTEGER <>
       (p_quote->>'quote_subtotal_cents')::INTEGER + (p_quote->>'quote_tax_cents')::INTEGER THEN
    RAISE EXCEPTION 'Invalid quote amount';
  END IF;
  IF v_source = 'agent_proposal' AND v_proposal_id IS NULL THEN
    RAISE EXCEPTION 'Agent price needs its draft' USING ERRCODE = '40001';
  END IF;
  IF v_proposal_id IS NOT NULL THEN
    SELECT * INTO pr FROM public.ai_quote_proposals WHERE id = v_proposal_id AND booking_id = b.id FOR UPDATE;
    IF NOT FOUND OR pr.status <> 'drafted'
      OR pr.updated_at IS DISTINCT FROM (p_quote->>'proposal_updated_at')::TIMESTAMPTZ THEN
      RAISE EXCEPTION 'Draft changed; refresh before sending' USING ERRCODE = '40001';
    END IF;
    IF v_source = 'agent_proposal' AND (
      pr.total_cents IS DISTINCT FROM (p_quote->>'quote_amount_cents')::INTEGER
      OR pr.subtotal_cents IS DISTINCT FROM (p_quote->>'quote_subtotal_cents')::INTEGER
      OR pr.tax_cents IS DISTINCT FROM (p_quote->>'quote_tax_cents')::INTEGER) THEN
      RAISE EXCEPTION 'Draft price changed; refresh before sending' USING ERRCODE = '40001';
    END IF;
  END IF;
  UPDATE public.quote_price_offers SET
    status = CASE WHEN p_offer_id IS NULL THEN 'closed' ELSE 'not_selected' END,
    decided_at = now(), updated_at = now()
    WHERE booking_id = b.id AND status IN ('invited', 'submitted', 'selected')
      AND (p_offer_id IS NULL OR id <> p_offer_id);
  IF p_offer_id IS NOT NULL THEN
    UPDATE public.quote_price_offers SET status = 'selected', decided_at = now(), updated_at = now() WHERE id = p_offer_id;
  END IF;
  UPDATE public.bookings SET
    quote_amount_cents = (p_quote->>'quote_amount_cents')::INTEGER,
    quote_subtotal_cents = (p_quote->>'quote_subtotal_cents')::INTEGER,
    quote_tax_cents = (p_quote->>'quote_tax_cents')::INTEGER,
    date = (p_quote->>'date')::DATE, time = p_quote->>'time',
    quote_token_hash = p_quote->>'quote_token_hash',
    quote_sent_at = (p_quote->>'quote_sent_at')::TIMESTAMPTZ,
    quote_expires_at = (p_quote->>'quote_expires_at')::TIMESTAMPTZ,
    quote_terms_version = p_quote->>'quote_terms_version',
    quote_approval_started_at = NULL, quote_approved_at = NULL,
    payment_status = 'quote_pending_approval',
    selected_quote_offer_id = p_offer_id,
    quote_offer_fee_pct = CASE WHEN p_offer_id IS NULL THEN NULL ELSE (p_quote->>'quote_offer_fee_pct')::SMALLINT END,
    quote_offer_earnings_cents = CASE WHEN p_offer_id IS NULL THEN NULL ELSE o.earnings_cents END,
    quote_offer_crew_size = CASE WHEN p_offer_id IS NULL THEN NULL ELSE o.crew_size END,
    preferred_easer_ids = CASE WHEN p_offer_id IS NOT NULL THEN ARRAY[o.easer_id]
      WHEN b.selected_quote_offer_id IS NOT NULL THEN NULL ELSE b.preferred_easer_ids END,
    quote_price_source = v_source,
    quote_proposal_id = v_proposal_id
    WHERE id = b.id;
  IF v_proposal_id IS NOT NULL THEN
    UPDATE public.ai_quote_proposals SET
      status = CASE WHEN v_source <> 'agent_proposal' THEN 'edited_sent'
                    WHEN v_decided_by = 'agent' THEN 'auto_sent' ELSE 'sent' END,
      sent_total_cents = (p_quote->>'quote_amount_cents')::INTEGER,
      sent_via = CASE WHEN v_decided_by = 'agent' THEN 'auto_quote_approve' ELSE 'quote_approve' END,
      decided_by = v_decided_by, decided_at = now(), updated_at = now()
      WHERE id = v_proposal_id;
  END IF;
  RETURN b.id;
END;
$$;
REVOKE ALL ON FUNCTION public.prepare_hybrid_quote(UUID, TEXT, TEXT, UUID, TIMESTAMPTZ, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prepare_hybrid_quote(UUID, TEXT, TEXT, UUID, TIMESTAMPTZ, JSONB) TO service_role;

ALTER TABLE public.ai_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.intake_risk_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_quote_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_agent_controls ENABLE ROW LEVEL SECURITY;

COMMIT;
NOTIFY pgrst, 'reload schema';
```

**Implementation notes:**
- **Pass `proposal_updated_at` through as the exact string read from the database, never through `Date`.** JS dates lose microseconds. The existing offer path already passes the string through this way.
- **This changes the money path.** It is a critical module (Article 10) and needs your explicit authorization.

### 8.2 Rollback

The preferred rollback is flags off, with the tables kept for the audit trail. Full rollback:
1. Re-run the 129 `CREATE OR REPLACE FUNCTION public.prepare_hybrid_quote` body from `api/migrations/129_hybrid_offers_and_accounts.sql`.
2. Then run:

```sql
BEGIN;
ALTER TABLE public.bookings DROP CONSTRAINT IF EXISTS bookings_quote_agent_price_check;
ALTER TABLE public.bookings DROP CONSTRAINT IF EXISTS bookings_quote_price_source_check;
ALTER TABLE public.bookings DROP COLUMN IF EXISTS quote_proposal_id;
ALTER TABLE public.bookings DROP COLUMN IF EXISTS quote_price_source;
DROP TABLE IF EXISTS public.ai_agent_controls;
DROP TABLE IF EXISTS public.ai_quote_proposals;
DROP TABLE IF EXISTS public.intake_risk_assessments;
DROP TABLE IF EXISTS public.ai_runs;
COMMIT;
NOTIFY pgrst, 'reload schema';
```

### 8.3 Environment flags

| Flag | Default | Purpose |
|---|---|---|
| `QUOTE_AGENT_ENABLED` | false | Master switch (takes effect on deploy) |
| `QUOTE_AGENT_WEB_RESEARCH` | true | Web tools on or off |
| `QUOTE_AGENT_MAX_LEADS_PER_RUN` | 2 | Research runs per cron run |
| `QUOTE_AGENT_RUN_CAP_CENTS` | 150 | Cost cap per run |
| `QUOTE_AGENT_DAILY_BUDGET_CENTS` | 500 | Daily cap; code-only after it |
| `QUOTE_AGENT_BACKFILL_DAYS` | 60 | How far back the first sweep looks |
| `QUOTE_AGENT_LABOR_RATE_CENTS` | 5500 | Clamped to 4500-6500 |
| `QUOTE_AGENT_HONOR_APPROVED_PRICE` | true | Re-issues the price you approved when the customer follows through |
| `QUOTE_AGENT_AUTOSEND_ENABLED` | false | Automatic sending (plus the code gate and the dashboard switch) |
| `QUOTE_AGENT_AUTOSEND_MAX_CENTS` | 50000 | Section 7 cap |
| `QUOTE_AGENT_AUTOSEND_MIN_SENT` / `_MIN_UNCHANGED_PCT` | 20 / 90 | The automatic-sending gate |
| `QUOTE_AGENT_AUTOSEND_GRACE_MIN` / `_DAILY_CAP` | 30 / 5 | Grace window and daily limit |
| `QUOTE_AGENT_AUTOSEND_QUESTIONS` | false | Automatic question-only replies (gate: 10 sent unchanged) |
| `QUOTE_PROPOSAL_LINKS_ENABLED` / `_LINK_TTL_DAYS` | false / 14 | One-step proposal links |
| `INTAKE_RISK_ENABLED` | true | Code-only scoring (no cost) |
| `INTAKE_RISK_MODEL_VIEW` | follows `QUOTE_AGENT_ENABLED` | The model's escalation view |
| `SUPPORT_HOURS` | `Mon-Sat 08:00-18:00 America/Chicago` | The deadline clock (your call) |
| `CASE_INBOX_ENABLED` | false | Reads the support inbox (needs mailbox credentials) |

### 8.4 Crons and vercel.json
- **New `api/cron/quote-agent.js`:**
  - schedule `2-59/5 * * * *`;
  - in `functions`: `maxDuration` 300, `includeFiles` `assets/js/booking-source-of-truth.js` (the pricing code loads the catalog file).
  - This makes 35 crons. The plan's cron limit is UNVERIFIED. If it is lower, fold the cron into ai-assist with its own time budget.
- **New `api/cron/case-inbox.js`:** every 10 min, flag-gated.
- **Extend ops-alert** with the lead ladder, and **daily-summary** with lead and AI-cost lines.
- **quote-lead-alert** reads membership from `_lead-queue.js`.
- **No CSP change:** the Anthropic calls are made from the server.

### 8.5 Files
Paths are under C:/Users/tgbiz/Handyman-marketplace/.

**Add:**

| File | Purpose |
|---|---|
| `api/_lead-queue.js` | The one owner of lead membership, next actor and deadline |
| `api/_business-hours.js` | The deadline clock |
| `api/_intake-risk.js` | Signals, weights, levels, `rules_version` |
| `api/_email-quality.js` | `isDisposableEmail` (moved; re-exported from `_waitlist-core.js`) and the MX check |
| `api/_ai-cost.js` | Price table, usage to cost, the `ai_runs` writer, budgets |
| `api/_ai-outage.js` | Shared owner alert for credit and auth failures (extracted from partner-outreach) |
| `api/_quote-agent.js` | Triage, research, verify, persist, notify, automatic-send scheduler |
| `api/booking/_quote-draft.js` | `priceQuoteDraft` (pure) |
| `api/cron/quote-agent.js` | The cron |
| `api/owner/quote-agent.js` | Owner GET (leads, proposal, price preview) and POST (send_case_reply, dismiss, rerun, release, verdict, propose_block, pause/resume) |
| `owner/assets/quote-agent.js` | The proposal card and risk panel |
| `api/cron/case-inbox.js`, `api/_case-inbox.js` | Threads support-inbox replies into cases by case ref (flag) |

**Change:**

| File | Change |
|---|---|
| `api/_ai-agent.js` | Remove the forced `tool_choice` (line 67) and use a last-turn system message; handle `pause_turn`; pass server-tool blocks through; usage metering; return the retrieved URLs |
| `api/_ai-research.js` | New tools `match_catalog`, `price_preview`, `lead_history`; Chicago-time formatting |
| `api/_ai-assist.js` | Spam close needs risk proof; `stale_lead` needs a prior reply; usage recording in `callModel`. HARD_STOP is unchanged (parity test instead). |
| `api/_ai-assist-runner.js` | Skip generic drafts and close reviews for quote leads the agent owns; open a case for texts asking for a price; outage helper |
| `api/cron/ai-assist.js`, `api/cron/partner-outreach.js` | Shared outage helper |
| `api/contact.js`, `contact.html` | Honeypot field and `formStartedAt`. A hit creates the case quietly (no owner email); it is never dropped. |
| `api/booking/_customer-status.js` | Unpriced-quote copy |
| `api/booking.js` | Acknowledgement step-1 copy. PR 4: the proposal-token price source (critical path). |
| `api/owner/quote-approve.js` | Extract an `issueQuote` core shared by your tap and automatic sending; proposal branch; exact subtotal and tax from the draft; provenance keys |
| `api/owner/live-ops.js` | Leads board from `_lead-queue` (replaces the quote group and its stale "saved card" text) |
| `api/cron/ops-alert.js` | Lead ladder via `_lead-queue` |
| `api/cron/daily-summary.js`, `api/cron/quote-lead-alert.js` | Lead lines; shared membership |
| `owner/index.html`, `owner/assets/cases.js` | Proposal card in the quote modal and case view; server price preview replaces `quoteItemTotals`; Leads board |
| `book.html` | PR 4: proposal link renders a locked cart |
| `privacy.html` | One sentence (section 10) |
| `vercel.json`, `package.json` | Cron and function config; guards |

**Critical modules touched (Article 10):**
- `api/migrations/**` (145);
- `api/booking/_booking-items.js`, only in PR 4 and only after reading it. How labor lines are stored is UNVERIFIED.

`api/owner/quote-approve.js` and `api/booking.js` are money and booking paths: audit before coding.

### 8.6 Guards
These are appended to `package.json` `"test:launch:recent"`, never `"test:launch"`. They must pass on CRLF checkouts too.

| Script | Asserts |
|---|---|
| `scripts/test-lead-queue-truth.mjs` | Live Ops, ops-alert, daily-summary, quote-lead-alert and the agent all import `buildLeadQueue`. The chip equals the list length, and the browser never filters. A contact-form quote, a booking quote and a started quote all appear. A Mark-like case (no reply, 46 days) shows as overdue. Tests are excluded. |
| `scripts/test-intake-risk.mjs` | Masked fixtures: Josh, Mark and Brenda are normal; one product link stays normal; repeated pitches reach hold; overpayment text holds; a honeypot hit holds and is not dropped; "block" is unreachable from score alone (code and the database CHECK); payment phrases are matched by HARD_STOP (parity). |
| `scripts/test-quote-draft-pricing.mjs` | X16: 30400/2508/32908, Easer 21280. With the 10% promo: 27410/2261/29671, Easer 19187. Labor uses flat 30% via `customerQuoteForEarnings`. Unknown catalog names are rejected. Caps, profit floor and crew floor hold. |
| `scripts/test-quote-agent-no-model-prices.mjs` | The decision schema has no price fields. `quoteMessageProblems` rejects `$`, links, phones and emails. Placeholders are filled only from the priced snapshot. A static scan finds no `total_cents` writes outside `_quote-draft.js` and the RPC. |
| `scripts/test-quote-agent-verify.mjs` | Cited URLs must be in this run's tool results; at most 2 questions; hardware promises are rejected; confidence takes the minimum. |
| `scripts/test-quote-agent-autosend-gate.mjs` | Every gate holds; flags alone cannot open it; grace window, daily cap and pause switch work; the acknowledgement copy must have changed. |
| `scripts/test-ai-no-forced-tool-choice.mjs` | No `tool_choice` of `{type:'tool'}` or `'any'` anywhere in api/; the last turn uses a system message. |
| `scripts/test-ai-cost-accounting.mjs` | Cost math from usage, web search at $10 per 1,000, budget stop, every model call path writes `ai_runs`. |
| `scripts/test-ai-outage-alert.mjs` | `AI_CREDIT_EXHAUSTED` in ai-assist and quote-agent sends one owner email per 6 h. |
| `scripts/test-case-close-proof.mjs` | A model-only "spam" cannot close a case; quote leads never close as spam without you; `stale_lead` requires a prior customer-visible reply. |
| `scripts/test-quote-provenance.mjs` | The proposal branch never divides; a changed price returns 409; RPC keys are sent; migration 145's function locks the proposal and sets `quote_price_source`. |
| `scripts/test-contact-form-bot-checks.mjs` | Honeypot and timing hold quietly; a real submission at 3 s or more passes. |
| `scripts/test-quote-agent-privacy.mjs` | The model input has no email, phone or street; search queries with personal data are flagged. |
| `scripts/test-quote-agent-owner-actions.mjs` | The card shows every draft with today's server price and flags a stored total that no longer matches; Dismiss needs a reason and is a compare-and-set; Re-run only for a waiting, draftable request and the next sweep drafts it; Pause stops drafting at once; no owner action sends anything. |
| `scripts/test-quote-customer-copy.mjs` | New strings pass `test-customer-language` and the AGENTS.md external-copy boundary; the unpriced status copy is updated. |

**Also extend:**
- `test-ai-assist.mjs`
- `test-ai-research-agent.mjs`
- `test-contact-blocks.mjs`: only `api/owner/contact-blocks.js` inserts blocks.
- `test-quote-no-card.mjs`
- `scripts/check-status-constraint-drift.mjs`: register the new CHECK lists.

### 8.7 End-to-end tests (`tests/e2e/`, Playwright, `npm run test:e2e`)
- `owner-lead-queue.spec.mjs`: chip equals the rendered rows; four columns; release a held lead.
- `owner-quote-proposal.spec.mjs`: the card shows the server total and sources; "Send" posts a `proposalId` and no amount; a price change shows the 409 refresh message.
- `owner-case-quote-reply.spec.mjs`: the rendered reply has the server price and link; editing the price shows the mismatch warning.
- `owner-risk-hold.spec.mjs`: signals render; Spam closes; Scam offers a block; public providers are offered single-address blocks only.
- `book-proposal-link.spec.mjs` (PR 4): a locked cart and total; checkout posts the token; an expired or used link shows the plain message.

### 8.8 Docs, updated in the same change
- `docs/knowledge-index.md`:
  - add the Quote and Case Agent entry;
  - fix line 55, which says `AI_AUTO_REPLY_ENABLED` is off when the code default is on;
  - fix the nonexistent `reviewCaseForClosing` (the real function is `researchCase` in `_ai-agent.js`).
- `docs/business-rules/pricing-model-v1.md` sections 7 and 10: built status, and the gate.
- `privacy.html`: one sentence.
- `business-artifacts/backlog.md`: see section E.
- `CLAUDE.md` enforcement table: rows for the new guards. Your file; propose only.

---

## 9. The X16 request and Mark's case: what to do now

### 9.1 What the agent would have shown you on Dec 10

```
NordicTrack X16 Treadmill . Josh B. . contact form . case AAE-CS-MXI7A6L6-F6ADAA34
Risk: normal (0)   Confidence: medium (stairs unknown; boxed-weight sources disagree)
Catalog line: Fitness Equipment > Incline trainer treadmill (NordicTrack X-series) x1
Server price: $299.00 + $5.00 service call = $304.00 + $25.08 tax = $329.08
  First booking 10% (WELCOME10; no bookings under this email): $274.10 + $22.61 = $296.71
Easer pay $191.87 . two people, about 2 h on site (estimate) = $47.97 per person-hour
Margin after card fee $73.33 (floor $25)
Market (cited): Handy via BJ's "over 150 lbs" $189.99 . Angi via Sam's Club $149 .
  Airtasker NordicTrack $165-$230 . Thumbtack $75-$330 -> in range (premium-but-fair)
Facts: model NTL29225, not the X16 elliptical NTEL71625 . crate 445 lb (OutdoorGearLab,
  treadmillreviewguru) or 456 lb (Abt) vs 335.8 lb (Costco) . about 400-430 lb built,
  does not fold . 62 min of building for two people after a pallet jack moved the crate
  (OutdoorGearLab) . X16 manual not retrieved . some NordicTrack incline trainers need a
  dedicated 20-amp circuit (NTL291051 manual) [Estimate for X16]
Easer notes: two people; build in the final room; crate may need an appliance dolly;
  packaging breakdown, not haul-away
Price changes if: stairs        [Send reply] [Edit] [Dismiss]
```

**Sources** (investigators, 2026-12-19):
- abt.com/NordicTrack-X16-Treadmill-NTL29225/p/215798.html
- outdoorgearlab.com/reviews/fitness/treadmill/nordictrack-x16-treadmill
- treadmillreviewguru.com/nordictrack-x16-treadmill-review/
- costco.com/nordictrack-x16-treadmill.product.4000359878.html
- samsclub.com/ip/nordictrack-x16-treadmill/17123951183
- nordictrack.com/product/x16-elliptical
- bjs.com/product/handy-treadmill-assembly-services---over-150-lbs/3000000000004876289/
- samsclub.com/ip/Angi-Treadmill-Assembly/13578519200
- airtasker.com/us/assembly/nordictrack-assembly
- thumbtack.com/k/exercise-bike-assembly/
- office.manualsonline.com/manuals/mfg/nordictrack/ntl291051.html?p=9

### 9.2 Recommendation (CPO's position; the Chairman sides with it over VP Finance)
Send Josh a follow-up with the one-step catalog link and the first-booking discount applied.

**Why:**
- **The checkout must not charge more than we put in writing.** Checkout for the line alone is $329.08, which is $5.42 above the written $323.66 (Rule 9).
- **The link removes the custom-quote step he didn't take** (Rule 16).
- **Every number is server-computed:**
  - $296.71 comes from origin/main pricing code;
  - the live catalog line ($299) was checked;
  - the live /book page accepts `add` and `promo`;
  - the promo setting (WELCOME10, 10%, first booking, enabled) was read from production;
  - Josh has 0 bookings under his email.
- **He sees the total before confirming.** /book calls the promo preview with his email.
- **Margins hold:** Easer pay of $191.87 stays above $45 per person-hour at the 2-hour estimate, and the margin is $73.33.

**What would flip it:** you turn off WELCOME10, or he books under an email that already has bookings. Then honor $323.66 through the custom-quote path: you send $323.66, which the server records as subtotal $298.99 plus tax $24.67 and Easer pay $209.29.

**Steps:**
1. Check the support inbox for a reply from Josh first. His email replies don't reach the case (UNVERIFIED whether he replied).
2. Send the text below from the case's "Send an update" box. This is the same channel as Dec 10, which was delivered.
3. Move the case to Waiting for Customer (open, then acknowledged, then waiting).
4. **If he books** (manual stand-in for what the agent will carry automatically):
   - Add the owner booking note: "Two-person job. NordicTrack X16 treadmill, crate about 445 lb boxed per retailer listings (one lists 335.8 lb). Included per our Dec 10 quote: carry to the room on the same floor, assembly, leveling, test run at speed and incline, packaging breakdown (not haul-away). Build it in the final room; it does not fold."
   - Add a helper through the crew panel.
   - Which notes field the Easer sees is UNVERIFIED; check before relying on it.

**Text for Josh** (for your approval):

> Hi Josh, following up on your NordicTrack X16 treadmill. You can book it here and pick your day:
> https://www.assembleatease.com/book?add=Fitness%20Equipment%7CIncline%20trainer%20treadmill%20(NordicTrack%20X-series)%7C1&promo=WELCOME10
>
> Your total is $296.71 with tax, including 10% off your first booking. That covers carrying it to the room on the same floor, full assembly, leveling, a test run at speed and incline, and breaking down the packaging. No add-ons needed. You're charged after the treadmill is set up.
>
> If it has to go up or down stairs, reply here before you book and we'll confirm the price.
>
> The AssembleAtEase Team

**Not verified about the X16:**
- **Boxed weight:** sources disagree, 445-456 lb vs 335.8 lb.
- **The X16 manual was not opened** (403), so the official assembly time, crew size and power requirement are unknown.
- **NordicTrack's own assembly price:** unknown (the site returned 429).
- **Where he bought it:** unknown. Costco's threshold delivery leaves it at the door or garage.
- **Whether he replied by email:** unknown.
- **The production deploy equals origin/main for pricing code:** assumed. The live catalog matches.
- **The link was not clicked from here.** Loading the live page could write analytics rows to production; its format was verified in the live /book source.
- **Pay at the long end:** at 2.5 hours, pay per person falls to $38.37, below the $45 floor (estimate). Review the $299 line after the first X-series job's actual time is recorded.

### 9.3 Mark (AAE-CS-MW113CR5-84C65FF6)
- **The agent's outcome would be `needs_info`.** "Small outdoor playhouse" and "dome climbing structure" can't be priced safely without the product. The catalog has "Sandbox / outdoor playhouse" at $199 and "Monkey bars / climbing frame" at $299, but toddler units may be much smaller.
- **Ask one question.** His ZIP (Fischer) prices the same as everywhere in Texas. Whether an Easer is within travel distance is UNVERIFIED.
- **Steps:**
  1. Check the support inbox.
  2. Send the text below.
  3. Move the case to Waiting for Customer.
- His phone number appears only in the message body. You may call him; the agent never will.

**Text for Mark** (for your approval):

> Hi Mark, sorry for the slow reply. Please send us the links for the playhouse and the dome climber, and we'll reply with your price, usually within one business day.
>
> The AssembleAtEase Team

---

## D. Delivery plan, activation and three-role tests

Everything below is built now. Each PR is separate (no unrelated changes bundled) and commits on its own branch. **Nothing is pushed, opened as a PR or merged until you say push.**

| PR | Contents | Blast radius |
|---|---|---|
| 1 | Migration 145; `_lead-queue`, `_business-hours`, `_intake-risk`, `_email-quality`; Leads board; ops-alert ladder; outage helper; spam-proof and `stale_lead` fixes; contact-form bot checks; status and acknowledgement copy | Owner dashboard, owner emails, contact intake, AI close behavior, track-page copy. The RPC gains provenance (regression-tested, no behavior change). |
| 2 | `_quote-agent`, `_quote-draft`, `_ai-cost`; `_ai-agent` loop fixes; new research tools; cron; proposal card; runner skips quote leads | AI spend (capped); owner dashboard. No customer sends without your tap. |
| 3 | One-tap send: `issueQuote` extraction, proposal branch, case-reply send | Quote send path (no capture; the customer still approves); case emails |
| 4 | Proposal links in booking.js, book.html and booking items | The sacred booking path. Flag off; Article 10 authorization; e2e on a preview deploy first. |
| 5 | Automatic sending: scheduler, gates, "Prepared automatically" label, question auto-replies | Automated customer email |
| 6 | Case inbox (support inbox over IMAP) | Needs mailbox access and your consent |

**Activation order:**
1. Apply 145, then PR 1. Mark and Josh appear on the Leads board immediately.
2. PR 2 with `QUOTE_AGENT_ENABLED=true`. The backfill drafts both leads.
3. PR 3.
4. PR 4, after its e2e passes.
5. PR 5, only after the gate reads 20 sent with at least 90% unchanged.

**Three-role and Stripe checks** (Rule 13):

| Role | Check | Expected |
|---|---|---|
| Customer | Booking quote, contact quote and phone quote | Acknowledgement in seconds; price or questions the same business day; track copy true; one-step link; held, spam and blocked senders get nothing new |
| Easer | Job screen | Shows scope included, crew size, heavy-item note and on-site estimate; pay equals Easer pay, never the customer total |
| Owner | Leads board, card and controls | Chip equals rows; card numbers match checkout to the cent; Send, Edit, Dismiss, Release, Spam and Scam work; pause works instantly; cost visible; alarms arrive while the agent is paused |
| Stripe | Agent behavior | The agent makes no Stripe calls. Quote approval keeps today's manual-capture flow. |

---

## E. Backlog items to add
This audit was read-only, so these are listed here, not added.

- **P1 QUOTE-CASE-AGENT** (CEO, COO, CTO, T&S, Data): expand PRICING-AI-QUOTE-ADVISOR (line 556) to this spec, rather than creating a parallel item. Why: no standing agent; leads go unanswered.
- **P1 LEAD-QUEUE-SLA** (COO, VP Ops): one server-decided queue plus the alarm ladder for cases. Why: Mark waited 46 days.
- **P1 AI-OUTAGE-ALERT** (CTO, DevOps): ai-assist has no credit or auth alert. Why: Dec 6-7, 21 h, 257 failed runs, silent.
- **P1 AI-AGENT-FORCED-TOOL-CHOICE** (CTO): `_ai-agent.js:67` will 400 on Opus 5.5 at the last turn. Why: latent failure in the case-review path.
- **P1 CASE-SPAM-PROOF** (T&S): "spam" counts as proven for every unlinked contact-form case; `stale_lead` closes unanswered leads. Why: real leads at risk.
- **P1 QUOTE-STATUS-COPY** (seat 15, CX): unpriced quotes show "confirm your appointment shortly". Why: Article 16.
- **P1 CONTACT-FORM-BOT-CHECKS** (T&S): no honeypot or timing check. Why: 10 of 13 contact cases were pitches.
- **P1 OWNER-QUOTE-PREFILL** (Payments): browser tax math without the $5 fee. Why: Article 4; the X16 prefill and checkout disagree by $5.42.
- **P1 QUOTE-PROVENANCE** (Payments, Data): owner-typed quotes divide by 1.0825 and record no source. Why: pricing-model 9a.
- **P1 CASE-INBOX** (COO): email replies to cases are invisible. Why: we can't tell whether Josh or Mark replied.
- **P1 INCLINE-TRAINER-PRICE** (existing, line 199): change the next step to the $296.71 follow-up in section 9.
- **P1 MARK-PLAYHOUSE-LEAD** (CX): send the question in section 9.3 today.
- **P2 STALE-CARD-COPY** (seat 15): `api/chat.js:265` and the live-ops quote group still say the card is saved (stale since Oct 21).
- **P2 KNOWLEDGE-INDEX-AI-DRIFT** (Docs): line 55 and the nonexistent `reviewCaseForClosing`.
- **P2 HEAVY-ITEM-STAIRS-PRICE** (VP Finance, Ops): there is no catalog rule for stairs with items over 300 lb. The board recommends a "Heavy item stair carry (per flight)" add-on anchored at the $79 same-floor move price; this is your price decision.
- **P2 PROMO-EASER-FUNDING** (VP Finance, VP Supply): first-booking promos cut Easer pay at 70% of the discount (X16: $20.93). Decide who funds promotions.
- **P2 ANTHROPIC-SDK-UPGRADE** (CTO): `@anthropic-ai/sdk` is 0.39.0 and needs a separate PR. Why: types, streaming helpers.
- **P2 QUOTE-WIN-RATE** (Data): 1 of 7 real quote requests was approved, and 0 completed. Report by speed and price position after 20 proposals.
- **P2 TURNSTILE** (T&S): not needed now. The observed spam is human pitches. Revisit if bot volume appears; it needs a CSP change.

---

## F. UNVERIFIED

- Live Vercel values of:
  - the AI flags;
  - `PRIVATE_EASER_OFFERS_ENABLED`, `QUOTE_FEE_SCHEDULE`, `QUOTE_MIN_CONTRIBUTION_CENTS`;
  - `TURNSTILE_SECRET_KEY`.
  - All are absent from the local runtime env file.
- Whether migration 131 is applied.
- The Vercel plan's cron limit.
- Who opened Mark's case on Nov 27 and Dec 3. Who pressed Send on Dec 10 (the record shows "Owner"; per the investigators, the transcript shows a Claude Code session).
- Whether Josh or Mark replied by email, or whether you phoned Mark.
- Which booking-notes field the Easer sees, and how the crew module records a required second person.
- How `_booking-items.js` would store labor lines (PR 4).
- The support-inbox host and access.
- The Terms' wording on correcting a quote when scope differs.
- The cache-write price and the current web search price at build time.
- The X16 items listed in section 9.2.
- Whether production equals origin/main for pricing code.
- The legal conclusions in section 10 (confirm with counsel).

---

## 10. Risks, legal, and the Chairman's ruling

| Risk | Mitigation |
|---|---|
| The agent quotes a wrong price | The model never sets a price. The server re-prices at send time (409 on any change). Confidence and the market range are checked. You tap Send until the gate is earned. Automatic sending is capped at $500 with a 30-minute grace window. A quote is an offer the customer approves, and it can be changed or withdrawn before approval. |
| Prompt injection from customer text or web pages | Both are treated as data. The model has no write or send tools; its only output is a strict proposal that code validates. An `ai_instructions` signal sends the lead to review. |
| A real customer is held or blocked (false positive) | Holds never drop a request. Soft holds become review after 24 h. "Block" requires your verdict (database CHECK). One-tap release, with learning recorded. |
| The agent amplifies spam or backscatter (sends to forged addresses, hands scrapers our prices) | No replies to held leads, pitches, or emails without an MX record. Outbound is capped per day. Our prices are public anyway. |
| Personal data sent to the AI provider | Minimal fields; phone, email and street are removed from text; search queries are audited. The Privacy Notice already names Anthropic for support cases and drafting. Add: "We also use it to research the item you ask about, prepare a price for our team, and screen requests for spam and fraud. Your contact details are not used in web searches." |
| Unfounded claims | Customer text carries no product requirements without a manufacturer source. Scope never promises hardware or parts (tools only). The acknowledgement copy changes before automatic sending. Automated messages are labeled. |
| Consent: CAN-SPAM and TCPA | Replies are transactional email to the requester only. Started-quote leads are never contacted automatically. No texts or calls to numbers taken from free text; texts only through existing consented channels. |
| Automated decisions (Texas TDPSA profiling rights; small-business applicability UNVERIFIED) | No adverse action is solely automated: a person decides every hold-to-close and every block. Confirm with counsel. |
| Independent-contractor line | Easer notes describe the job and its conditions, not how to do the work. Crew pay floors protect Easers. |
| In-home heavy-item and insurance risk | Items over 300 lb are flagged, a crew of two is required, and the stairs price changes. Coverage for heavy-item damage or injury is an open question for General Counsel (UNVERIFIED). |
| Cost runaway | Per-run, per-day and per-lead search caps; budget stop; cost on every card. |
| AI outage strands leads | The alarm ladder runs without the agent. Outage emails. Cron-stall detection. |

### Chairman's final pass: what the board missed
1. **Your premise is half right.** Josh was answered (by a one-off session you directed). Mark was not. The fix that would have saved Mark needs no AI: one queue, one deadline, alarms.
2. **The alarms must not share the agent's fate.** The Dec 6-7 outage ran silent for 21 hours.
3. **The acknowledgement copy breaks when automatic sending starts.** "A real person checks your notes" would become untrue.
4. **Scope promises must reach the Easer.** The X16 reply promised a carry-in and leveling that the catalog line doesn't show.
5. **The agent must never edit the catalog.** The X16 line was added by a one-off session. The agent reports catalog gaps; you set prices.
6. **Promotions are mostly funded by Easers today.** That is a policy question, not a code default.
7. **Fast quotes also lost.** If in-range, same-day quotes keep losing after 20 proposals, the problem is price or trust, and the data seat must say so.

### Ruling
**Build the full Quote and Case Agent as specified**: migration 145 and PRs 1-6, flag-gated, one branch per PR, nothing pushed until you say push.

**Activation is ordered by risk, not ambition:**
1. Lead queue, alarm ladder, code risk scoring and outage alerts go live first.
2. The research agent goes live in propose mode next.
3. Automatic sending stays off until the code-measured gate (20 sent, 90% unchanged) is met and the acknowledgement copy is replaced.

**Overrules:**
- **The CTO's single cron.** The quote agent gets its own cron, so a two-minute web research run can never delay an Easer's message reply.
- **VP Finance's no-promo price for Josh.** The price we state must equal what checkout charges, and must not exceed what we promised.

**Today, before any code:** after checking the support inbox, you send Josh's follow-up and Mark's question (section 9).

**What would change this ruling:**
- A real customer among the first 20 holds: raise the hold thresholds before anything else.
- This agent's AI cost above $50 a month: revisit effort levels.
- Any agent price that differs from checkout by a cent: stop automatic sending until parity is fixed.

---

**Files referenced** (absolute; all read-only):
- Repo root: C:/Users/tgbiz/Handyman-marketplace (read via `git show origin/main:<path>`, commit 3feb101f).
- Exported source copies: C:/Users/tgbiz/AppData/Local/Temp/claude/be4f2a77a6991359/565842d0-9de0-40b2-8a0b-2d892dc023ad/scratchpad/quote-agent/main/
- Production read scripts:
  - C:/Users/tgbiz/AppData/Local/Temp/claude/be4f2a77a6991359/565842d0-9de0-40b2-8a0b-2d892dc023ad/scratchpad/quote-agent/design/dlib.mjs
  - d1.mjs through d15.mjs in the same folder (case events, drafts, cron outage, contact cases, promo, lead bookings, quote funnel, test-booking check, table-name check)
  - C:/Users/tgbiz/AppData/Local/Temp/claude/be4f2a77a6991359/565842d0-9de0-40b2-8a0b-2d892dc023ad/scratchpad/quote-agent/tree/price2.mjs (runs the origin/main pricing code)
- Research extract: C:/Users/tgbiz/AppData/Local/Temp/claude/be4f2a77a6991359/565842d0-9de0-40b2-8a0b-2d892dc023ad/scratchpad/quote-agent/design/x16_research_extract.txt
- Live /book snapshot: C:/Users/tgbiz/AppData/Local/Temp/claude/be4f2a77a6991359/565842d0-9de0-40b2-8a0b-2d892dc023ad/scratchpad/quote-agent/design/live_book.html