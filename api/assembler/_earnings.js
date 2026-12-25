import { easerPauseMessage } from '../_payout-pause.js';
import { chicagoDateIso } from '../_source-of-truth.js';
import { isBankBusinessDay, nextBankBusinessDay } from '../_bank-holidays.js';

// Contractor Agreement 3.10 (version 2026-10-18): "The Company will show the
// reason for a hold in the Easer dashboard." The holds 3.10 names (a customer
// report, a damage claim, a refund, a card dispute) state their ground in
// plain words. The rest are our own bookkeeping and stay generic: the Easer
// cannot act on them and we clear them ourselves.
const HOLD_COPY = {
  offline_payment_not_verified: {
    code: 'on_hold',
    label: 'On Hold',
    message: "Your payout is temporarily on hold. We'll notify you when its status changes.",
  },
  customer_payment_uncaptured: {
    code: 'on_hold',
    label: 'On Hold',
    message: "Your payout is temporarily on hold. We'll notify you when its status changes.",
  },
  cancellation_payment_uncaptured: {
    code: 'on_hold',
    label: 'On Hold',
    message: "Your payout is temporarily on hold. We'll notify you when its status changes.",
  },
  completion_evidence_missing: {
    code: 'action_required',
    label: 'Action Required',
    message: 'Upload a completion photo to continue your payout.',
  },
  refund_review_incomplete: {
    code: 'on_hold',
    label: 'On Hold',
    message: 'The customer received a refund on this job. Your payout is on hold while we review it.',
  },
  damage_review_open: {
    code: 'on_hold',
    label: 'On Hold',
    message: 'A damage report on this job is being reviewed. Your payout is on hold until the review is finished.',
  },
  damage_review_incomplete: {
    code: 'on_hold',
    label: 'On Hold',
    message: 'A damage report on this job is being reviewed. Your payout is on hold until the review is finished.',
  },
  customer_dispute_open: {
    code: 'on_hold',
    label: 'On Hold',
    message: 'The customer disputed the card payment for this job. Your payout is on hold until the dispute is closed.',
  },
  // The message comes from the ground the pause was placed for; see
  // holdMessage below and api/_payout-pause.js.
  owner_payout_paused: {
    code: 'on_hold',
    label: 'On Hold',
    message: null,
  },
  financial_reconciliation_open: {
    code: 'on_hold',
    label: 'On Hold',
    message: "Your payout is temporarily on hold. We'll notify you when its status changes.",
  },
  return_visit_open: {
    code: 'action_required',
    label: 'Action Required',
    message: 'Complete the remaining work before this amount becomes payable.',
  },
  stripe_connect_path: {
    code: 'on_hold',
    label: 'On Hold',
    message: "Your payout is temporarily on hold. We'll notify you when its status changes.",
  },
  stripe_transfer_exists: {
    code: 'on_hold',
    label: 'On Hold',
    message: "Your payout is temporarily on hold. We'll notify you when its status changes.",
  },
  payout_mode_missing: {
    code: 'on_hold',
    label: 'On Hold',
    message: "Your payout is temporarily on hold. We'll notify you when its status changes.",
  },
  payout_state_reconciliation: {
    code: 'on_hold',
    label: 'On Hold',
    message: "Your payout is temporarily on hold. We'll notify you when its status changes.",
  },
  easer_not_assigned: {
    code: 'on_hold',
    label: 'On Hold',
    message: "Your payout is temporarily on hold. We'll notify you when its status changes.",
  },
};

const HOLD_PRIORITY = [
  'customer_dispute_open',
  'owner_payout_paused',
  'financial_reconciliation_open',
  'return_visit_open',
  'damage_review_open',
  'damage_review_incomplete',
  'refund_review_incomplete',
  'offline_payment_not_verified',
  'customer_payment_uncaptured',
  'cancellation_payment_uncaptured',
  'completion_evidence_missing',
  'stripe_transfer_exists',
  'stripe_connect_path',
  'payout_mode_missing',
  'payout_state_reconciliation',
  'easer_not_assigned',
];

