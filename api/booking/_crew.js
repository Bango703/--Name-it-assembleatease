import { computeBookingSplitFromSnapshot } from '../_source-of-truth.js';
import { readinessError } from '../_easer-readiness.js';
import { changeOrderSplitAddition } from './_change-orders.js';

/**
 * THE crew module. Who is on a booking, and what each person earns.
 *
 * WHY IT EXISTS
 * bookings.assembler_id answers "who is on this job" in 276 places across 63
 * files. The moment a second person can be on a job, that question has a
 * different answer, and 276 call sites cannot each be taught the new rule —
 * that is precisely how "two places holding one fact" happens (Article 1).
 *
 * So the rule lives here, once:
 *   - assembler_id remains the LEAD. It is not deprecated, not widened, not
 *     shadowed. Dispatch, acceptance, completion, and acceptance-rate all
 *     continue to key off it, unchanged.
 *   - booking_crew answers "who else", and what each person is owed.
 *   - A lead crew row exists only where one was written: migration 077
 *     backfilled the bookings assigned at the time, and add_booking_crew_member
 *     (migration 150) writes it when the first helper joins a booking that has
 *     none, record_crew_payout writes it when the lead is paid without one, and
 *     migration 151 backfilled it for settled completed jobs and for one-pro
 *     Connect jobs paid one pro at a time. A booking with no helper usually has
 *     no crew rows at all, so every reader treats "no lead row" as "the lead is
 *     assembler_id, owed the pool".
 *   - Migration 151 gives each row its own payout facts (CREW_TRANSFER_COLUMNS);
 *     api/booking/_crew-payout-route.js decides them.
 *
 * THIS MODULE NEVER WRITES. It loads, it computes, it decides eligibility. The
 * handler performs the write and the RPC owns the money, so there is exactly one
 * transactional path per financial fact (Article 5).
 */

export const CREW_ROLE = Object.freeze({
  LEAD: 'lead',
  HELPER: 'helper',
});

export const CREW_PAYOUT_STATUS = Object.freeze({
  OWED: 'owed',
  PAID: 'paid',
  VOID: 'void',
});

/**
 * Whose money paid this person. This is not bookkeeping trivia: it is the
 * difference between a labor cost and a margin write-off, and the financial
 * dashboard cannot tell contribution from loss without it.
 */
export const CREW_FUNDING = Object.freeze({
  /** Split out of the existing Easer pool. Platform margin unchanged. */
  LABOR_POOL: 'labor_pool',
  /** The customer approved and paid for extra scope. */
  CHANGE_ORDER: 'change_order',
  /**
   * HISTORICAL ONLY — the platform absorbing a helper's pay out of margin.
   * Migration 077's CHECK constraint still permits the value so old rows stay
   * readable, but no new row may be written with it. See ALLOWED_NEW_FUNDING.
   */
  PLATFORM_MARGIN: 'platform_margin',
});

/**
 * What may fund a crew member being added TODAY.
 *
 * The owner's ruling, and it is a pricing rule rather than a payments one:
 * "If a job requires 2 people then the cost of the job is not enough. The owner
 * will not take a loss."
 *
 * On a $280 job the platform keeps $77.60. A $60 helper leaves $17.60 — six
 * percent. Funding crew from margin turns a mispriced service into a silent,
 * per-job write-off that never shows up as the pricing problem it actually is.
 * So there are exactly two honest sources: divide the pay the job already
 * carries, or have the customer approve and pay for the extra scope.
 */
export const ALLOWED_NEW_FUNDING = Object.freeze([
  CREW_FUNDING.LABOR_POOL,
  CREW_FUNDING.CHANGE_ORDER,
]);

export function fundingIsAllowedForNewCrew(funding) {
  return ALLOWED_NEW_FUNDING.includes(funding);
}

/** Statuses after which adding crew creates a NEW obligation rather than a split. */
const PAYOUT_SETTLED = new Set(['paid', 'partial']);

// ── Loading ─────────────────────────────────────────────────────────────────

