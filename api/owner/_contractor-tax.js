/**
 * Contractor tax (1099-NEC) totals per Easer for a calendar year. One owner for
 * the numbers the owner dashboard shows and the Stripe adjustment file exports.
 *
 * Two payout rails:
 *   manual          payout_ledger rows (record_booking_payout); the ledger stores
 *                   the reimbursed part (reimbursement_cents, migration 112).
 *   Stripe Connect  bookings with a Stripe transfer (release-payouts.js). No
 *                   ledger row is written, so these are read from the booking:
 *                   payout_amount, and easer_reimbursement_cents for its
 *                   reimbursed part.
 *
 * Referral rewards (migration 134, api/_easer-referrals.js) are contractor
 * income: a reward paid outside Stripe is added to the year's total and to
 * the Delta file (Stripe never saw it); one sent through Stripe Connect is
 * already in Stripe's own total, so it is counted here but not added again.
 *
 * Reimbursements repay a cost and are left out of every total here. Stripe's
 * own 1099 for a connected account sums its transfers, reimbursements
 * included, so stripeAdjustmentCsv() produces the Delta import that subtracts
 * them (Stripe: "Can there be negative values as deltas (for example,
 * reimbursements made to reduce the total on 1099)? Yes."). Deltas overwrite
 * rather than add, so each row carries the account's full-year amount.
 */
import { BOOKING_STATUS } from '../_source-of-truth.js';
import { loadTipAllocations, TIP_TRANSFER_STATUS, laterIso } from '../booking/_tips.js';

/*
 * TIPS (owner rulings and research, 2026-12-20). A tip is charged by
 * AssembleAtEase and passed in full to the Easers by Stripe transfer
 * (api/booking/_tips.js). Each Easer's share is their income:
 *   box 1a  nonemployee compensation = job pay (net of reimbursements) + tips
 *   box 1b  cash tips                = the tips inside box 1a
 *   box 1c  tipped occupation code   = TIP_OCCUPATION_CODE when there are tips
 * A tip counts in the calendar year its funds became available to the Easer
 * (the later of the charge's balance_transaction.available_on and the
 * transfer's own date, UTC: Stripe's rule for separate charges and transfers,
 * docs.stripe.com/connect/calculation-methods), less reversals in that same
 * year. A reversal in a later year is listed for the
 * CPA, not subtracted. Each Easer's actual share counts, never the whole tip.
 * Tips never go through payout_ledger. Sources: IRS 2026 Form 1099-NEC
 * instructions (boxes 1b and 1c, OBBBA tipped-occupation list) and Stripe's
 * 1099 import columns; owner backlog TIP-1099 has the open CPA questions D1-D5.
 */

/** Kept for readers of the 2026 figure; use necThresholdCents(year). */
export const NEC_THRESHOLD_CENTS = 200000; // payments made after 2025-12-31

/** The ONLY place the tipped occupation code for this work is written. */
export const TIP_OCCUPATION_CODE = '401';

/**
 * Whether to file a 1099-NEC for an Easer with tips but under the threshold.
 * null = not decided: the CPA answers (backlog TIP-1099, question D3).
 */
export const FILE_EVEN_IF_BELOW_THRESHOLD = null;

/**
 * The 1099-NEC filing threshold for payments in a year, compared with >=.
 * Through 2025: $600. 2026: $2,000. 2027: $2,100 (inflation-indexed). Later
 * years are not published yet: null, and the dashboard says so.
 */
export function necThresholdCents(year) {
  const y = Number(year);
  if (!Number.isInteger(y)) return null;
  if (y <= 2025) return 60000;
  if (y === 2026) return 200000;
  if (y === 2027) return 210000;
  return null;
}

/**
 * Tip income per Easer for one calendar year from their tip shares.
 * @returns {Map<easerId, {tipCents, tipCount, crossYearReversalCents, accountIds: string[]}>}
 */