function primaryHoldCode(codes = []) {
  return HOLD_PRIORITY.find(code => codes.includes(code)) || codes[0] || 'payment_review';
}

function holdMessage(code, row) {
  if (code === 'owner_payout_paused') return easerPauseMessage(row.payoutPauseCategory);
  return HOLD_COPY[code]?.message || null;
}

// When a payout still processing should reach the Easer's bank. The booking
// stores our estimate at transfer time (api/booking/payout.js
// expectedPayoutArrival, bank holidays skipped) and Stripe's own arrival_date
// replaces it once Stripe creates the bank payout (stripe-webhook payout.created).
// Carried only while the payout is processing, and only while the day has not
// passed in Central time: "Expect it by" a day that has gone by is no longer
// true, and the status line already says the payout is processing.
//
// Not carried once Stripe reports the bank payout failed (payout.failed sets
// stripe_bank_payout_status 'failed' and leaves payout_status 'transferred'):
// no day is coming until Stripe pays it again.
//
// Our own estimate (no stripe_bank_payout_id yet) never lands on a bank
// holiday or weekend. One stored before the estimate skipped holidays can say
// Fri Dec 25 or Fri Jan 1, so it moves to the next bank day, keeping its time
// of day the way expectedPayoutArrival does. A date Stripe wrote stays as
// Stripe wrote it: an instant payout can arrive on any day.
function expectedBankArrival(row, isTransferred, now) {
  if (!isTransferred || !row.expectedBankArrivalAt) return null;
  if (String(row.stripeBankPayoutStatus || '').trim().toLowerCase() === 'failed') return null;
  const at = new Date(row.expectedBankArrivalAt);
  if (Number.isNaN(at.getTime())) return null;
  let value = row.expectedBankArrivalAt;
  let day = at.toISOString().slice(0, 10);
  if (!row.stripeBankPayoutId) {
    try {
      if (!isBankBusinessDay(day)) {
        const bankDay = nextBankBusinessDay(day);
        value = new Date(at.getTime() + (Date.parse(bankDay) - Date.parse(day))).toISOString();
        day = bankDay;
      }
    } catch {
      return null;   // a year the bank calendar does not cover: no date rather than a guessed one
    }
  }
  const today = chicagoDateIso(now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date());
  return day >= today ? value : null;
}

