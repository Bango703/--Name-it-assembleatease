import { getSupabase } from '../_supabase.js';
import { authenticateBearerUser, respondWithEaserAccessError } from '../_easer-access.js';
import { getEaserReadiness, publicMissingItems } from '../_easer-readiness.js';
import { loadAgreementUpdateNotice } from '../_agreement-standing.js';

export function toPublicEaserReadiness(readiness = {}, profile = null) {
  return {
    isReady: readiness.isReady === true,
    agreementCurrent: readiness.agreementCurrent === true,
    // The last day the prior version counts, once the Easer has been emailed
    // the update and while it still does (api/_agreement-standing.js).
    agreementUpdateDueDate: readiness.agreementStanding === 'window' ? (readiness.agreementUpdateDueDate || null) : null,
    codeOfConductAccepted: readiness.codeOfConductAccepted === true,
    missingItems: publicMissingItems(readiness),
    // Whether every step other than going online is done. The app needs this to
    // tell "still has setup steps" from "just offline": isReady is false in both.
    requirementsReady: typeof readiness.requirementsReady === 'boolean' ? readiness.requirementsReady : null,
    // The owner's note with a photo request, shown beside the upload button.
    photoRequestNote: profile?.profile_photo_requested_at ? (profile.profile_photo_request_note || null) : null,
    accountStatus: readiness.accountStatus || null,
    suspended: readiness.accountStatus === 'suspended',
  };
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'private, no-store');

  const authenticated = await authenticateBearerUser(req);
  if (!authenticated.ok) return respondWithEaserAccessError(res, authenticated);

  const sb = getSupabase();
  const { data: profile, error } = await sb
    .from('profiles')
    .select('id, role, status, application_status, tier, is_available, phone, identity_verified, contractor_agreement_signed_at, contractor_agreement_version, code_of_conduct_agreed_at, application_fee_paid, application_fee_waived, fee_waived_by_owner, application_fee_refunded, application_fee_refunded_cents, application_fee_refund_pending_cents, application_fee_refund_review_required_at, application_fee_refund_review_reason, account_closure_status, application_decision_key, sms_consent_at, sms_opted_out_at, stripe_connect_account_id, profile_photo_requested_at, profile_photo_request_note')
    .eq('id', authenticated.user.id)
    .maybeSingle();

  if (error) {
    console.error('[easer-readiness] Profile lookup failed:', error.message || error);
    return res.status(503).json({
      error: 'Job readiness could not be verified. Please retry.',
      code: 'EASER_READINESS_LOOKUP_FAILED',
    });
  }
  if (!profile || profile.role !== 'assembler') {
    return res.status(403).json({ error: 'Easer access required' });
  }

  try {
    const readiness = await getEaserReadiness(profile, {
      requireAvailability: false,
      agreementNoticeSentAt: await loadAgreementUpdateNotice(sb, profile.id),
    });
    return res.status(200).json({ readiness: toPublicEaserReadiness(readiness, profile) });
  } catch (readinessError) {
    console.error('[easer-readiness] Verification failed:', readinessError?.message || readinessError);
    return res.status(503).json({
      error: 'Job readiness could not be verified. Please retry.',
      code: 'EASER_READINESS_CHECK_FAILED',
    });
  }
}
