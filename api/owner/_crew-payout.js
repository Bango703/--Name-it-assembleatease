import { sendEmail, ownerEmail } from '../_email.js';
import { logActivity } from '../booking/_activity.js';
import { CREW_ROLE } from '../booking/_crew.js';
import { activeHelpers, crewPayable } from '../booking/_completion-split.js';
import { loadCurrentCompletionEvidence } from '../booking/_completion-evidence.js';
import { loadPayoutRouteHolds, PAYOUT_ROUTE_HOLD } from '../booking/_payout-route-hold.js';
import { deriveManualPayoutReadiness } from './_finance-ledger.js';
import { buildPayoutEmail } from '../booking/payout.js';
import { getAssemblerConnectAccount } from '../_stripe-connect.js';
import {
  SENDS_AUTOMATICALLY_TEXT,
  crewPayoutCeiling,
  crewPayoutRouteReady,
  crewProPayouts,
  crewProState,
  loadCrewLedger,
  transferIdFromNotes,
  verifyOwnerTransfer,
} from '../booking/_crew-payout-route.js';

/**
 * "Record payout for this pro" (the crew panel's Pay): the owner's way to pay
 * a job one person at a time by hand. Once migration 151 is applied, the
 * hourly run sends each pro on a Connect job their own transfer
 * (api/cron/release-payouts.js releaseCrewConnectPayout); the owner then
 * records a Connect pro only when that run has stopped for them (their Stripe
 * account is not ready, or Stripe refused the transfer), and never a pro the
 * run already sent. Either way one ledger row per pro is the record, so the
 * run never pays a pro the owner recorded and the owner never records a pro
 * the run paid.
 *
 * Two holds send a job here (api/booking/_payout-route-hold.js):
 *   - crew_payout_route_pending: the job has a helper. Each one-payee path
 *     would pay the lead and mark the whole job paid.
 *   - payout_exceeds_source_charge on a one-pro Connect job: the pay is larger
 *     than the card charge a transfer would be drawn on, so the hourly release
 *     holds it. The owner sends it from the Stripe Dashboard and records it.
 * The owner pays each pro outside the app (bank, or a transfer from the Stripe
 * Dashboard) and records it here.
 *
 * The record goes through record_crew_payout (migration 150), which writes one
 * payout_ledger row per pro and, for a lead with no crew row, writes that row
 * first. Its unique key (booking_id, assembler_id) is the idempotency key: a
 * second click, or a retry after a lost response, finds the row and reports it
 * rather than paying twice (Article 6). Before migration 150 the function is
 * 077's, which cannot write a lead row, stores no reimbursement and keeps tax
 * in platform revenue, so nothing is recorded until 150 is applied.
 *
 * Every payout gate of the manual path applies (deriveManualPayoutReadiness):
 * payment captured, no dispute, no owner pause, no open financial operation,
 * completion evidence, no open return visit or damage review. Its rail holds
 * describe the one-payee paths, not this one, and are not applied here.
 */
export const CREW_PAYOUT_METHODS = Object.freeze(['manual', 'stripe_dashboard', 'ach', 'zelle', 'paypal', 'check']);
export const CREW_PAYOUT_MIGRATION = 150;

const RAIL_HOLDS = new Set(['stripe_connect_path', 'payout_mode_missing']);
const money = cents => `$${(Number(cents || 0) / 100).toFixed(2)}`;
const MIGRATION_REQUIRED_TEXT = 'Recording a payout here needs database migration 150. Run it, then record the payout. Nothing was recorded.';

/**
 * Pure. Whether this pro can be recorded as paid, and for how much.
 * routeHolds: the booking's payout-route holds (loadPayoutRouteHolds).
 * migrationReady: migration 150 is recorded in platform_schema_state.
 * routeReady: migration 151 is recorded. ledger: the booking's payout_ledger
 * rows (what each recorded pro was paid). connectReady: this pro's Stripe
 * account can take a transfer (true, false, or null when unknown).
 * @returns {{ ok: true, amountCents: number, role: string, shareCapped: boolean, leadRowMissing: boolean }
 *          | { ok: false, status: number, code: string, error: string, holdReasons?: string[] }}
 */
