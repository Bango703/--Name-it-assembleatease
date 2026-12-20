/**
 * GET /api/booking/area-coverage: retired (owner, 2026-12-20).
 *
 * It told the booking page whether an active Easer covered a ZIP, and the page
 * then told the customer "Pros are limited near this ZIP". How many pros cover
 * an address is the owner's signal (api/cron/unassigned-escalation.js, Market
 * Demand), never the customer's, and a public yes/no per ZIP published the
 * supply map. Booking pages no longer call this. A page still cached in a
 * browser gets the same shape it always read, with nothing to show, and no
 * database is read.
 */
export default function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'public, s-maxage=86400');
  return res.status(200).json({ covered: null, note: null });
}