export function tipIncomeForYear(allocations = [], year) {
  const out = new Map();
  for (const a of allocations || []) {
    if (!a?.easerId || a.status !== TIP_TRANSFER_STATUS.SENT || !a.stripeTransferId) continue;
    // The day the share reached the Easer's balance: the later of the charge's
    // funds date and the transfer itself. A share that waited for an Easer's
    // payout setup lands in the year it was sent, as on Stripe's own form.
    const at = laterIso(a.fundsAvailableAt, a.sentAt);
    if (!at || new Date(at).getUTCFullYear() !== Number(year)) continue;
    const share = Math.max(0, Number(a.amountCents || 0));
    const reversed = Math.min(share, Math.max(0, Number(a.reversedCents || 0)));
    const reversedSameYear = reversed > 0 && a.updatedAt && new Date(a.updatedAt).getUTCFullYear() === Number(year);
    const entry = out.get(a.easerId) || { tipCents: 0, tipCount: 0, crossYearReversalCents: 0, accountIds: [] };
    entry.tipCents += share - (reversedSameYear ? reversed : 0);
    if (reversed > 0 && !reversedSameYear) entry.crossYearReversalCents += reversed;
    entry.tipCount += 1;
    if (a.destinationAccountId && !entry.accountIds.includes(a.destinationAccountId)) entry.accountIds.push(a.destinationAccountId);
    out.set(a.easerId, entry);
  }
  return out;
}

/** The tax year to show: in January and February, the year just ended. */
export function defaultTaxYear(now = new Date()) {
  const year = now.getUTCFullYear();
  return now.getUTCMonth() <= 1 ? year - 1 : year;
}

function yearBounds(year) {
  return {
    start: new Date(Date.UTC(year, 0, 1)).toISOString(),
    end: new Date(Date.UTC(year + 1, 0, 1)).toISOString(),
  };
}

