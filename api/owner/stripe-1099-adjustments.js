import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { loadContractorTaxYear, defaultTaxYear, stripeAdjustmentCsv, stripeTipUpdateCsv } from './_contractor-tax.js';

/**
 * GET /api/owner/stripe-1099-adjustments?year=2026
 *
 * The CSV to import in Stripe (Connect > Tax reporting > Import > 1099-NEC >
 * Delta) so each Easer's Stripe-filed 1099 leaves out the reimbursements that
 * were paid inside their transfers. Owner only. The amounts come from the same
 * totals the dashboard shows (api/owner/_contractor-tax.js).
 *
 * ?file=tips gives the Update file instead: each account's cash tips (box 1b)
 * and tipped occupation code (box 1c). Tip transfers are already in Stripe's
 * own total, so they are never in the Delta file.
 */
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const requested = Number.parseInt(String(req.query?.year || ''), 10);
  const year = Number.isInteger(requested) && requested >= 2025 && requested <= 2100 ? requested : defaultTaxYear();
  const tax = await loadContractorTaxYear(getSupabase(), year);
  if (!tax.available) return res.status(503).json({ error: 'Payout records could not be loaded, so no file was made. Try again.' });

  const tipsFile = String(req.query?.file || '') === 'tips';
  if (tipsFile && tax.tipsAvailable === false) return res.status(503).json({ error: 'Tip records could not be loaded, so no file was made. Try again.' });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', tipsFile
    ? `attachment; filename="stripe-1099-nec-cash-tips-${year}.csv"`
    : `attachment; filename="stripe-1099-nec-reimbursement-deltas-${year}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).send(tipsFile ? stripeTipUpdateCsv(tax.easers) : stripeAdjustmentCsv(tax.easers));
}
