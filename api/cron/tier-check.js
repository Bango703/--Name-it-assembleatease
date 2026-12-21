import { getSupabase } from '../_supabase.js';
import { logCron } from './_cron-logger.js';
import { sendEmail, ownerEmail, esc, EMAIL_SIGN_OFF_SLOT } from '../_email.js';
import { loadAcceptanceTallies, acceptanceWindowStart, acceptanceRateFor } from '../_easer-acceptance.js';
import { loadConfirmedNoShows } from '../_easer-reliability.js';
import { meetsTierRating } from '../_reviews-truth.js';

/**
 * GET /api/cron/tier-check — daily 07:00 UTC.
 *
 * The Easer tier program ("The Pro Path") + reliability floor. Full engine:
 *   1. Reset active_jobs_today (dispatch overload penalty).
 *   2. Recalculate acceptance_rate (30-day accepted / decided, every job offered
 *      to the Easer: dispatch offers and owner assignments alike).
 *   3. Count owner-confirmed no-shows → completion_rate (the reliability
 *      metric). The automatic "possible no-show" email never counts.
 *   4. Promote / hold / demote each active Easer against the tier gates, with a
 *      30-day grace window before any demotion, and fire the transition email.
 *   5. Reliability enforcement — owner-in-the-loop: ALERT the owner on repeat
 *      no-shows or a chronic decliner, and COACH the Easer before it costs a
 *      tier. Never silently auto-suspends at launch stage (owner decides).
 *
 * Tier gates (ALL must hold; acceptance_rate null = not enough data = fails,
 * completion_rate null = no failures yet = passes):
 *   professional: 10+ jobs · 4.5★ · 80% acceptance · 90% completion · identity
 *   elite:        30+ jobs · 4.8★ · 85% acceptance · 95% completion · identity
 * Promotion jumps up to the deserved tier; demotion steps down ONE tier at a
 * time after the grace window. See business-artifacts/easer-tier-program.md.
 */

const TIER_ORDER = ['starter', 'professional', 'elite'];
const TIER_LABEL = { starter: 'Starter Pro', professional: 'Professional', elite: 'Elite Pro' };
const GRACE_DAYS = 30;
const SITE = 'https://www.assembleatease.com';
const LOGO = SITE + '/images/logo.jpg';
const JOBS_URL = SITE + '/assembler/my-assignments';

function tierIndex(t) { const i = TIER_ORDER.indexOf(t); return i === -1 ? 0 : i; }

// The tier an Easer currently qualifies for. acceptance_rate null (fewer than 3
// scored offers) fails the reliability bar, so a brand-new Easer stays Starter.
// The rating bar counts once an Easer has TIER_MIN_REVIEWS counted reviews
// (meetsTierRating, api/_reviews-truth.js); before that it neither blocks nor
// earns a tier. Before 2026-12-20 an Easer with no reviews failed 4.5 forever.
export function deservedTier(p) {
  if (!p.identity_verified) return 'starter';
  const jobs = Number(p.completed_jobs || 0);
  const acc = p.acceptance_rate == null ? -1 : Number(p.acceptance_rate);
  // Reliability floor — you can't hold the top tier if you strand customers, no
  // matter your volume. null completion = no accepted-job failures yet = passes
  // (unlike acceptance, where no data means we can't yet vouch for them).
  const comp = p.completion_rate == null ? 100 : Number(p.completion_rate);
  if (jobs >= 30 && meetsTierRating(p, 4.8) && acc >= 85 && comp >= 95) return 'elite';
  if (jobs >= 10 && meetsTierRating(p, 4.5) && acc >= 80 && comp >= 90) return 'professional';
  return 'starter';
}

// ── Reliability enforcement thresholds (owner-in-the-loop) ────────────────────
const NO_SHOW_ALERT_AT   = 2;    // repeat confirmed no-shows → alert owner to review
const ACCEPT_FLOOR       = 50;   // acceptance below this → chronic decliner, alert owner
const COACH_BAND_LOW     = 50;   // coach the Easer when acceptance is in [50,70)
const COACH_BAND_HIGH    = 70;
const OWNER_REALERT_DAYS = 14;   // don't re-nag the owner about the same decliner
const COACH_COOLDOWN_DAYS = 30;  // don't re-coach the same Easer too often

