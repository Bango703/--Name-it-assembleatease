import { getSupabase } from '../_supabase.js';
import { buildRequestId, getDeploymentMetadata, insertOperationalEventFailOpen, redactString } from '../_observability.js';
import { reportServerError } from '../_sentry.js';

/**
 * What one cron run tells cron health, from the response it would send.
 * 401 is not a run. 5xx is an error, a skipped run is partial (it did not do
 * its job: Live Ops shows it), anything else is ok. Pure.
 */
export function cronRunSummary(statusCode, body = {}, durationMs = null) {
  if (statusCode === 401) return null;
  const records = Number(body?.sent ?? body?.records ?? body?.processed ?? 0) || 0;
  if (statusCode >= 500) {
    return { status: 'error', records, errorText: String(body?.error || `HTTP ${statusCode}`).slice(0, 1000), duration: durationMs };
  }
  const skipped = body?.skipped;
  if (skipped) {
    const reason = typeof skipped === 'string' ? skipped : (body?.reason || 'skipped');
    return { status: 'partial', records, errorText: `Skipped: ${reason}`.slice(0, 1000), duration: durationMs };
  }
  // A run that did its job but left part of it undone names that part.
  if (typeof body?.partial === 'string' && body.partial) {
    return { status: 'partial', records, errorText: body.partial.slice(0, 1000), duration: durationMs };
  }
  if (statusCode >= 400) {
    return { status: 'error', records, errorText: String(body?.error || `HTTP ${statusCode}`).slice(0, 1000), duration: durationMs };
  }
  return { status: 'ok', records, errorText: null, duration: durationMs };
}

/**
 * Runs a cron handler and records the run in cron_log, for crons that answer
 * with res.status().json(). The JSON is held until the log is written, so the
 * write happens before the response leaves (Vercel may stop the function once
 * it does). Used by review-request, daily-summary, followup and weekly-summary,
 * which wrote no run log before 2026-12-20, so cron health could not see them.
 */
export async function runLoggedCron(cronName, req, res, run, { log = logCron } = {}) {
  const startedAt = Date.now();
  let statusCode = 200;
  let held = null;
  const originalStatus = res.status;
  const originalJson = res.json;
  res.status = (code) => { statusCode = code; return res; };
  res.json = (payload) => { held = { payload }; return res; };
  let failure = null;
  try {
    await run(req, res);
  } catch (error) {
    failure = error;
  } finally {
    res.status = originalStatus;
    res.json = originalJson;
  }
  if (failure) {
    statusCode = 500;
    held = { payload: { error: 'Cron failed' } };
    await log(cronName, { status: 'error', error: failure?.message || String(failure), duration: Date.now() - startedAt });
  } else {
    const summary = cronRunSummary(statusCode, held?.payload, Date.now() - startedAt);
    if (summary) await log(cronName, summary);
  }
  if (typeof originalStatus === 'function') originalStatus.call(res, statusCode);
  return typeof originalJson === 'function' ? originalJson.call(res, held ? held.payload : {}) : undefined;
}

/**
 * Log a cron run to cron_log table.
 * Non-fatal — never throws.
 *
 * Usage:
 *   const t = Date.now();
 *   // ... do work ...
 *   await logCron('expire-offers', { status:'ok', records:5, duration: Date.now()-t });
 *   await logCron('expire-offers', { status:'error', error: err.message });
 */
export async function logCron(cronName, { status = 'ok', records = 0, error = null, errorText = null, duration = null } = {}) {
  const finalStatus = error ? 'error' : status;
  const finalErrorText = error || errorText || null;
  // A failed run is reported to Sentry before anything else, so it is heard
  // about even when the cron_log write below fails too (api/_sentry.js).
  if (finalStatus === 'error') {
    await reportServerError({
      message: `Cron ${cronName} failed`,
      detail: redactString(finalErrorText),
      tags: { kind: 'cron', cron: cronName, route: `/api/cron/${String(cronName || '').trim()}` },
      fingerprint: ['cron', String(cronName || '')],
    });
  }
  try {
    const sb = getSupabase();
    await sb.from('cron_log').insert({
      cron_name:         cronName,
      status:            finalStatus,
      records_processed: records,
      error_text:        finalErrorText,
      duration_ms:       duration || null,
    });

    // Prune rows older than 30 days (non-blocking, best-effort)
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    sb.from('cron_log').delete().eq('cron_name', cronName).lt('ran_at', cutoff)
      .then(() => {}).catch(() => {});
  } catch (insertError) {
    // Keep cron execution non-fatal, but preserve an audit trail when cron_log writes fail.
    try {
      const sb = getSupabase();
      await insertOperationalEventFailOpen(sb, {
        request_id: buildRequestId({}),
        event_type: 'cron_log_write_failed',
        route: `/api/cron/${String(cronName || '').trim()}`,
        method: 'CRON',
        actor_role: 'cron',
        stage: 'log-write',
        status_code: 0,
        reason_code: 'db_write_failed',
        reason_detail: `cron_log insert failed: ${insertError?.message || String(insertError)}`,
        mutation_result: 'fallback_logged',
        payload: {
          cron_name: cronName,
          status: finalStatus,
          records_processed: Number(records) || 0,
          duration_ms: duration || null,
          error_text: finalErrorText,
        },
        ...getDeploymentMetadata(),
      });
    } catch (_) {
      // Last-resort visibility in platform logs if both DB paths fail.
      console.error('[cron-log] failed to write cron_log and fallback event', {
        cronName,
        status: finalStatus,
        records,
        insertError: insertError?.message || String(insertError),
      });
    }
  }
}