const CREW_BASE_COLUMNS = 'id, booking_id, easer_id, role, due_cents, fee_pct_snapshot, funded_from, payout_status, added_by, added_reason, added_at, removed_at, removed_reason';
/** Migration 151: each pro's own payout (api/booking/_crew-payout-route.js). */
export const CREW_TRANSFER_COLUMNS = 'stripe_transfer_id, transfer_status, transfer_created_at, source_charge_id, paid_at, transfer_last_error, transfer_revision';

function isMissingCrewColumn(error) {
  const code = String(error?.code || '');
  return code === '42703' || code === 'PGRST204'
    || /column .* does not exist|could not find the .* column/i.test(String(error?.message || ''));
}

/**
 * THE crew loader. Every consumer reads through this so no handler grows its own
 * inline query with its own idea of which rows count.
 *
 * Removed rows are excluded by default — they are audit history, not crew.
 *
 * strict: a failed read throws instead of answering "no crew". For callers
 * that move money by who is on the job (the tip split, api/booking/_tips.js),
 * where "no crew" would pay the lead a helper's share. A missing booking_crew
 * table still answers "no crew": there can be none.
 *
 * @returns {Promise<Map<string, Array>>} bookingId -> crew rows, lead first
 */
export async function loadCrew(bookingIds, { sb, includeRemoved = false, strict = false } = {}) {
  const ids = [...new Set((Array.isArray(bookingIds) ? bookingIds : [bookingIds]).filter(Boolean))];
  const byBooking = new Map(ids.map(id => [id, []]));
  if (!ids.length || !sb) return byBooking;

  const select = columns => {
    let query = sb.from('booking_crew').select(columns).in('booking_id', ids);
    if (!includeRemoved) query = query.is('removed_at', null);
    return query;
  };
  // Each pro's own transfer (migration 151). Before it is applied the columns
  // do not exist and the crew is read without them, so nothing that reads the
  // crew stops working; the payout route reads platform_schema_state and does
  // not send per-pro transfers until 151 is recorded.
  let { data, error } = await select(`${CREW_BASE_COLUMNS}, ${CREW_TRANSFER_COLUMNS}`);
  if (error && isMissingCrewColumn(error)) {
    ({ data, error } = await select(CREW_BASE_COLUMNS));
  }
  if (error) {
    const missingTable = error.code === '42P01' || error.code === 'PGRST205'
      || (/booking_crew/.test(error.message || '') && /does not exist|schema cache/.test(error.message || ''));
    if (strict && !missingTable) throw new Error(`Crew could not be read: ${error.message || error.code || 'unknown error'}`);
    // A crew lookup failure must not blank out a booking view. Callers get empty
    // crew and the booking still renders from assembler_id.
    console.error('[crew] load failed:', error?.message || error);
    return byBooking;
  }

  for (const row of data || []) {
    if (!byBooking.has(row.booking_id)) byBooking.set(row.booking_id, []);
    byBooking.get(row.booking_id).push(row);
  }
  for (const rows of byBooking.values()) {
    rows.sort((a, b) => {
      if (a.role !== b.role) return a.role === CREW_ROLE.LEAD ? -1 : 1;
      return String(a.added_at || '').localeCompare(String(b.added_at || ''));
    });
  }
  return byBooking;
}

// ── Access ──────────────────────────────────────────────────────────────────

/**
 * Is this user on this booking? Replaces the hand-written
 * `booking.assembler_id !== user.id` gate at every Easer route.
 *
 * Falls back to assembler_id when crew is unavailable, so a crew-table outage
 * degrades to today's behaviour rather than locking the lead out of their own
 * job. It can only ever GRANT what the old check granted, never less.
 */
export function easerIsOnBooking(booking, crew, userId) {
  if (!userId) return false;
  if (booking?.assembler_id && booking.assembler_id === userId) return true;
  // A historical lead row is an earnings record, never authority to keep
  // reading a booking after its current lead changes.
  return (crew || []).some(row => row.easer_id === userId && row.role === CREW_ROLE.HELPER && !row.removed_at);
}