const TIER_BENEFITS = {
  professional: [
    'Higher priority on new job offers',
    'First look at same-day (rush) jobs',
    'A <strong>Professional</strong> badge shown to customers',
    'Faster support',
  ],
  elite: [
    'Top priority — you see the best jobs first',
    'First dibs on same-day (rush) jobs',
    'A prominent <strong>Elite Pro ⭐</strong> badge customers can see',
    'Priority support + a quarterly call with the AssembleAtEase team',
    'Eligible to be featured as Elite Pro of the month',
  ],
};

function shell(inner) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;background:#f4f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0d1b2a">
<div style="max-width:560px;margin:0 auto;padding:24px 16px">
  <div style="text-align:center;margin-bottom:14px"><img src="${LOGO}" alt="AssembleAtEase" width="40" height="40" style="border-radius:50%;display:inline-block"/></div>
  <div style="background:#fff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden">${inner}</div>
  <p style="font-size:12px;color:#64748b;text-align:center;margin-top:14px">You're receiving this about your AssembleAtEase Easer status.</p>
</div></body></html>`;
}

function benefitList(tier) {
  return '<ul style="margin:0;padding-left:18px;font-size:14px;line-height:1.9;color:#334155">'
    + (TIER_BENEFITS[tier] || []).map(b => `<li>${b}</li>`).join('')
    + '</ul>';
}

function tierEmail(kind, name, tier) {
  const first = esc(String(name || 'there').split(' ')[0] || 'there');
  const label = esc(TIER_LABEL[tier] || tier);
  const cta = `<p style="margin:22px 0 4px"><a href="${JOBS_URL}" style="display:inline-block;background:#00BFFF;color:#04222c;font-weight:800;text-decoration:none;padding:12px 22px;border-radius:999px">Open your Easer app</a></p>${EMAIL_SIGN_OFF_SLOT}`;

  if (kind === 'promoted') {
    return {
      subject: `You're now ${TIER_LABEL[tier]} on AssembleAtEase`,
      html: shell(`
        <div style="padding:22px 24px;border-bottom:3px solid #00BFFF">
          <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:#00BFFF">Tier promotion</div>
          <div style="font-size:22px;font-weight:800;margin-top:6px">Congratulations, ${first} — you're now ${label}.</div>
        </div>
        <div style="padding:24px">
          <p style="font-size:15px;line-height:1.6;color:#334155;margin:0 0 12px">Your work earned it. Here's what you just unlocked:</p>
          ${benefitList(tier)}
          ${cta}
        </div>`),
    };
  }
  if (kind === 'grace') {
    return {
      subject: `Keep your ${TIER_LABEL[tier]} status on AssembleAtEase`,
      html: shell(`
        <div style="padding:22px 24px;border-bottom:3px solid #f59e0b">
          <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:#b45309">Heads up</div>
          <div style="font-size:20px;font-weight:800;margin-top:6px">Let's keep you at ${label}, ${first}.</div>
        </div>
        <div style="padding:24px">
          <p style="font-size:15px;line-height:1.6;color:#334155;margin:0 0 10px">Your rating or acceptance rate has dipped below the ${label} bar. No change yet — you have <strong>${GRACE_DAYS} days</strong> to bring it back up and keep your status.</p>
          <p style="font-size:14px;line-height:1.6;color:#334155;margin:0">Focus on: accepting the offers you can make, arriving on time, and finishing each job clean. That's what keeps your rating and acceptance where they belong.</p>
          ${cta}
        </div>`),
    };
  }
  // demoted
  const nextUp = TIER_LABEL[TIER_ORDER[Math.min(TIER_ORDER.length - 1, tierIndex(tier) + 1)]];
  return {
    subject: `Your AssembleAtEase status is now ${TIER_LABEL[tier]}`,
    html: shell(`
      <div style="padding:22px 24px;border-bottom:3px solid #94a3b8">
        <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:#475569">Status update</div>
        <div style="font-size:20px;font-weight:800;margin-top:6px">You're now ${label}, ${first}.</div>
      </div>
      <div style="padding:24px">
        <p style="font-size:15px;line-height:1.6;color:#334155;margin:0 0 10px">Your status moved after the ${GRACE_DAYS}-day window. This isn't the end of the road — here's exactly how to earn <strong>${esc(nextUp)}</strong> back:</p>
        ${benefitList(TIER_ORDER[Math.min(TIER_ORDER.length - 1, tierIndex(tier) + 1)]) }
        <p style="font-size:14px;line-height:1.6;color:#334155;margin:12px 0 0">Keep your rating and acceptance above the bar and you'll move right back up.</p>
        ${cta}
      </div>`),
  };
}

