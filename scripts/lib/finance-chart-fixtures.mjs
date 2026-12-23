// Finance rows that reproduce the 13 real completed jobs of 2026 to the cent
// (read-only production analysis, 2026-12-23). Used by
// scripts/test-finance-chart-truth.mjs and tests/e2e/owner-financials-console.spec.mjs,
// so the browser test draws what the server builders make of the same rows.
//
// Totals: customer payments $5,096.37, sales tax $388.41, processing fees
// $150.18 ($3.49 of it estimated), the Easers' split $3,299.22, one $97.50
// owner bonus, one $30.00 reimbursed job cost (October), platform gross
// $1,131.06. The owner worked 5 of the 13 jobs and earned $582.17.

export const REIMBURSED_REF = 'AAE-EYXG5NSDUN';
export const BONUS_REF = 'AAE-JMVJPSQXFJ';
export const ESTIMATED_REF = 'AAE-GOK6T9HBKI';

// [date, customer payments, sales tax, processing fee, Easers' split, Easer]
const JOBS = [
  ['2026-05-14', 15263, 1163, 473, 9870, 'owner'],
  ['2026-07-02', 13423, 1023, 419, 8680, 'owner'],
  ['2026-07-19', 48388, 3688, 1433, 31290, 'alex'],
  ['2026-08-09', 64842, 4942, 1910, 41930, 'alex'],
  ['2026-09-12', 12449, 949, 391, 8050, 'owner'],
  ['2026-09-27', 56074, 4274, 1656, 36260, 'alex'],
  ['2026-10-04', 37779, 2879, 1126, 24430, 'phil'],
  ['2026-10-15', 69605, 5305, 2049, 45010, 'phil'],
  ['2026-10-27', 55316, 4216, 1634, 35770, 'alex'],
  ['2026-11-08', 34856, 2656, 1041, 22540, 'luis'],
  ['2026-11-21', 37454, 2854, 1116, 24504, 'owner'],
  ['2026-12-03', 11000, 838, 349, 7113, 'owner'],
  ['2026-12-14', 53188, 4054, 1421, 34475, 'phil'],
];

const NAMES = { owner: 'Travis Gibson', alex: 'Alex Rivera', phil: 'Phil Hawkins', luis: 'Luis Ortega' };

/** Finance rows shaped as api/owner/_finance-ledger.js returns them. */
export function financeChartFixtureRows() {
  return JOBS.map(([date, collected, tax, fee, split, easer], i) => {
    const ref = i === 6 ? REIMBURSED_REF : i === 9 ? BONUS_REF : i === 11 ? ESTIMATED_REF : `AAE-JOB${i}`;
    const reimbursementCents = ref === REIMBURSED_REF ? 3000 : 0;
    const easerBonusCents = ref === BONUS_REF ? 9750 : 0;
    const due = split + easerBonusCents + reimbursementCents; // easerPayoutDueCents
    const paidOut = ref !== BONUS_REF && i % 2 === 0;
    return {
      bookingId: `b-${i}`,
      ref,
      status: 'completed',
      eventType: 'completed_job',
      date,
      eventAt: `${date}T18:00:00Z`,
      service: 'Furniture Assembly',
      customerName: `Customer ${i + 1}`,
      netCharged: collected,
      netCollected: collected,
      taxCollected: tax,
      stripeFee: fee,
      stripeFeeIsActual: ref !== ESTIMATED_REF,
      assemblerId: easer,
      assemblerName: NAMES[easer],
      paidOut,
      payoutAmount: paidOut ? due : 0,
      owed: due,
      reimbursementCents,
      easerBonusCents,
    };
  });
}
