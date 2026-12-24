/**
 * The re-check of a passed Stripe ID check that our account-holder rule held
 * (owner, 2026-12-23).
 *
 * Brian F.'s ID passed Stripe twice (Dec 3 and Dec 23) and was held both times:
 * the account carried his two first names, the ID his two first names and two
 * last names, and the rule needs the account's last word among the ID's last names. He
 * replied with his legal name as the hold email asked, his account name was
 * corrected, and nothing ran the rule again: a new Stripe check is refused while
 * the current one is verified, and the only way out was Mark ID Verified, which
 * skips the rule and leaves no record.
 *
 * recheckHeldStripeIdentity reads Stripe's own result for the profile's verified
 * session, runs the webhook's rule (api/_identity-outcome.js
 * evaluateStripeIdentity) against the CURRENT account name, and on a pass
 * records it through the webhook's success path (recordIdentityVerified: the
 * same profile fields, the same two emails, keyed so they go once). It is called
 * by the daily follow-up (api/cron/identity-followup.js), so a corrected name
 * clears with no one pressing anything, and by the owner's Use the name on the
 * ID (useIdNameAction, api/assembler/update.js action 'use_id_name').
 *
 * An ID held as under the minimum age never clears here: its hold record
 * (activity_logs, easer_identity_held) is read first, because Stripe stops
 * returning the date of birth 48 hours after the check. A date of birth under
 * the minimum age read here (the restricted key) is put on that record, whatever
 * the name says, by every path that reads it (recordUnderAgeHold).
 */
import Stripe from 'stripe';
import {
  evaluateStripeIdentity,
  identityDocumentCheck,
  identityLegalName,
  identityRestrictedStripe,
  IDENTITY_EVENT,
  IDENTITY_HOLD_REASONS,
  IDENTITY_OVERRIDE_SKIPS,
  loadIdentityHold,
  readStripeIdentityDocument,
  recordIdentityEvent,
  recordIdentityVerified,
} from './_identity-outcome.js';
import { isAwaitingIdentity } from './_identity-followup.js';
import { identityHoldOwnerWords, USE_ID_NAME_LABEL } from './_identity-copy.js';
import { logActivity } from './booking/_activity.js';

/** The platform Stripe client (names on the ID), or null when it is not set up here. */
export function platformIdentityStripe(env = process.env, StripeClient = Stripe) {
  const key = String(env?.STRIPE_SECRET_KEY || '').trim();
  return key ? new StripeClient(key, { timeout: 8000, maxNetworkRetries: 1 }) : null;
}

const sessionIdOf = (profile = {}) => profile.stripe_identity_session_id || profile.stripe_verification_id || null;
const isPersonaCheck = (profile = {}) => profile.identity_provider === 'persona' && !!profile.persona_inquiry_id;

/**
 * Put a date of birth under the minimum age on the hold's record (the webhook
 * did not read it: no restricted key then, or the read failed). No email: the
 * hold the applicant was told about stands. Returns logActivity's { ok }.
 */
export async function recordUnderAgeHold(sb, { profile = {}, sessionId, via }, log = logActivity) {
  return recordIdentityEvent(sb, {
    userId: profile.id,
    eventType: IDENTITY_EVENT.HELD,
    description: `${profile.full_name || 'Easer applicant'}: the ID check re-read the date of birth. ${identityHoldOwnerWords('under_minimum_age').fact}`,
    metadata: { reason: 'under_minimum_age', provider: 'stripe', sessionId, via, accountName: profile.full_name || null },
  }, log);
}

/**
 * Re-run the webhook's rule on a held Stripe check with the current account
 * name. Idempotent. Returns { outcome, sessionId?, reason?, ageConfirmed?, applicantEmail?, error? }:
 *   verified          the rule passes now; recorded through the webhook's success path
 *   already_verified  the profile was verified (before, or by a re-check at the same moment)
 *   still_held        the rule still holds it (reason: the rule's reason)
 *   not_held          not a held Stripe check (no session, not marked failed, session not verified)
 *   not_open          not an open applicant waiting on the ID step
 *   not_stripe        the check is a Persona inquiry
 *   unreadable        Stripe or the hold's record could not be read; nothing changed
 * `profile` must carry the columns isAwaitingIdentity reads plus full_name, email,
 * id_verification_status and the session columns.
 */