/**
 * Completion, capture, and status transitions stay with the LEAD alone.
 *
 * Not a limitation — a deliberate one. Capture is guarded by a single
 * financial_operation_key; letting two people race to complete the same job is
 * how a double capture or a lost reservation happens. Helpers upload evidence
 * and message; exactly one person ends the job.
 */
export function easerMayCompleteBooking(booking, userId) {
  return Boolean(userId && booking?.assembler_id === userId);
}

export function crewRoleFor(booking, crew, userId) {
  if (booking?.assembler_id === userId) return CREW_ROLE.LEAD;
  const row = (crew || []).find(r => r.easer_id === userId && r.role === CREW_ROLE.HELPER && !r.removed_at);
  return row ? row.role : null;
}

// ── Money ───────────────────────────────────────────────────────────────────

/**
 * The labor pool for a booking — the whole amount available to pay people,
 * before it is divided. Reads the canonical split so the crew can never invent
 * its own fee maths.
 *
 * changeOrderRows: the booking's change orders. Authorized and captured extra
 * work adds its subtotal to the pool at the same Easer share as the booking
 * (the split itself decides that share; nothing here restates it), and its tax
 * stays out. Omitted, the pool is the base booking alone, exactly as before.
 * The crew panel, the add_booking_crew_member ceiling, the Easer app and
 * completion all read the pool through here.
 */
export function laborPoolCents(booking, changeOrderRows = null) {
  if (!booking) return 0;
  const extra = changeOrderSplitAddition(booking, changeOrderRows);
  // null stays null: the split reads total_price when nothing was charged yet,
  // and turning null into a number would change which one it reads.
  const charged = booking.amount_charged ?? null;
  const total = booking.total_price ?? null;
  const split = computeBookingSplitFromSnapshot({
    amountChargedCents: charged == null ? null : Number(charged) + extra.totalCents,
    totalPriceCents: total == null ? (extra.totalCents ? extra.totalCents : null) : Number(total) + extra.totalCents,
    taxCents: (booking.tax_amount || 0) + extra.taxCents,
    feePct: booking.easer_fee_pct_snapshot ?? null,
    assemblecashRedeemedCents: booking.assemblecash_redeemed_cents || 0,
    reviewRewardDiscountCents: booking.review_reward_discount_cents || 0,
    giftCardAppliedCents: booking.gift_card_applied_cents || 0,
  });
  return Math.max(0, split.assemblerDueCents || 0);
}

/**
 * Propose how the pool divides once `addingCount` more people join.
 *
 * PROPOSES. Does not apply. The caller shows this to the owner and the owner
 * confirms, because of one fact that outranks convenience:
 *
 *   The lead's earnings were snapshotted when they accepted
 *   (easer_estimated_due_snapshot). Splitting the pool automatically would
 *   silently reduce a number already promised to a contractor. Rule 10 says an
 *   Easer must always know what they will earn; Article 16 says the UI must
 *   never assert what it has not verified. So the reduction is computed, named,
 *   and surfaced — never applied behind the owner's back.
 *
 * Remainder cents go to the lead so the pool always divides exactly and no cent
 * is created or destroyed.
 *
 * @returns {{
 *   poolCents: number,
 *   headcount: number,
 *   perPersonCents: number,
 *   allocations: Array<{ easerId: string|null, role: string, dueCents: number, deltaCents: number }>,
 *   leadReductionCents: number,
 *   reducesExistingPay: boolean,
 * }}
 */