async function sendTierEmail(p, kind, tier, eventAt) {
  if (!p.email) return { ok: false, error: 'recipient_email_missing' };
  try {
    const { subject, html } = tierEmail(kind, p.full_name, tier);
    return await sendEmail({
      to: p.email,
      subject,
      html,
      replyTo: ownerEmail(),
      meta: { notificationType: `easer_tier_${kind}`, recipientType: 'easer', recipientUserId: p.id, notificationKey: `tier:${p.id}:${kind}:${tier}:${eventAt}`, routine: true },
    });
  } catch (e) {
    console.error(`[tier-check] ${kind} email failed for ${p.id}:`, e.message || e);
    return { ok: false, error: e.message || 'tier_email_failed' };
  }
}

// Owner-in-the-loop reliability alert — the system flags, the owner decides.
// Never auto-suspends at launch stage (wrongly pausing one good pro is worse
// than a manual review with a tiny roster).
async function sendOwnerReliabilityAlert(p, opts) {
  const name = esc(p.full_name || 'An Easer');
  const dash = `<p style="margin:20px 0 4px"><a href="${SITE}/owner/" style="display:inline-block;background:#00BFFF;color:#fff;font-weight:800;text-decoration:none;padding:11px 24px;border-radius:8px">Open Dashboard</a></p>`;
  let eyebrow, headline, detail, action;
  if (opts.kind === 'no_show') {
    eyebrow = 'Reliability review — repeat no-shows';
    headline = `${name} has ${opts.noShows} confirmed no-shows`;
    detail = `You confirmed ${opts.noShows} no-shows for this Easer. Their completion rate is now <strong>${opts.completionRate == null ? '—' : opts.completionRate + '%'}</strong>.`;
    action = 'Call the Easer. If it keeps happening, suspend them from their profile in the dashboard. To clear one that was not their fault, open their profile and press Excuse under Reliability.';
  } else {
    eyebrow = 'Reliability review — chronic decliner';
    headline = `${name} is declining most offers (${opts.acceptance}% acceptance)`;
    detail = `This pro accepts fewer than half the jobs offered. They stay "active" and clog dispatch without doing work.`;
    action = 'Reach out to see if they still want jobs. If not, suspend them so dispatch stops routing to them.';
  }
  try {
    return await sendEmail({
      to: ownerEmail(),
      subject: `Reliability review — ${p.full_name || 'Easer'}`,
      html: shell(`
        <div style="padding:22px 24px;border-bottom:3px solid #dc2626">
          <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:#dc2626">${eyebrow}</div>
          <div style="font-size:20px;font-weight:800;margin-top:6px">${headline}</div>
        </div>
        <div style="padding:24px">
          <p style="font-size:15px;line-height:1.6;color:#334155;margin:0 0 12px">${detail}</p>
          <p style="font-size:14px;line-height:1.6;color:#334155;margin:0"><strong>What to do:</strong> ${action}</p>
          ${dash}
        </div>`),
      replyTo: ownerEmail(),
      meta: { notificationType: `easer_reliability_${opts.kind}`, recipientType: 'owner', recipientUserId: p.id, notificationKey: `reliability:${p.id}:${opts.kind === 'no_show' ? 'confirmed_no_show:' + opts.noShows : opts.kind + ':' + (p.acceptance_alert_at || 'initial')}` },
    });
  } catch (e) {
    console.error(`[tier-check] owner reliability alert failed for ${p.id}:`, e.message || e);
    return { ok: false, error: e.message || 'reliability_email_failed' };
  }
}