export function crewPayoutGate({
  booking, crew = [], easerId, method, notes, hasCurrentCompletionEvidence = false, routeHolds = [], migrationReady = true,
  routeReady = false, ledger = null, connectReady = null,
} = {}) {
  const refuse = (status, code, error, extra = {}) => ({ ok: false, status, code, error, ...extra });
  if (!booking?.id) return refuse(404, 'BOOKING_NOT_FOUND', 'Booking not found.');
  if (!easerId) return refuse(400, 'EASER_REQUIRED', 'Choose the pro to record.');
  if (!CREW_PAYOUT_METHODS.includes(method)) {
    return refuse(400, 'PAYOUT_METHOD_INVALID', 'Choose how they were paid: manual, ACH, Zelle, PayPal, check or Stripe Dashboard.');
  }
  if (String(notes || '').trim().length < 3) {
    return refuse(400, 'PAYOUT_REFERENCE_REQUIRED', 'Add the transfer ID or payment reference.');
  }
  if (booking.status !== 'completed') {
    return refuse(409, 'NOT_COMPLETED', 'Only a completed job can be paid.');
  }
  const holds = Array.isArray(routeHolds) ? routeHolds : [];
  if (holds.some(h => h?.code === PAYOUT_ROUTE_HOLD.UNCHECKED.code)) {
    return refuse(503, PAYOUT_ROUTE_HOLD.UNCHECKED.code, 'The crew or extra work on this job could not be read, so nothing was recorded. Try again in a minute.');
  }
  const helpers = activeHelpers(crew);
  const oversizeSolo = !helpers.length && holds.some(h => h?.code === PAYOUT_ROUTE_HOLD.SOURCE_CHARGE.code);
  if (!helpers.length && !oversizeSolo) {
    return refuse(409, 'NOT_A_CREW_JOB', 'This job has one pro. Record the payout from Payouts.');
  }
  if (String(booking.payout_status || '').toLowerCase() === 'paid') {
    return refuse(409, 'ALREADY_PAID', 'Every pro on this job is already recorded as paid.');
  }

  const isLead = easerId === booking.assembler_id;
  // With migration 151 the job boost is split between the pros by their pay.
  const payable = crewPayable(booking, crew, { splitBoost: routeReady === true, ledger });
  const target = isLead ? payable.lead : payable.helpers.find(h => h.easerId === easerId) || null;
  if (!target) return refuse(409, 'NOT_ON_JOB', 'That pro is not on this job.');
  if (target.paid) return refuse(409, 'ALREADY_RECORDED', 'This pro is already recorded as paid.');
  // The hourly run already sent this pro their pay (migration 151).
  if (target.row?.stripe_transfer_id) {
    return refuse(409, 'ALREADY_SENT', `Stripe already sent this pro's pay (${target.row.stripe_transfer_id}). Nothing was recorded.`);
  }
  // On the Connect rail with 151 applied, the hourly run pays each pro. The
  // owner records a pro by hand only when that run has stopped for them, so
  // the run and the owner never both pay one pro.
  if (routeReady === true && booking.payout_mode_snapshot === 'stripe_connect') {
    const state = crewProState({ ...target, paid: false }, { routeReady: true, connectMode: true, connectReady });
    if (!state.ownerMayRecord) {
      return refuse(409, 'SENDS_AUTOMATICALLY', SENDS_AUTOMATICALLY_TEXT);
    }
  }

  // A lead row that disagrees with the booking is not guessed at.
  if (isLead && target.row && Number(target.row.due_cents || 0) !== target.shareCents) {
    return refuse(409, 'LEAD_DUE_MISMATCH', `The lead's pay is ${money(target.shareCents)} on the booking and ${money(target.row.due_cents)} on the crew. Nothing was recorded.`);
  }
  const amountCents = target.payableCents;
  if (amountCents <= 0) return refuse(409, 'NOTHING_OWED', 'Nothing is owed to this pro on this job.');
  // With 151, what is recorded plus this pro never passes what the job owes.
  if (routeReady === true && Array.isArray(ledger)) {
    const everyone = crewProPayouts(booking, crew, { splitBoost: true, ledger });
    const ceiling = crewPayoutCeiling(booking, everyone, [{ amountCents }], ledger);
    if (!ceiling.ok) return refuse(409, 'PAYOUT_CEILING', ceiling.reason.replace('Nothing was sent.', 'Nothing was recorded.'));
  }

  if (!migrationReady) return refuse(409, 'MIGRATION_150_REQUIRED', MIGRATION_REQUIRED_TEXT);

  const readiness = deriveManualPayoutReadiness(booking, { owed: amountCents, hasCurrentCompletionEvidence });
  const reasons = readiness.holdCodes
    .map((code, i) => ({ code, reason: readiness.holdReasons[i] }))
    .filter(({ code }) => !RAIL_HOLDS.has(code))
    // pending or partial is exactly the state a crew job is in mid-payment.
    .filter(({ code }) => !(code === 'payout_state_reconciliation'
      && ['pending', 'partial'].includes(String(booking.payout_status || '').toLowerCase())));
  if (reasons.length) {
    return refuse(409, reasons[0].code, reasons[0].reason, { holdReasons: reasons.map(r => r.reason) });
  }
  return {
    ok: true,
    amountCents,
    bonusCents: target.bonusCents || 0,
    role: isLead ? CREW_ROLE.LEAD : CREW_ROLE.HELPER,
    shareCapped: isLead && payable.shareCapped,
    leadRowMissing: isLead && payable.leadRowMissing,
  };
}

