import { getSupabase } from '../_supabase.js';
import { logCron } from './_cron-logger.js';
import { runQuoteAgent } from '../_quote-agent.js';
import { buildLeadQueue } from '../_lead-queue.js';
import { isAiOutage, notifyAiOutage } from '../_ai-outage.js';

/**
 * GET /api/cron/quote-agent
 * Every 5 minutes, 2 minutes after ai-assist (`2-59/5 * * * *`). Runs one
 * sweep of the quote agent (api/_quote-agent.js): code-only risk checks,
 * triage of new contact-form and phone requests, and research drafts for up
 * to QUOTE_AGENT_MAX_LEADS_PER_RUN quote requests, oldest deadline first.
 *
 * Which requests exist comes only from buildLeadQueue (api/_lead-queue.js),
 * passed in below. A request whose automationHeld is true (a household link,
 * householdHoldsAutomation) is still drafted for the owner; nothing here or in
 * the agent sends to a customer or an Easer.
 *
 * Off unless QUOTE_AGENT_ENABLED=true: the run then only logs "disabled". It
 * also stops, with the reason logged, while migration 145 is missing or the
 * owner has paused it. When the AI account is out of credit or its key is
 * rejected, the owner gets the shared outage email (api/_ai-outage.js).
 */
export function createQuoteAgentCron({
  getSb = getSupabase,
  run = runQuoteAgent,
  log = logCron,
  loadQueue = buildLeadQueue,
  notify,
  env = process.env,
} = {}) {
  const tell = (error) => notifyAiOutage(error, notify ? { notify } : {});
  return async function handler(req, res) {
    const secret = req.headers['authorization']?.replace('Bearer ', '');
    if (!process.env.CRON_SECRET || secret !== process.env.CRON_SECRET) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const started = Date.now();
    try {
      // The sweep's clock starts with the function, so its request deadline
      // (SWEEP_REQUEST_END_MS) counts the time already spent here.
      const summary = await run(getSb(), { env, loadQueue, now: started, ...(notify ? { notify } : {}) });
      if (summary.aiOutage) await tell(summary.aiOutage);
      if (!summary.enabled || summary.paused) {
        // Off by switch: logged as disabled. Missing migration 145 while the
        // switch is on is a setup problem the owner should see (partial).
        await log('quote-agent', {
          status: summary.missing145 || summary.errors.length ? 'partial' : 'ok',
          records: 0,
          errorText: `disabled: ${summary.disabledReason || 'off'}`,
          duration: Date.now() - started,
        });
        return res.status(200).json(summary);
      }
      await log('quote-agent', {
        status: summary.failed || summary.errors.length ? 'partial' : 'ok',
        records: summary.riskChecked + summary.triaged + summary.drafted + summary.superseded,
        errorText: summary.errors.length ? summary.errors.slice(0, 3).join(' | ') : (summary.budgetStopped ? `budget: ${summary.budgetStopped}` : null),
        duration: Date.now() - started,
      });
      return res.status(200).json(summary);
    } catch (error) {
      if (isAiOutage(error)) await tell(error);
      const message = error?.message || String(error);
      await log('quote-agent', { status: 'error', error: message, duration: Date.now() - started });
      return res.status(500).json({ error: 'The quote agent run failed. The reason is in the cron log.' });
    }
  };
}

export default createQuoteAgentCron();