export async function loadContractorTaxYear(sb, year = defaultTaxYear()) {
  const { start, end } = yearBounds(year);
  const thresholdCents = necThresholdCents(year);
  const empty = { year, thresholdCents, available: false, easers: [], countNeeding1099: 0 };
  try {
    const ledgerQuery = columns => sb.from('payout_ledger').select(columns).gte('recorded_at', start).lt('recorded_at', end);
    let { data: ledger, error } = await ledgerQuery('assembler_id, assembler_name, payout_amount, reimbursement_cents, payout_method, recorded_at');
    if (error && /reimbursement_cents|42703|PGRST204/i.test(String(error.message || error.code || ''))) {
      ({ data: ledger, error } = await ledgerQuery('assembler_id, assembler_name, payout_amount, payout_method, recorded_at'));
    }
    if (error) {
      console.warn('Contractor tax payout_ledger unavailable:', error.message || error);
      return empty;
    }

    const transferQuery = columns => sb.from('bookings').select(columns)
      .not('stripe_transfer_id', 'is', null)
      .gte('stripe_transfer_created_at', start).lt('stripe_transfer_created_at', end);
    let { data: transfers, error: transferErr } = await transferQuery(
      'id, status, assembler_id, assembler_name, payout_amount, easer_reimbursement_cents, stripe_destination_account_id, is_test_booking');
    if (transferErr && /easer_reimbursement_cents|42703|PGRST204/i.test(String(transferErr.message || transferErr.code || ''))) {
      ({ data: transfers, error: transferErr } = await transferQuery(
        'id, status, assembler_id, assembler_name, payout_amount, stripe_destination_account_id, is_test_booking'));
    }
    if (transferErr) {
      console.warn('Contractor tax Stripe transfers unavailable:', transferErr.message || transferErr);
      return empty;
    }

    const byEaser = new Map();
    const easer = (id, name) => {
      if (!byEaser.has(id)) {
        byEaser.set(id, {
          assemblerId: id, name: name || 'Easer',
          ytdPaidCents: 0, manualPaidCents: 0, stripePaidCents: 0, ytdReimbursedCents: 0, stripeReimbursedCents: 0,
          payoutCount: 0, stripeAccountIds: [],
        });
      }
      return byEaser.get(id);
    };

    for (const row of ledger || []) {
      if (!row.assembler_id) continue;
      const e = easer(row.assembler_id, row.assembler_name);
      const reimbursed = Math.max(0, Number(row.reimbursement_cents || 0));
      const pay = Math.max(0, Number(row.payout_amount || 0) - reimbursed);
      // A transfer the owner sent from the Stripe Dashboard and recorded here
      // (api/owner/_crew-payout.js) reached the Easer's Stripe account, so it
      // is Stripe pay, as a transfer from the hourly release is. So is each
      // pro's own transfer from the hourly run on a job paid one pro at a time
      // (stripe_connect, migration 151): one ledger row per person, and the
      // booking carries no stripe_transfer_id for it, so it is counted once.
      if (['stripe_dashboard', 'stripe_connect'].includes(String(row.payout_method || '').toLowerCase())) {
        e.stripePaidCents += pay;
        e.stripeReimbursedCents += reimbursed;
      } else {
        e.manualPaidCents += pay;
      }
      e.ytdPaidCents += pay;
      e.ytdReimbursedCents += reimbursed;
      e.payoutCount += 1;
    }
    for (const row of transfers || []) {
      if (!row.assembler_id || row.is_test_booking === true) continue;
      const e = easer(row.assembler_id, row.assembler_name);
      // A cancellation payout carries no reimbursement (no job ran).
      const reimbursed = row.status === BOOKING_STATUS.CANCELLED ? 0 : Math.max(0, Number(row.easer_reimbursement_cents || 0));
      const pay = Math.max(0, Number(row.payout_amount || 0) - reimbursed);
      e.stripePaidCents += pay;
      e.ytdPaidCents += pay;
      e.ytdReimbursedCents += reimbursed;
      e.stripeReimbursedCents += reimbursed;
      e.payoutCount += 1;
      if (row.stripe_destination_account_id && !e.stripeAccountIds.includes(row.stripe_destination_account_id)) {
        e.stripeAccountIds.push(row.stripe_destination_account_id);
      }
      e.stripeReimbursedByAccount = e.stripeReimbursedByAccount || {};
      if (row.stripe_destination_account_id && reimbursed) {
        e.stripeReimbursedByAccount[row.stripe_destination_account_id] =
          (e.stripeReimbursedByAccount[row.stripe_destination_account_id] || 0) + reimbursed;
      }
    }

    // Referral rewards paid this year, read on their own so a database
    // without migration 134 still shows every payout above.
    try {
      const { data: rewards, error: rewardErr } = await sb.from('easer_referral_rewards')
        .select('referrer_id, status, amount_cents, paid_at, paid_method')
        .gte('paid_at', start).lt('paid_at', end);
      if (!rewardErr) {
        for (const row of rewards || []) {
          if (row.status !== 'paid' || !row.referrer_id) continue;
          const e = easer(row.referrer_id, null);
          const cents = Math.max(0, Number(row.amount_cents || 0));
          e.referralPaidCents = (e.referralPaidCents || 0) + cents;
          e.ytdPaidCents += cents;
          if (row.paid_method === 'outside_stripe') {
            e.manualPaidCents += cents;
            e.referralOutsideStripeCents = (e.referralOutsideStripeCents || 0) + cents;
          } else {
            e.stripePaidCents += cents;
          }
        }
      }
    } catch { /* referral rewards unavailable: payouts above still stand */ }

    // Tips: each Easer's own share, sent by Stripe transfer. Read on their own
    // so a failure leaves every payout above standing.
    let tipsAvailable = true;
    try {
      const byTip = await loadTipAllocations(sb, { all: true });
      const income = tipIncomeForYear([...byTip.values()].flat(), year);
      for (const [easerId, t] of income) {
        const e = easer(easerId, null);
        e.tipCents = t.tipCents;
        e.tipCount = t.tipCount;
        e.tipCrossYearReversalCents = t.crossYearReversalCents;
        e.tipAccountIds = t.accountIds;
        e.ytdPaidCents += t.tipCents;
        e.stripePaidCents += t.tipCents;
        for (const id of t.accountIds) if (!e.stripeAccountIds.includes(id)) e.stripeAccountIds.push(id);
      }
    } catch (error) {
      tipsAvailable = false;
      console.warn('Contractor tax tips unavailable:', error?.message || error);
    }

    // A tip-only Easer (a helper paid no job through Stripe this year) still needs a name.
    const unnamed = Array.from(byEaser.values()).filter(e => !e.name || e.name === 'Easer').map(e => e.assemblerId);
    if (unnamed.length) {
      try {
        const { data: profiles } = await sb.from('profiles').select('id, full_name, stripe_connect_account_id').in('id', unnamed);
        for (const p of profiles || []) {
          const e = byEaser.get(p.id);
          if (!e) continue;
          if (p.full_name) e.name = p.full_name;
          if (p.stripe_connect_account_id && !e.stripeAccountIds.length) e.stripeAccountIds.push(p.stripe_connect_account_id);
        }
      } catch { /* names are a courtesy */ }
    }

    const easers = Array.from(byEaser.values())
      .map(e => {
        const tipCents = Math.max(0, Number(e.tipCents || 0));
        const needs1099 = thresholdCents == null ? null : e.ytdPaidCents >= thresholdCents;
        return {
          ...e,
          tipCents,
          jobPayCents: e.ytdPaidCents - tipCents,
          // Box 1b never exceeds box 1a: the tips are inside the total.
          cashTipsCents: Math.min(tipCents, e.ytdPaidCents),
          tipOccupationCode: tipCents > 0 ? TIP_OCCUPATION_CODE : null,
          needs1099,
          tippedBelowThreshold: tipCents > 0 && needs1099 === false,
        };
      })
      .sort((a, b) => b.ytdPaidCents - a.ytdPaidCents);
    return {
      year,
      thresholdCents,
      thresholdUnknown: thresholdCents == null,
      warning: thresholdCents == null ? `The 1099-NEC threshold for ${year} is not published yet. Check it with the CPA before filing.` : null,
      available: true,
      tipsAvailable,
      tipOccupationCode: TIP_OCCUPATION_CODE,
      fileEvenIfBelowThreshold: FILE_EVEN_IF_BELOW_THRESHOLD,
      easers,
      countNeeding1099: easers.filter(e => e.needs1099).length,
      countTippedBelowThreshold: easers.filter(e => e.tippedBelowThreshold).length,
      stripeAdjustmentRows: stripeAdjustmentRows(easers).length,
      stripeTipRows: stripeTipUpdateRows(easers).length,
    };
  } catch (error) {
    console.warn('Contractor tax year load skipped:', error?.message || error);
    return empty;
  }
}