export async function recheckHeldStripeIdentity(sb, {
  profile,
  stripe,
  restrictedStripe = null,
  via = 'daily_recheck',
  now = new Date(),
  recordedHold,
} = {}, deps = {}) {
  const record = deps.recordVerified || recordIdentityVerified;
  if (!profile?.id) return { outcome: 'not_held' };
  if (profile.identity_verified === true) return { outcome: 'already_verified' };
  if (isPersonaCheck(profile)) return { outcome: 'not_stripe' };
  const sessionId = sessionIdOf(profile);
  if (!sessionId || profile.id_verification_status !== 'failed') return { outcome: 'not_held', sessionId };
  if (!isAwaitingIdentity(profile)) return { outcome: 'not_open', sessionId };
  if (!stripe) return { outcome: 'unreadable', sessionId, error: 'Stripe is not set up here' };

  const held = recordedHold !== undefined ? recordedHold : await loadIdentityHold(sb, profile.id);
  if (held === undefined) return { outcome: 'unreadable', sessionId, error: 'the hold record could not be read' };
  if (held?.reason === 'under_minimum_age' && held.sessionId === sessionId) {
    return { outcome: 'still_held', sessionId, reason: 'under_minimum_age' };
  }

  let evaluation;
  try {
    evaluation = await evaluateStripeIdentity(stripe, sessionId, profile.full_name, { restrictedStripe, now });
  } catch (error) {
    return { outcome: 'unreadable', sessionId, error: `the ID check could not be read: ${error?.code || error?.type || 'error'}` };
  }
  if (evaluation.session?.status !== 'verified') return { outcome: 'not_held', sessionId, sessionStatus: evaluation.session?.status || null };
  const { check, ageRead } = evaluation;
  if (!check.ok) {
    // An age the re-check read and the webhook did not (this session has no
    // under-age record: that returned above): kept on record, whatever the name
    // says, so no later re-check can pass it once the date of birth is gone.
    if (check.reason === 'under_minimum_age') await recordUnderAgeHold(sb, { profile, sessionId, via }, deps.logActivity);
    return { outcome: 'still_held', sessionId, reason: check.reason };
  }

  const recorded = await record(sb, {
    userId: profile.id,
    profile,
    referenceUpdates: { stripe_identity_session_id: sessionId },
    context: 'Stripe Identity verified on re-check',
    notificationKey: `identity-verified:${sessionId}`,
    onlyIfUnverified: true,
    audit: {
      provider: 'stripe',
      via,
      sessionId,
      ageConfirmed: check.ageChecked === true,
      ageRead,
      // The hold this clears, for the owner's record (identityRecordVerdict).
      heldReason: held?.sessionId === sessionId ? held.reason || null : null,
      heldAccountName: held?.sessionId === sessionId ? held.accountName || null : null,
    },
  });
  if (recorded?.recorded === false) return { outcome: 'already_verified', sessionId };
  return { outcome: 'verified', sessionId, ageConfirmed: check.ageChecked === true, applicantEmail: recorded?.applicantEmail || null };
}

// ── The owner's Use the name on the ID ──────────────────────────────────────

const WORDS = Object.freeze({
  persona: 'This ID check is held in Persona. Compare the names there, then use Mark ID Verified or reject the application.',
  noCheck: 'This Easer has no ID check to read a name from. Nothing was changed.',
  notHeld: 'This ID check is not held, so there is no name to take from it. Nothing was changed.',
  notOpen: 'This application is not open. Nothing was changed.',
  noStripe: 'Stripe is not set up here, so the name on the ID cannot be read. Nothing was changed.',
  unreadable: 'The ID check could not be read from Stripe just now. Nothing was changed. Try again in a minute.',
  recordUnread: 'The record of this hold could not be read just now. Nothing was changed. Try again in a minute.',
  notPassed: 'This ID check has not passed, so there is no name to use. Nothing was changed.',
  nameUnread: 'The name on the ID could not be read. Compare the ID photo yourself, then use Mark ID Verified or reject the application.',
  saveFailed: 'The account name could not be saved. Nothing was changed. Try again in a minute.',
  confirm: 'With this name the ID check passes: the ID is marked verified and the Easer is emailed that it is verified.',
});

const sameName = (a, b) => String(a || '').trim().replace(/\s+/g, ' ') === String(b || '').trim().replace(/\s+/g, ' ');

function verifiedEmailLine(email) {
  if (email?.ok === true && !email.suppressed) return 'The Easer was emailed that the ID is verified.';
  if (email?.ok === true) return 'The ID verified email was not sent again.';
  return 'The ID verified email to the Easer did not send.';
}