export function proposeEvenSplit({ booking, crew = [], addingCount = 1, changeOrderRows = null } = {}) {
  const pool = laborPoolCents(booking, changeOrderRows);
  const active = (crew || []).filter(r => !r.removed_at && r.payout_status !== CREW_PAYOUT_STATUS.VOID);
  // No lead row yet: the lead is still on the job and owed the whole pool, so
  // they are counted. Without this the first helper was proposed the entire
  // pool and the lead nothing. add_booking_crew_member writes the row.
  if (booking?.assembler_id && !active.some(r => r.role === CREW_ROLE.LEAD)) {
    active.unshift({ easer_id: booking.assembler_id, role: CREW_ROLE.LEAD, due_cents: pool, virtual: true });
  }
  const headcount = active.length + Math.max(0, addingCount);

  if (headcount <= 0) {
    return { poolCents: pool, headcount: 0, perPersonCents: 0, allocations: [], leadReductionCents: 0, reducesExistingPay: false };
  }

  const perPerson = Math.floor(pool / headcount);
  const remainder = pool - perPerson * headcount;

  const allocations = [];
  let leadReduction = 0;

  for (const row of active) {
    const isLead = row.role === CREW_ROLE.LEAD;
    const due = perPerson + (isLead ? remainder : 0);
    const delta = due - Number(row.due_cents || 0);
    if (isLead && delta < 0) leadReduction = -delta;
    allocations.push({ easerId: row.easer_id, role: row.role, dueCents: due, deltaCents: delta });
  }
  for (let i = 0; i < Math.max(0, addingCount); i += 1) {
    allocations.push({ easerId: null, role: CREW_ROLE.HELPER, dueCents: perPerson, deltaCents: perPerson });
  }

  return {
    poolCents: pool,
    headcount,
    perPersonCents: perPerson,
    allocations,
    leadReductionCents: leadReduction,
    reducesExistingPay: allocations.some(a => a.easerId && a.deltaCents < 0),
  };
}

/**
 * THE Job Boost split. A boost belongs to the job, so on a crew job it is
 * divided between the pros in the same proportions as their pay: each helper
 * gets floor(boost * their share / all shares), and the lead gets the rest,
 * so no cent is created or lost. Without a helper, or with no shares to
 * divide by, the lead gets the whole boost, exactly as before.
 *
 * shares: [{ easerId, role, shareCents }], lead first.
 * @returns {Map<string, number>} easerId -> boost cents
 */
export function splitBoostByShares(bonusCents, shares) {
  const bonus = Math.max(0, Math.round(Number(bonusCents) || 0));
  const list = (Array.isArray(shares) ? shares : []).filter(s => s?.easerId);
  const out = new Map(list.map(s => [s.easerId, 0]));
  if (!list.length || bonus === 0) return out;
  const lead = list.find(s => s.role === CREW_ROLE.LEAD) || list[0];
  const total = list.reduce((sum, s) => sum + Math.max(0, Math.round(Number(s.shareCents) || 0)), 0);
  if (total <= 0) { out.set(lead.easerId, bonus); return out; }
  let given = 0;
  for (const s of list) {
    if (s === lead) continue;
    const part = Math.floor(bonus * Math.max(0, Math.round(Number(s.shareCents) || 0)) / total);
    out.set(s.easerId, part);
    given += part;
  }
  out.set(lead.easerId, bonus - given);
  return out;
}

// ── Eligibility ─────────────────────────────────────────────────────────────

/**
 * May this Easer be added to this booking, and how is it funded?
 *
 * The readiness argument is passed in rather than fetched, so this stays pure
 * and the caller uses the ONE canonical getEaserReadiness(). Adding crew must
 * never become a back door around identity verification and the contractor
 * agreement — two unvetted people in a customer's home is the failure this
 * check exists to prevent.
 *
 * @param {object} args
 * @param {object} args.booking
 * @param {Array}  args.crew        Active crew rows.
 * @param {string} args.easerId
 * @param {object} args.readiness   Result of getEaserReadiness() for that Easer.
 * @returns {{ ok: boolean, reason?: string, message?: string, defaultFunding?: string, createsNewObligation?: boolean }}
 */