// `now` decides only whether an expected arrival day has passed. A caller that
// maps rows passes its own options object (api/assembler/earnings.js), never
// Array#map's index.
export function toEaserEarningDto(row = {}, { now } = {}) {
  const rawPayoutStatus = String(row.payoutStatus || '').trim().toLowerCase();
  const holdCodes = Array.isArray(row.payoutHoldCodes) ? row.payoutHoldCodes.filter(Boolean) : [];
  const stripeBankPaid = rawPayoutStatus === 'transferred'
    && String(row.stripeBankPayoutStatus || '').toLowerCase() === 'paid'
    && Boolean(row.stripeBankPayoutPaidAt);
  // A per-pro Connect transfer (migration 151) writes a ledger row the moment
  // Stripe creates the transfer. That is money in the Easer's Stripe balance,
  // not a bank payout, and its bank payout is not tracked yet, so it reads as
  // processing, never as complete (Rule 5).
  const crewTransferOnly = row.ledgerPayoutMethod === 'stripe_connect' && !stripeBankPaid;
  const isPaid = !crewTransferOnly && (row.paidOut === true || rawPayoutStatus === 'paid');
  const isTransferred = !isPaid
    && !stripeBankPaid
    && (crewTransferOnly || (rawPayoutStatus === 'transferred' && row.payoutDisposition === 'transferred'));
  let disposition = row.payoutDisposition || 'on_hold';
  let statusCode = 'on_hold';
  let statusLabel = 'On Hold';
  let statusMessage = "Your payout is temporarily on hold. We'll notify you when its status changes.";

  const connectRailOnlyHold = row.payoutMode === 'stripe_connect'
    && rawPayoutStatus === 'pending'
    && disposition === 'on_hold'
    && holdCodes.length > 0
    && holdCodes.every(code => code === 'stripe_connect_path');
  if (connectRailOnlyHold) disposition = 'pending';

  if (stripeBankPaid) {
    disposition = 'paid';
    statusCode = 'paid';
    statusLabel = 'Paid';
    statusMessage = 'Your payout is complete.';
  } else if (isPaid) {
    disposition = 'paid';
    statusCode = 'paid';
    statusLabel = 'Paid';
    statusMessage = 'Your payout is complete.';
  } else if (isTransferred) {
    disposition = 'transferred';
    statusCode = 'processing';
    statusLabel = 'Processing';
    statusMessage = "Your payout is processing. We'll update this status when it is complete.";
  } else if (disposition === 'pending') {
    statusCode = 'pending';
    statusLabel = 'Pending';
    statusMessage = 'Your payout is ready and waiting to be sent.';
  } else if (disposition === 'not_payable') {
    statusCode = 'unavailable';
    statusLabel = 'Unavailable';
    statusMessage = 'A payout amount is not currently available for this job.';
  } else {
    disposition = 'on_hold';
    const internalHoldCode = primaryHoldCode(holdCodes);
    const copy = HOLD_COPY[internalHoldCode];
    if (copy) {
      statusCode = copy.code;
      statusLabel = copy.label;
      statusMessage = holdMessage(internalHoldCode, row) || statusMessage;
    }
    // A step only the Easer can take is never hidden behind another hold:
    // the reason stays, and the step is added after it.
    const steps = holdCodes
      .filter(code => code !== internalHoldCode && HOLD_COPY[code]?.code === 'action_required')
      .map(code => HOLD_COPY[code].message);
    if (steps.length) {
      statusCode = 'action_required';
      statusLabel = 'Action Required';
      statusMessage = [statusMessage, ...new Set(steps)].join(' ');
    }
  }

  return {
    booking_id: row.bookingId,
    booking_ref: row.ref,
    service: row.service || 'Service',
    earning_type: row.cancellationEarnings ? 'cancellation_earnings' : 'completed_job',
    earned_at: row.eventAt || row.completedAt || row.cancelledAt || row.date || null,
    // The day a processing payout should reach the Easer's bank, or null.
    // assembler/payouts.html shows it as "Expect it by <day>".
    expected_bank_arrival_at: expectedBankArrival(row, isTransferred, now),
    // Earnings only. An approved reimbursement is paid with the job but is not
    // earnings, so it is reported beside the amount, never inside it.
    amount_cents: Math.max(0, Number(row.owed || row.payoutAmount || 0) - Math.max(0, Number(row.reimbursementCents || 0))),
    reimbursement_cents: Math.max(0, Number(row.reimbursementCents || 0)),
    payout: {
      rail: row.payoutMode === 'stripe_connect'
        ? 'stripe_connect'
        : (row.payoutMode === 'manual' ? 'manual' : 'unverified'),
      disposition,
      status_code: statusCode,
      status_label: statusLabel,
      status_message: statusMessage,
      action: holdCodes.includes('completion_evidence_missing') ? 'upload_completion_evidence' : 'none',
      recorded_at: stripeBankPaid
        ? row.stripeBankPayoutPaidAt
        : (isPaid ? (row.paidOutAt || null) : null),
    },
  };
}

export function summarizeEaserEarnings(earnings = []) {
  return earnings.reduce((summary, earning) => {
    const amount = Number(earning.amount_cents || 0);
    summary.total_earned_cents += amount;
    summary.reimbursed_cents += Number(earning.reimbursement_cents || 0);
    if (earning.earning_type === 'completed_job') summary.completed_jobs += 1;
    if (earning.payout.disposition === 'paid') summary.paid_cents += amount;
    else if (earning.payout.disposition === 'on_hold') summary.on_hold_cents += amount;
    else if (['pending', 'transferred'].includes(earning.payout.disposition)) {
      summary.awaiting_payout_cents += amount;
    }
    return summary;
  }, {
    completed_jobs: 0,
    total_earned_cents: 0,
    paid_cents: 0,
    awaiting_payout_cents: 0,
    on_hold_cents: 0,
    reimbursed_cents: 0,
  });
}