// Coach the Easer BEFORE low acceptance costs them a tier — retention + fairness.
async function sendCoachingEmail(p, acceptance) {
  if (!p.email) return { ok: false, error: 'recipient_email_missing' };
  const first = esc(String(p.full_name || 'there').split(' ')[0] || 'there');
  try {
    return await sendEmail({
      to: p.email,
      subject: 'Keep getting the best AssembleAtEase jobs',
      html: shell(`
        <div style="padding:22px 24px;border-bottom:3px solid #f59e0b">
          <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:#b45309">A quick tip</div>
          <div style="font-size:20px;font-weight:800;margin-top:6px">Your acceptance rate is at ${acceptance}%, ${first}.</div>
        </div>
        <div style="padding:24px">
          <p style="font-size:15px;line-height:1.6;color:#334155;margin:0 0 10px">Acceptance rate is one of the things that decides who gets the best jobs first — and it counts toward moving up to <strong>Professional</strong> and <strong>Elite Pro</strong>. Yours has dipped a bit.</p>
          <p style="font-size:14px;line-height:1.6;color:#334155;margin:0">You don't have to take every job — just accept the ones you can genuinely make, and try not to let offers expire without a tap. That's all it takes to bring it back up.</p>
          <p style="margin:22px 0 4px"><a href="${JOBS_URL}" style="display:inline-block;background:#00BFFF;color:#04222c;font-weight:800;text-decoration:none;padding:12px 22px;border-radius:999px">See your jobs</a></p>
          ${EMAIL_SIGN_OFF_SLOT}
        </div>`),
      replyTo: ownerEmail(),
      meta: { notificationType: 'easer_coaching', recipientType: 'easer', recipientUserId: p.id, notificationKey: `coaching:${p.id}:${p.coaching_email_at || 'initial'}`, routine: true },
    });
  } catch (e) {
    console.error(`[tier-check] coaching email failed for ${p.id}:`, e.message || e);
    return { ok: false, error: e.message || 'coaching_email_failed' };
  }
}

// Tier changes are business state; delivery is recorded separately. A queued or
// rejected email must not consume a reminder's successful-delivery marker.
function recordNotification(results, p, kind, outcome) {
  const status = outcome?.ok ? (outcome.suppressed ? 'already_sent' : 'sent')
    : outcome?.deferred || (outcome?.retryScheduled && outcome?.logged) ? 'queued' : 'failed';
  const counter = { sent: 'notificationsSent', already_sent: 'notificationsAlreadySent', queued: 'notificationsQueued', failed: 'notificationsFailed' }[status];
  results[counter]++;
  results.notifications.push({ easerId: p.id, kind, status, ...(status === 'failed' ? { error: outcome?.error || outcome?.reason || 'send_failed' } : {}) });
  return Boolean(outcome?.ok);
}

async function saveNotificationMarker(sb, p, field, value, results) {
  let query = sb.from('profiles').update({ [field]: value }).eq('id', p.id);
  query = p[field] == null ? query.is(field, null) : query.eq(field, p[field]);
  const { data: rows, error } = await query.select('id');
  if (error) {
    results.notificationMarkerFailures++;
    results.notifications.push({ easerId: p.id, kind: field, status: 'marker_failed', error: error.message || 'marker_update_failed' });
  }
  return !error && Boolean(rows?.length);
}