/**
 * One row per connected account whose Stripe total needs correcting: minus
 * reimbursements, plus referral rewards paid outside Stripe (put on the
 * Easer's first connected account). deltaCents is what the Delta file adds.
 */
export function stripeAdjustmentRows(easers = []) {
  const rows = [];
  for (const e of easers) {
    const byAccount = new Map();
    for (const [accountId, cents] of Object.entries(e.stripeReimbursedByAccount || {})) {
      if (cents > 0) byAccount.set(accountId, { reimbursedCents: cents, referralCents: 0 });
    }
    const outside = Number(e.referralOutsideStripeCents || 0);
    const firstAccount = (e.stripeAccountIds || [])[0];
    if (outside > 0 && firstAccount) {
      const row = byAccount.get(firstAccount) || { reimbursedCents: 0, referralCents: 0 };
      row.referralCents += outside;
      byAccount.set(firstAccount, row);
    }
    for (const [accountId, row] of byAccount) {
      const deltaCents = row.referralCents - row.reimbursedCents;
      if (deltaCents !== 0) rows.push({ stripeAccountId: accountId, name: e.name, ...row, deltaCents });
    }
  }
  return rows.sort((a, b) => a.stripeAccountId.localeCompare(b.stripeAccountId));
}

/**
 * Stripe Tax reporting > Import > 1099-NEC > Delta. Columns per Stripe's Delta
 * schema: stripe_account_id identifies the form; nonemployee_compensation_delta
 * is added to Stripe's calculated total, so a reimbursement is negative and a
 * referral reward paid outside Stripe is positive.
 */
export function stripeAdjustmentCsv(easers = []) {
  const lines = ['stripe_account_id,nonemployee_compensation_delta'];
  for (const row of stripeAdjustmentRows(easers)) {
    const sign = row.deltaCents < 0 ? '-' : '';
    lines.push(`${row.stripeAccountId},${sign}${(Math.abs(row.deltaCents) / 100).toFixed(2)}`);
  }
  return lines.join('\n') + '\n';
}

/**
 * One row per connected account that received tips this year: the cash tips
 * (box 1b) and the tipped occupation code (box 1c). Tip transfers are already
 * inside Stripe's own box 1a total, so they are never added to the Delta file.
 */
export function stripeTipUpdateRows(easers = []) {
  const rows = [];
  for (const e of easers) {
    const cents = Math.max(0, Number(e.cashTipsCents ?? e.tipCents ?? 0));
    if (!cents) continue;
    const accountId = (e.tipAccountIds || [])[0] || (e.stripeAccountIds || [])[0] || null;
    if (!accountId) continue;
    rows.push({ stripeAccountId: accountId, name: e.name, cashTipsCents: cents, ttoc: TIP_OCCUPATION_CODE });
  }
  return rows.sort((a, b) => a.stripeAccountId.localeCompare(b.stripeAccountId));
}

/**
 * Stripe Tax reporting > Import > 1099-NEC > Update: cash tips (box 1b) and
 * the tipped occupation code (box 1c) per connected account. Check the
 * column names against Stripe's current import template before filing.
 */
export function stripeTipUpdateCsv(easers = []) {
  const lines = ['stripe_account_id,cash_tips,ttoc'];
  for (const row of stripeTipUpdateRows(easers)) {
    lines.push(`${row.stripeAccountId},${(row.cashTipsCents / 100).toFixed(2)},${row.ttoc}`);
  }
  return lines.join('\n') + '\n';
}