export function crewEligibility({ booking, crew = [], easerId, readiness } = {}) {
  if (!booking?.id) {
    return { ok: false, reason: 'no_booking', message: 'Booking not found.' };
  }
  if (!easerId) {
    return { ok: false, reason: 'no_easer', message: 'Select an Easer to add.' };
  }
  if (!booking.assembler_id) {
    return {
      ok: false,
      reason: 'no_lead',
      message: 'Assign a lead Easer before adding anyone else to this job.',
    };
  }
  if (booking.assembler_id === easerId || (crew || []).some(r => r.easer_id === easerId && !r.removed_at)) {
    return { ok: false, reason: 'already_on_job', message: 'That Easer is already on this job.' };
  }
  // getEaserReadiness() returns `isReady` + `missingItems`. Reading a `ready`
  // field that does not exist would make every READY Easer look unready, so this
  // uses the canonical shape and the canonical message builder — the same one the
  // dispatch and assignment paths use — rather than inventing a second wording
  // for the same refusal (Article 16).
  if (!readiness || readiness.isReady !== true) {
    return {
      ok: false,
      reason: 'not_ready',
      message: readinessError(readiness) || 'That Easer is not cleared for jobs yet.',
    };
  }
  if (['cancelled', 'declined', 'refunded'].includes(String(booking.status || ''))) {
    return {
      ok: false,
      reason: 'terminal_booking',
      message: `This booking is ${booking.status}. Nobody can be added to it.`,
    };
  }

  // Owner's ruling: a COMPLETED job takes no new crew and no new split.
  //
  // The work is done and the lead earned the whole amount by doing it. Splitting
  // after the fact would retroactively cut pay for labour already performed —
  // which is not a payments adjustment, it is taking back money someone worked
  // for. Whether the payout has been recorded yet is irrelevant: completion is
  // the line, not settlement.
  if (String(booking.status || '') === 'completed') {
    return {
      ok: false,
      reason: 'booking_completed',
      message: 'This job is completed. Crew and pay splits are locked once the work is done — '
        + 'the Easer who did it keeps the full amount.',
    };
  }

  // Once a payout is recorded the pool is no longer divisible — somebody has
  // already been handed their share, and money that has left cannot be re-split.
  //
  // The old behaviour here was to fall back to platform_margin. That is exactly
  // the silent write-off the owner ruled out, so this now REFUSES and names the
  // only honest route: the customer approves and pays for the extra scope.
  if (PAYOUT_SETTLED.has(String(booking.payout_status || ''))) {
    return {
      ok: false,
      reason: 'payout_settled',
      message: 'This job\'s Easer pay has already been paid out, so it cannot be re-split. '
        + 'To bring someone else in, raise a change order the customer approves.',
    };
  }

  return { ok: true, defaultFunding: CREW_FUNDING.LABOR_POOL, createsNewObligation: false };
}

/**
 * What each person is left with once the pool is divided.
 *
 * Surfaced because the owner's own rule implies it: if a job needs two people,
 * the job is underpriced. The split is where that becomes visible — $181 is a
 * fair day; $90 each may not be worth either Easer's time, and an Easer who
 * feels underpaid declines the next one. This reports the number rather than
 * inventing a threshold to judge it by.
 */
export function splitPressure({ booking, crew = [], addingCount = 1, changeOrderRows = null } = {}) {
  const proposal = proposeEvenSplit({ booking, crew, addingCount, changeOrderRows });
  const soloPool = laborPoolCents(booking, changeOrderRows);
  return {
    perPersonCents: proposal.perPersonCents,
    headcount: proposal.headcount,
    soloPoolCents: soloPool,
    // True whenever a split is happening at all — the owner asked for this to be
    // read as a pricing signal, not a payments one.
    underpricedSignal: proposal.headcount > 1,
  };
}

// ── Reporting ───────────────────────────────────────────────────────────────

/** Owner-facing totals for one booking's crew. */
export function summarizeCrew(crew = []) {
  const active = crew.filter(r => !r.removed_at && r.payout_status !== CREW_PAYOUT_STATUS.VOID);
  const owed = active.filter(r => r.payout_status === CREW_PAYOUT_STATUS.OWED);
  return {
    headcount: active.length,
    isCrewJob: active.length > 1,
    totalDueCents: active.reduce((sum, r) => sum + Number(r.due_cents || 0), 0),
    owedCents: owed.reduce((sum, r) => sum + Number(r.due_cents || 0), 0),
    owedCount: owed.length,
    allPaid: active.length > 0 && owed.length === 0,
    fromMarginCents: active
      .filter(r => r.funded_from === CREW_FUNDING.PLATFORM_MARGIN)
      .reduce((sum, r) => sum + Number(r.due_cents || 0), 0),
  };
}