/**
 * Owner action 'use_id_name'. Without expectedName it only reads: the legal
 * name on the ID (identityLegalName) and the account name, for the owner to
 * confirm; nothing changes. With expectedName equal to that name it sets
 * profiles.full_name to it, records the change (activity_logs
 * easer_identity_name_from_id), and runs recheckHeldStripeIdentity. The name
 * always comes from Stripe here, never from the browser: expectedName is only
 * the owner's confirmation of what they were shown.
 * Returns { status, body }.
 */
export async function useIdNameAction(sb, { rawProfile, assemblerId, expectedName = null }, deps = {}) {
  const stripe = deps.stripe !== undefined ? deps.stripe : platformIdentityStripe();
  const restrictedStripe = deps.restrictedStripe !== undefined ? deps.restrictedStripe : identityRestrictedStripe();
  const log = deps.logActivity || logActivity;
  const now = deps.now ? deps.now() : new Date();
  const profile = rawProfile || {};
  const refuse = (status, error, code, extra = {}) => ({ status, body: { error, code, ...extra } });

  if (profile.identity_verified === true) {
    return { status: 200, body: { ok: true, action: 'id_name_used', alreadyVerified: true, identityVerified: true, fullName: profile.full_name || '', message: 'This ID is already verified. Nothing was changed.' } };
  }
  if (isPersonaCheck(profile)) return refuse(409, WORDS.persona, 'ID_NAME_PERSONA');
  const sessionId = sessionIdOf(profile);
  if (!sessionId) return refuse(409, WORDS.noCheck, 'ID_NAME_NO_CHECK');
  if (profile.id_verification_status !== 'failed') return refuse(409, WORDS.notHeld, 'ID_NAME_NOT_HELD');
  if (!isAwaitingIdentity(profile)) return refuse(409, WORDS.notOpen, 'ID_NAME_NOT_OPEN');
  if (!stripe) return refuse(503, WORDS.noStripe, 'ID_NAME_STRIPE_UNAVAILABLE');

  const held = await loadIdentityHold(sb, assemblerId);
  if (held === undefined) return refuse(503, WORDS.recordUnread, 'ID_NAME_RECORD_UNREADABLE');
  const underAge = identityHoldOwnerWords('under_minimum_age');
  if (held?.reason === 'under_minimum_age' && held.sessionId === sessionId) {
    return refuse(409, `${underAge.fact} ${underAge.action} Nothing was changed.`, 'ID_NAME_UNDER_AGE');
  }

  let read;
  try {
    read = await readStripeIdentityDocument(stripe, sessionId, { restrictedStripe });
  } catch (error) {
    console.error('[identity] use_id_name read failed:', error?.code || error?.type || 'error');
    return refuse(503, WORDS.unreadable, 'ID_NAME_STRIPE_UNREADABLE');
  }
  if (read.session?.status !== 'verified') return refuse(409, WORDS.notPassed, 'ID_NAME_NOT_PASSED');
  const idName = identityLegalName(read.document);
  if (!idName) return refuse(409, WORDS.nameUnread, 'ID_NAME_UNREADABLE');
  // The name the owner would set must pass the webhook's whole rule (the age
  // too, when the date of birth was read) before anything changes. An age
  // under the minimum is decided first and put on the hold's record.
  const check = identityDocumentCheck(idName, read.document, now);
  if (!check.ok && check.reason === 'under_minimum_age') {
    await recordUnderAgeHold(sb, { profile: { ...profile, id: assemblerId }, sessionId, via: 'owner_use_id_name' }, log);
    return refuse(409, `${underAge.fact} ${underAge.action} Nothing was changed.`, 'ID_NAME_UNDER_AGE');
  }
  if (!check.ok) {
    // The ID's own name failing the name rule (a name of suffixes only) is not
    // something this button can settle.
    return refuse(409, `The name on the ID, ${idName}, does not pass the name check. Compare the ID photo yourself, then use Mark ID Verified or reject the application. Nothing was changed.`, 'ID_NAME_RULE_FAILS');
  }

  const currentName = profile.full_name || '';
  if (expectedName === null || expectedName === undefined || String(expectedName).trim() === '') {
    return {
      status: 200,
      body: {
        ok: true,
        action: 'id_name_preview',
        preview: true,
        idName,
        currentName,
        nameChanges: !sameName(idName, currentName),
        confirmSentence: WORDS.confirm,
        buttonLabel: USE_ID_NAME_LABEL,
      },
    };
  }
  if (!sameName(expectedName, idName)) {
    return refuse(409, `The name on the ID reads ${idName}, not the name you confirmed. Nothing was changed. Confirm that name to use it.`, 'ID_NAME_CHANGED', { idName, currentName });
  }

  const nameChanged = !sameName(idName, currentName);
  let auditRecorded = true;
  if (nameChanged) {
    const { data: saved, error: saveError } = await sb.from('profiles')
      .update({ full_name: idName })
      .eq('id', assemblerId)
      .eq('role', 'assembler')
      .or('identity_verified.is.null,identity_verified.eq.false')
      .select('id')
      .maybeSingle();
    if (saveError) {
      console.error('[identity] use_id_name save failed:', saveError.message || saveError);
      return refuse(503, WORDS.saveFailed, 'ID_NAME_SAVE_FAILED');
    }
    if (!saved?.id) return refuse(409, 'This Easer changed while you were looking. Nothing was changed. Reload the record.', 'ID_NAME_STALE');
    const audit = await recordIdentityEvent(sb, {
      userId: assemblerId,
      eventType: IDENTITY_EVENT.NAME_FROM_ID,
      actorType: 'owner',
      description: `Owner set the account name from "${currentName}" to "${idName}", the legal name on the ID check (${USE_ID_NAME_LABEL}).`,
      metadata: { previousName: currentName, newName: idName, sessionId },
    }, log);
    auditRecorded = audit?.ok === true;
  }

  const recheck = await recheckHeldStripeIdentity(sb, {
    profile: { ...profile, full_name: idName },
    stripe,
    restrictedStripe,
    via: 'owner_use_id_name',
    now,
    recordedHold: held,
  }, deps);

  const lead = nameChanged ? `The account name is now ${idName}` : `The account name was already ${idName}`;
  let message;
  if (recheck.outcome === 'verified') {
    message = `${lead}, and the ID is verified. ${verifiedEmailLine(recheck.applicantEmail)} Review the application to approve it.`;
  } else if (recheck.outcome === 'already_verified') {
    message = `${lead}. The ID was already verified.`;
  } else if (recheck.outcome === 'still_held') {
    const words = identityHoldOwnerWords(recheck.reason);
    message = `${lead}, but the ID check still holds it. ${words.fact} ${words.action}`;
  } else {
    message = `${lead}. The ID check could not be read again just now; the daily re-check finishes it.`;
  }
  if (!auditRecorded) message += ' The name change could not be written to the activity log.';
  return {
    status: 200,
    body: {
      ok: true,
      action: 'id_name_used',
      fullName: idName,
      previousName: currentName,
      nameChanged,
      recheck: recheck.outcome,
      identityVerified: recheck.outcome === 'verified' || recheck.outcome === 'already_verified',
      auditRecorded,
      message,
    },
  };
}