export default async function handler(req, res) {
  const secret = req.headers['authorization']?.replace('Bearer ', '');
  if (!process.env.CRON_SECRET || secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const sb = getSupabase();
  const nowMs = Date.now();
  const nowIso = new Date().toISOString();

  // ── Phase 0a: reset active_jobs_today (dispatch overload penalty) ─────────
  const { error: resetErr } = await sb.from('profiles').update({ active_jobs_today: 0 }).eq('role', 'assembler');
  if (resetErr) console.error('active_jobs_today reset error:', resetErr.message);

  // ── Phase 0b: recalc acceptance_rate (30-day accepted / decided) ──────────
  // Every job offered to an Easer counts, dispatched or owner-assigned
  // (api/_easer-acceptance.js). Every Easer is written, not only those with a
  // decision this window: a rate left from an older window is cleared to null
  // instead of standing forever.
  try {
    const { tallies, error: statsErr } = await loadAcceptanceTallies(sb, acceptanceWindowStart(nowMs));
    const { data: easerIds, error: idsErr } = statsErr ? { data: null, error: null }
      : await sb.from('profiles').select('id, acceptance_rate').eq('role', 'assembler');
    if (statsErr || idsErr) {
      console.error('acceptance_rate stats query error:', (statsErr || idsErr).message);
    } else {
      await Promise.allSettled((easerIds || []).map((p) => {
        const rate = acceptanceRateFor(tallies.get(p.id));
        const current = p.acceptance_rate == null ? null : Number(p.acceptance_rate);
        if (current === rate) return null;
        return sb.from('profiles').update({ acceptance_rate: rate }).eq('id', p.id);
      }));
    }
  } catch (arErr) {
    console.error('acceptance_rate calculation error:', arErr.message);
  }

  // ── Phase 0c: confirmed no-shows per Easer (real reliability signal) ──────
  // Only no-shows the owner confirmed and did not excuse
  // (api/_easer-reliability.js). If the history cannot be read, the stored
  // numbers stay as they are and no no-show alert is sent: "could not read"
  // is never written down as "none" or as "many".
  let noShowByEaser = null;
  try {
    noShowByEaser = await loadConfirmedNoShows(sb);
  } catch (nsEx) {
    console.error('confirmed no-show count error:', nsEx.message);
  }

  // ── Tier engine: promote / hold / demote each active Easer ────────────────
  const results = { promoted: 0, graceStarted: 0, demoted: 0, graceCleared: 0, ownerAlerts: 0, coachingEmails: 0,
    notificationsSent: 0, notificationsAlreadySent: 0, notificationsQueued: 0, notificationsFailed: 0, notificationMarkerFailures: 0, notifications: [] };
  const { data: easers, error: loadErr } = await sb
    .from('profiles')
    .select('id, full_name, email, tier, completed_jobs, rating, review_count, acceptance_rate, identity_verified, tier_grace_started_at, no_show_count, completion_rate, reliability_alert_count, acceptance_alert_at, coaching_email_at')
    .eq('role', 'assembler')
    .eq('status', 'active');

  if (loadErr) {
    // Fail SAFE and deploy-order-independent: if the tier columns don't exist yet
    // (migration 062 not run) or the load hiccups, do Phase 0 only and skip the
    // tier engine — never crash the daily cron, never write bad tier state.
    console.error('tier-check: tier engine skipped (Phase 0 still ran):', loadErr.message);
    await logCron('tier-check', { status: 'ok', records: 0, note: 'tier engine skipped: ' + loadErr.message });
    return res.status(200).json({ ok: true, tierEngineSkipped: true });
  }

  for (const p of easers || []) {
    // Reliability metrics from real signals (confirmed no-shows + completed jobs).
    const noShowsKnown = noShowByEaser != null;
    const noShows = noShowsKnown ? (noShowByEaser.get(p.id) || 0) : Number(p.no_show_count || 0);
    const completed = Number(p.completed_jobs || 0);
    const denom = completed + noShows;
    const completionRate = noShowsKnown
      ? (denom > 0 ? parseFloat((completed / denom * 100).toFixed(2)) : null)
      : (p.completion_rate == null ? null : Number(p.completion_rate));
    // Persist so the tier gate, the Easer app, and owner alerts all read one truth.
    if (noShowsKnown) {
      await sb.from('profiles').update({ no_show_count: noShows, completion_rate: completionRate }).eq('id', p.id);
    }

    const current = TIER_ORDER.includes(p.tier) ? p.tier : 'starter';
    const deserved = deservedTier({ ...p, no_show_count: noShows, completion_rate: completionRate });
    const ci = tierIndex(current);
    const di = tierIndex(deserved);

    if (di > ci) {
      // PROMOTE — jump straight up to the deserved tier. Guarded on current tier.
      const { data: rows } = await sb.from('profiles')
        .update({ tier: deserved, tier_updated_at: nowIso, tier_grace_started_at: null })
        .eq('id', p.id).eq('status', 'active').eq('tier', current).select('id');
      if (rows?.length) { results.promoted++; recordNotification(results, p, 'promoted', await sendTierEmail(p, 'promoted', deserved, nowIso)); }
    } else if (di < ci) {
      // BELOW current tier — 30-day grace, then step down ONE tier.
      const graceStart = p.tier_grace_started_at ? new Date(p.tier_grace_started_at).getTime() : null;
      if (graceStart == null) {
        const { data: rows } = await sb.from('profiles')
          .update({ tier_grace_started_at: nowIso })
          .eq('id', p.id).eq('status', 'active').eq('tier', current).is('tier_grace_started_at', null).select('id');
        if (rows?.length) { results.graceStarted++; recordNotification(results, p, 'grace', await sendTierEmail(p, 'grace', current, nowIso)); }
      } else if (nowMs - graceStart >= GRACE_DAYS * 86400000) {
        const newTier = TIER_ORDER[ci - 1];
        const { data: rows } = await sb.from('profiles')
          .update({ tier: newTier, tier_updated_at: nowIso, tier_grace_started_at: null })
          .eq('id', p.id).eq('status', 'active').eq('tier', current).select('id');
        if (rows?.length) { results.demoted++; recordNotification(results, p, 'demoted', await sendTierEmail(p, 'demoted', newTier, nowIso)); }
      }
    } else if (p.tier_grace_started_at) {
      // Back at/above their tier — clear any grace flag, no email.
      await sb.from('profiles').update({ tier_grace_started_at: null })
        .eq('id', p.id).eq('status', 'active').eq('tier', current);
      results.graceCleared++;
    }

    // ── Reliability enforcement (owner-in-the-loop; never silent auto-suspend) ──
    try {
      const acc = p.acceptance_rate == null ? null : Number(p.acceptance_rate);
      // A count that went down (a no-show excused, or old automatic flags no
      // longer counted) lowers the marker, so the next real one still alerts.
      if (noShowsKnown && noShows < Number(p.reliability_alert_count || 0)
        && await saveNotificationMarker(sb, p, 'reliability_alert_count', noShows, results)) {
        p.reliability_alert_count = noShows;
      }
      if (noShowsKnown && noShows >= NO_SHOW_ALERT_AT && noShows > Number(p.reliability_alert_count || 0)) {
        // Repeat no-shows — worst outcome for the brand. Alert once per new no-show.
        const outcome = await sendOwnerReliabilityAlert(p, { kind: 'no_show', noShows, completionRate });
        if (recordNotification(results, p, 'no_show', outcome)
          && await saveNotificationMarker(sb, p, 'reliability_alert_count', noShows, results)) results.ownerAlerts++;
      } else if (acc != null && acc < ACCEPT_FLOOR) {
        // Chronic decliner — alert owner, but not more than every OWNER_REALERT_DAYS.
        const last = p.acceptance_alert_at ? new Date(p.acceptance_alert_at).getTime() : 0;
        if (nowMs - last >= OWNER_REALERT_DAYS * 86400000) {
          const outcome = await sendOwnerReliabilityAlert(p, { kind: 'chronic_decline', acceptance: acc });
          if (recordNotification(results, p, 'chronic_decline', outcome)
            && await saveNotificationMarker(sb, p, 'acceptance_alert_at', outcome.sentAt || nowIso, results)) results.ownerAlerts++;
        }
      }
      // Coach the Easer while acceptance is slipping but before it hits the floor.
      if (acc != null && acc >= COACH_BAND_LOW && acc < COACH_BAND_HIGH) {
        const lastCoach = p.coaching_email_at ? new Date(p.coaching_email_at).getTime() : 0;
        if (nowMs - lastCoach >= COACH_COOLDOWN_DAYS * 86400000) {
          const outcome = await sendCoachingEmail(p, acc);
          if (recordNotification(results, p, 'coaching', outcome)
            && await saveNotificationMarker(sb, p, 'coaching_email_at', outcome.sentAt || nowIso, results)) results.coachingEmails++;
        }
      }
    } catch (relErr) {
      console.error('[tier-check] reliability enforcement error for', p.id, relErr.message || relErr);
      results.notificationMarkerFailures++;
      results.notifications.push({ easerId: p.id, kind: 'reliability', status: 'marker_failed', error: relErr.message || 'reliability_enforcement_failed' });
    }
  }

  console.log('Tier-check complete:', results);
  await logCron('tier-check', { status: results.notificationsFailed || results.notificationMarkerFailures ? 'error' : 'ok',
    records: results.promoted + results.demoted + results.ownerAlerts,
    note: `${results.notificationsSent} sent, ${results.notificationsAlreadySent} previously sent, ${results.notificationsQueued} queued, ${results.notificationsFailed} failed, ${results.notificationMarkerFailures} marker failures` });
  return res.status(200).json({ ok: true, ...results });
}
