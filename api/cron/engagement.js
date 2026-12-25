import { getSupabase } from '../_supabase.js';
import { runEngagement } from '../_engagement-run.js';
import { runLoggedCron, logCron } from './_cron-logger.js';

/**
 * GET /api/cron/engagement — daily, 15:00 UTC (9 a.m. Central in winter,
 * 10 a.m. in summer).
 *
 * The customer engagement emails (docs/decisions/2026-12-22-engagement-email-program.md):
 * the day-5 care check-in, the AssembleCash expiry reminder, the seasonal
 * notes and the 90/180-day win-back. Nothing is sent unless
 * ENGAGEMENT_EMAILS_ENABLED is true and the program is live in the owner's
 * panel; shadow programs are planned and recorded, never sent.
 *
 * Without migration 147 the run is logged as skipped (cron health shows it)
 * and answers 200. The rules live in api/_engagement.js; the run in
 * api/_engagement-run.js.
 */
export const config = { maxDuration: 300 };

export function createEngagementCronHandler({ getSb = getSupabase, run = runEngagement, log = logCron } = {}) {
  return async function handler(req, res) {
    return runLoggedCron('engagement', req, res, async () => {
      const cronSecret = process.env.CRON_SECRET;
      if (!cronSecret || req.headers?.authorization !== 'Bearer ' + cronSecret) {
        return res.status(401).json({ error: 'Unauthorized' });
      }
      const out = await run(getSb());
      return res.status(out.status).json(out.body);
    }, { log });
  };
}

export default createEngagementCronHandler();