// ── Mark ID Verified: the owner's override ──────────────────────────────────

/**
 * The record of Mark ID Verified (owner, 2026-12-23: it skipped the rule and
 * left nothing behind). The Easer record then says the owner marked it, not
 * the check, and why the check had held it when its record says so
 * (identityRecordVerdict). wasHeld comes from the hold's own record for the
 * current check (a check that simply failed is also 'failed'); null when that
 * record could not be read, and then nothing is claimed. Returns logActivity's { ok }.
 */
export async function recordOwnerIdentityOverride(sb, { profile = {}, assemblerId }, log = logActivity, { loadHold = loadIdentityHold } = {}) {
  const name = profile.full_name || 'this Easer';
  const sessionId = sessionIdOf(profile);
  const held = await loadHold(sb, assemblerId);
  const heldReason = held && sessionId && held.sessionId === sessionId ? held.reason || null : null;
  const wasHeld = held === undefined ? null : !!heldReason;
  const heldWords = IDENTITY_HOLD_REASONS.includes(heldReason) ? ` The ID check had held it. ${identityHoldOwnerWords(heldReason).fact}` : '';
  return recordIdentityEvent(sb, {
    userId: assemblerId,
    eventType: IDENTITY_EVENT.OWNER_OVERRIDE,
    actorType: 'owner',
    description: `Owner override: marked ${name}'s ID verified with Mark ID Verified, not by the ID check. ${IDENTITY_OVERRIDE_SKIPS}${heldWords}`,
    metadata: { previousStatus: profile.id_verification_status || null, sessionId, wasHeld, heldReason },
  }, log);
}