/** Migration 150 is applied: true, false, or null when it could not be read. */
async function crewPayoutMigrationReady(sb) {
  try {
    const { data, error } = await sb.from('platform_schema_state')
      .select('migration_number')
      .eq('migration_number', CREW_PAYOUT_MIGRATION)
      .maybeSingle();
    if (error) return null;
    return Boolean(data);
  } catch {
    return null;
  }
}

async function findLedgerRow(sb, bookingId, easerId) {
  const { data, error } = await sb.from('payout_ledger')
    .select('booking_id, assembler_id, payout_amount, payout_method, payout_notes, recorded_at')
    .eq('booking_id', bookingId)
    .eq('assembler_id', easerId)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

/**
 * Record one pro's payout. Idempotent: an existing ledger row for this pro on
 * this booking is returned as alreadyRecorded, before or after the RPC.
 */
export async function recordCrewPayout(sb, { booking, crew, easerId, method, notes, easer = null, stripe = null }) {
  const cleanNotes = String(notes || '').trim().slice(0, 300);

  let existing;
  try {
    existing = await findLedgerRow(sb, booking.id, easerId);
  } catch (ledgerError) {
    console.error('[crew-payout] ledger read failed:', ledgerError?.message || ledgerError);
    return { ok: false, status: 503, code: 'LEDGER_UNAVAILABLE', error: 'The payout record could not be read, so nothing was recorded. Try again in a minute.' };
  }
  if (existing) return { ok: true, alreadyRecorded: true, ledger: existing, amountCents: Number(existing.payout_amount || 0) };

  let evidence;
  try {
    evidence = await loadCurrentCompletionEvidence(sb, booking, {
      select: 'id, evidence_type, uploaded_by, uploaded_on_behalf_of, created_at',
      allowHistoricalOwnerManual: true,
      requireAllPhotos: Boolean(booking.evidence_requested_at),
      acceptSuppliedOnBehalf: true,
    });
  } catch (evidenceError) {
    evidence = { error: evidenceError };
  }
  if (evidence?.error) {
    return { ok: false, status: 503, code: 'EVIDENCE_UNAVAILABLE', error: 'Completion photos could not be checked, so nothing was recorded. Try again in a minute.' };
  }
  const hasCurrentCompletionEvidence = !booking.evidence_requested_at || Boolean(evidence?.satisfied);

  const migrationReady = await crewPayoutMigrationReady(sb);
  if (migrationReady == null) {
    return { ok: false, status: 503, code: 'SCHEMA_STATE_UNAVAILABLE', error: 'The database version could not be checked, so nothing was recorded. Try again in a minute.' };
  }
  // Never throws: an unreadable crew or change order comes back as a hold.
  // These are facts about the job (a helper, pay larger than its charge); on
  // the Connect rail with 151 they are a route rather than a hold, and
  // crewProState decides, per pro, whether the owner may record.
  const routeHolds = (await loadPayoutRouteHolds(sb, [booking])).get(booking.id) || [];
  // Migration 151 (per-pro transfers). Unreadable is refused, never guessed:
  // 150's rules would put the whole boost on the lead of a job that 151 pays
  // by its split.
  let routeReady = false;
  if (migrationReady) {
    const ready = await crewPayoutRouteReady(sb);
    if (ready == null) {
      return { ok: false, status: 503, code: 'SCHEMA_STATE_UNAVAILABLE', error: 'The database version could not be checked, so nothing was recorded. Try again in a minute.' };
    }
    routeReady = ready;
  }
  // What each recorded pro was paid, so this pro's part of the boost is what
  // the others' records left (crewPayable).
  let ledger = null;
  if (routeReady) {
    try {
      ledger = (await loadCrewLedger(sb, [booking.id])).get(booking.id) || [];
    } catch (ledgerError) {
      console.error('[crew-payout] ledger read failed:', ledgerError?.message || ledgerError);
      return { ok: false, status: 503, code: 'LEDGER_UNAVAILABLE', error: 'The payout record could not be read, so nothing was recorded. Try again in a minute.' };
    }
  }
  const connect = routeReady && booking.payout_mode_snapshot === 'stripe_connect'
    ? await getAssemblerConnectAccount(sb, easerId)
    : null;
  const connectReady = connect ? (connect.ok ? true : connect.reason === 'profile-query-failed' ? null : false) : null;

  const gate = crewPayoutGate({ booking, crew, easerId, method, notes: cleanNotes, hasCurrentCompletionEvidence, routeHolds, migrationReady, routeReady, ledger, connectReady });
  if (!gate.ok) return gate;

  // A transfer id in the reference is stored as this pro's transfer only once
  // Stripe confirms it went to their account for this amount.
  let transferId = null;
  if (routeReady && method === 'stripe_dashboard') {
    const typed = transferIdFromNotes(cleanNotes);
    if (typed) {
      const account = connect || await getAssemblerConnectAccount(sb, easerId);
      const checked = await verifyOwnerTransfer(stripe, typed, { accountId: account?.accountId || null, amountCents: gate.amountCents });
      if (!checked.ok) return checked;
      transferId = typed;
    }
  }

  const { data, error } = await sb.rpc('record_crew_payout', {
    p_booking_id: booking.id,
    p_easer_id: easerId,
    p_amount_cents: gate.amountCents,
    p_notes: cleanNotes,
    p_recorded_by: 'owner',
    p_payout_method: method,
    // 151's arguments, sent only once it is applied: 150's function has six.
    ...(routeReady ? {
      p_bonus_cents: gate.bonusCents,
      p_transfer_id: transferId,
    } : {}),
  });
  if (error) {
    // A retry that lost the race to its own first attempt finds the row.
    const after = await findLedgerRow(sb, booking.id, easerId).catch(() => null);
    if (after) return { ok: true, alreadyRecorded: true, ledger: after, amountCents: Number(after.payout_amount || 0) };
    return { ok: false, status: 409, code: error.code === '23505' ? 'ALREADY_RECORDED' : 'PAYOUT_NOT_RECORDED', error: error.message || 'The payout was not recorded.' };
  }
  const result = Array.isArray(data) ? data[0] : data;

  const name = easer?.full_name || (gate.role === CREW_ROLE.LEAD ? booking.assembler_name : null) || 'Easer';
  await logActivity(sb, {
    bookingId: booking.id,
    eventType: 'crew_payout_recorded',
    actorType: 'owner',
    actorName: 'Owner',
    description: `Payout recorded: ${money(gate.amountCents)} to ${name} (${gate.role}, ${method === 'stripe_dashboard' ? 'Stripe Dashboard' : 'manual'}) — ${cleanNotes}`
      + (gate.shareCapped ? " The lead's share was capped at the job's pay less the helpers'." : ''),
    metadata: { easerId, role: gate.role, amountCents: gate.amountCents, method, bookingPayoutStatus: result?.out_booking_state ?? null, shareCapped: gate.shareCapped, leadRowWritten: gate.leadRowMissing },
  }).catch(() => {});

  let emailDelivered = null;
  if (easer?.email) {
    const sent = await sendEmail({
      to: easer.email,
      replyTo: ownerEmail(),
      subject: `Your payment is on the way: ${money(gate.amountCents)} for ${booking.service || 'your job'}`,
      // The one payout email (api/booking/payout.js), so a crew pro reads the
      // same notice as a solo Easer.
      html: buildPayoutEmail({
        firstName: (easer.full_name || 'there').split(' ')[0],
        ref: booking.ref,
        service: booking.service,
        date: booking.date,
        payoutDisplay: money(gate.amountCents),
        notes: cleanNotes,
        method: method === 'stripe_dashboard' ? 'Stripe' : method,
      }),
      meta: { bookingId: booking.id, notificationType: 'easer_payout_recorded', recipientType: 'easer', recipientUserId: easerId, disableDedupe: true },
    }).catch(err => ({ ok: false, error: err?.message || String(err) }));
    emailDelivered = sent?.ok === true;
  }

  return {
    ok: true,
    alreadyRecorded: false,
    amountCents: gate.amountCents,
    role: gate.role,
    shareCapped: gate.shareCapped,
    bookingPayoutStatus: result?.out_booking_state ?? null,
    emailDelivered,
  };
}
