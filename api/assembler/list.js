import Stripe from 'stripe';
import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { isStripeConnectEnabled } from '../_stripe-connect.js';
import { normalizeAssemblerProfile } from '../_assembler-state.js';
import { getEaserReadiness, getEaserApprovalReadiness } from '../_easer-readiness.js';
import { hasEffectiveEaserMembership } from '../_easer-membership.js';
import { inspectApplicationText } from '../booking/_relay-contact-guard.js';
import { loadAcceptanceTallies } from '../_easer-acceptance.js';
import { loadOpenWork, workActivityFor } from '../_easer-work-activity.js';
import { serviceNames } from '../_easer-work-preferences.js';
import { inactivityReasons, inactivityNoticeState, loadJobHistory, loadInactivityNotices } from '../_easer-inactivity.js';
import { loadAgreementUpdateNotices } from '../_agreement-standing.js';
import { loadDemoEaserIds } from '../_demo-accounts.js';
import { describeEaserServiceArea } from '../_market-area.js';
import { loadIdentitySteps } from '../_identity-followup.js';
import { identityRecordVerdict, loadIdentityRecords } from '../_identity-outcome.js';
import { countPendingEasers } from './_pending-count.js';

/**
 * GET /api/assembler/list
 * Owner-only: returns all Easer profiles using clean status/tier separation.
 * Status: pending | active | suspended | rejected
 * Tier:   starter | professional | elite (null for non-active)
 */
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const sb = getSupabase();
  // The menu badge needs one number. It gets it from the same status rule as
  // stats.pending below, without reading every profile and checking each ID.
  if (req.query?.badge === '1') {
    const { pending, error } = await countPendingEasers(sb);
    if (error) {
      console.error('Assembler badge error:', error);
      return res.status(500).json({ error: 'Pending applications could not be counted.' });
    }
    return res.status(200).json({ stats: { pending } });
  }
  const { status, tier, search } = req.query;

  let query = sb
    .from('profiles')
    .select('*')
    .eq('role', 'assembler')
    .order('created_at', { ascending: false });

  if (status && status !== 'all') query = query.eq('status', status);
  if (tier && tier !== 'all') query = query.eq('tier', tier);
  if (search) query = query.ilike('full_name', `%${search}%`);

  const { data, error } = await query;
  if (error) {
    console.error('Assembler list error:', error);
    return res.status(500).json({ error: 'Failed to fetch assemblers: ' + error.message });
  }

  const profiles = (data || []).map(sanitizeAssemblerForOwner);
  const requireConnect = isStripeConnectEnabled();
  // Work activity read from bookings and decisions now, not from profile
  // counters: jobs reach an Easer by dispatch or by owner assignment, and both
  // count the same (owner, 2026-10-28).
  // The 30-day rate is what tiers use; the all-time count sits beside it so an
  // Easer with few recent offers still shows their whole record.
  const [workByEaser, acceptance, acceptanceAllTime] = await Promise.all([
    loadOpenWork(sb),
    loadAcceptanceTallies(sb).catch(error => ({ tallies: null, error })),
    loadAcceptanceTallies(sb, new Date(0).toISOString()).catch(error => ({ tallies: null, error })),
  ]);
  for (const result of [acceptance, acceptanceAllTime]) {
    if (result.error) console.error('Assembler list acceptance tally error:', result.error.message || result.error);
  }
  // Inactivity: the reasons a notice would give and where a sent notice stands
  // (api/_easer-inactivity.js). Approved Easers only; unreadable → null, never
  // a confident "inactive".
  const approvedIds = profiles.filter(p => ['active', 'suspended'].includes(p.status)).map(p => p.id);
  const [jobHistory, inactivityNotices, agreementNotices] = await Promise.all([
    loadJobHistory(sb, approvedIds).catch(error => { console.error('Assembler list job history error:', error.message); return null; }),
    loadInactivityNotices(sb, approvedIds).catch(error => { console.error('Assembler list inactivity notice error:', error.message); return null; }),
    // When each was emailed the agreement update: the prior version counts for
    // 30 days after (api/_agreement-standing.js).
    loadAgreementUpdateNotices(sb, approvedIds).catch(error => { console.error('Assembler list agreement notice error:', error.message); return null; }),
  ]);
  // Where each open applicant stands on the ID step (owner, 2026-12-21: half
  // of applicants stopped there and the list said only "pending"). Read from
  // the provider, read-only; one verdict per applicant, decided here.
  const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 8000, maxNetworkRetries: 1 }) : null;
  const identitySteps = await loadIdentitySteps(sb, profiles, { stripe }).catch(error => {
    console.error('Assembler list identity step error:', error?.message || error);
    return new Map();
  });
  // How each verified ID was verified: by the check or by the owner's Mark ID
  // Verified, and whether the age rule saw a date of birth (activity_logs,
  // api/_identity-outcome.js). Unreadable is said on the record, never "none".
  const verifiedIds = profiles.filter(p => p.identity_verified === true).map(p => p.id);
  const identityRecords = await loadIdentityRecords(sb, verifiedIds).catch(error => {
    console.error('Assembler list identity record error:', error?.message || error);
    return null;
  });
  const inactivityFor = profile => {
    if (!approvedIds.includes(profile.id) || !jobHistory || !inactivityNotices || !agreementNotices) return null;
    const history = jobHistory.get(profile.id) || { acceptedJobs: 0, lastAcceptedAt: null };
    return {
      reasons: inactivityReasons(profile, history, { agreementNoticeSentAt: agreementNotices.get(profile.id) || null }),
      acceptedJobs: history.acceptedJobs,
      lastAcceptedAt: history.lastAcceptedAt,
      notice: inactivityNoticeState(inactivityNotices.get(profile.id) || null, profile, history),
    };
  };
  // Two DIFFERENT questions, both answered here so the browser never has to
  // reimplement either:
  //   readiness         — can this Easer take a JOB right now?
  //   approvalReadiness — can the owner APPROVE this application?
  // The owner dashboard previously had no server answer to the second and kept a
  // hand-copy of the paid-XOR-waived fee rule to decide whether to enable the
  // Approve button. Two copies of one money rule is exactly the drift that let an
  // Easer sit permanently un-approvable with a greyed-out button and no reason.
  const assemblers = await Promise.all(profiles.map(async profile => {
    const assembler = normalizeAssemblerProfile(profile);
    return {
      ...assembler,
      // Display normalization may infer active status from a legacy tier. Job
      // readiness must use the stored approval evidence, as dispatch does.
      readiness: await getEaserReadiness(profile, {
        connectRequired: requireConnect,
        agreementNoticeSentAt: agreementNotices && approvedIds.includes(profile.id) ? (agreementNotices.get(profile.id) || null) : undefined,
      }),
      approvalReadiness: getEaserApprovalReadiness(assembler),
      // Same verdict the approve action enforces (api/assembler/update.js).
      applicationScreen: inspectApplicationText(profile.bio),
      workActivity: workActivityFor(profile.id, workByEaser, acceptance.tallies, acceptanceAllTime.tallies),
      inactivity: inactivityFor(profile),
      // Where this Easer gets job offers: home area and travel distance, the
      // same numbers dispatch uses (serviceAreaCheck).
      serviceArea: describeEaserServiceArea(profile),
      // null when this Easer is not an open applicant waiting on the ID step.
      identityStep: identitySteps.get(profile.id) || null,
      // null when the ID is not verified; owner-only lines otherwise.
      identityRecord: identityRecordVerdict(profile, identityRecords ? identityRecords.get(profile.id) || null : null, { unreadable: !identityRecords }),
    };
  }));

  // A demo (App Review) account is listed, labelled, and never counted as a
  // working Easer (api/_demo-accounts.js).
  const demoIds = await loadDemoEaserIds(sb);
  for (const a of assemblers) if (demoIds.has(a.id)) a.is_demo_account = true;
  const working = assemblers.filter(a => !demoIds.has(a.id));
  const stats = {
    total:         assemblers.length,
    pending:       assemblers.filter(a => a.status === 'pending').length,
    active:        working.filter(a => a.status === 'active').length,
    suspended:     assemblers.filter(a => a.status === 'suspended').length,
    rejected:      assemblers.filter(a => a.status === 'rejected').length,
    starter:       working.filter(a => a.status === 'active' && a.tier === 'starter').length,
    professional:  working.filter(a => a.status === 'active' && a.tier === 'professional').length,
    elite:         working.filter(a => a.status === 'active' && a.tier === 'elite').length,
    dispatchEligible: working.filter(a => a.readiness.isReady).length,
    demo:          assemblers.length - working.length,
    connectRequired: requireConnect,
    // The applicants waiting on the ID step: the "Waiting on ID" count is
    // this list's length, and the tab shows exactly these rows.
    idStepWaiting: working.filter(a => a.identityStep).map(a => a.id),
  };

  // The catalog's service names, for the owner's keep-off-services control.
  return res.status(200).json({ assemblers, stats, services: serviceNames() });
}

function sanitizeAssemblerForOwner(profile = {}) {
  // Owner operations need readiness evidence, not reusable bearer secrets or
  // raw device/network fingerprints in browser memory.
  const {
    identity_resume_token,
    contractor_agreement_ip,
    contractor_agreement_user_agent,
    ...safeProfile
  } = profile;
  // An Easer's location-sharing choice is theirs (migration 148): the owner
  // list never carries it, so it can never weigh on how an Easer is treated.
  for (const key of Object.keys(safeProfile)) {
    if (key.startsWith('en_route_location_')) delete safeProfile[key];
  }
  return {
    ...safeProfile,
    has_membership: hasEffectiveEaserMembership(profile),
  };
}
