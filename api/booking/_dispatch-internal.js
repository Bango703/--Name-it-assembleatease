import { randomUUID } from 'crypto';
import { formatAppointmentDate, formatAppointmentDateShort, formatSlotShort } from './_appt-date.js';
import { getSupabase } from '../_supabase.js';
import { parseServiceLocation } from '../_booking-location.js';
import { sendEmail, esc, ownerEmail, EMAIL_SIGN_OFF_SLOT } from '../_email.js';
import { sendPushToUser } from '../_push.js';
import { sendSms } from '../_sms.js';
import { BOOKING_STATUS, ACTIVE_BOOKING_STATUSES, DISPATCH_OFFER_STATUS, computeBookingSplitFromSnapshot, isBookingPaymentReadyForStaffing, serviceAreaCheck, EASER_RELIABILITY_POLICY, TRAVEL_RADIUS_MILES, easerBonusCents } from '../_source-of-truth.js';
import { getEaserReadiness } from '../_easer-readiness.js';
import { hasEffectiveEaserMembership } from '../_easer-membership.js';
import { logActivity } from './_activity.js';
import { DISPATCH_HISTORY_EXCLUSION_STATUSES, notifyOwnerManualDispatch } from './_dispatch-safety.js';
import { loadActiveExclusions } from './_dispatch-exclusions.js';
import { automaticRoundRefusal, loadDispatchAreaSwitches } from '../_dispatch-areas.js';
import { loadEaserStrikes } from '../_easer-reliability.js';
import { loadDemoEaserIds, withoutDemoEasers } from '../_demo-accounts.js';
import { loadWorkPreferences, easerTakesBooking, loadTravelRadii } from '../_easer-work-preferences.js';
import { dispatchRatingPoints } from '../_reviews-truth.js';
import { requiredCrewSizeForLines, servicesSellingCrew } from '../_pricing.js';
import { loadBookingItems } from './_booking-items.js';
import { changeOrderSplitAddition } from './_change-orders.js';
import { loadSnapshotChangeOrders } from './_easer-fee-snapshot.js';

const SITE = 'https://www.assembleatease.com';

// ── Constants (override via env) ─────────────────────────────────────────────
const OFFER_TTL_MIN    = parseInt(process.env.DISPATCH_OFFER_TTL_MINUTES  || '20', 10);
const BATCH_SIZE       = parseInt(process.env.DISPATCH_BATCH_SIZE         || '3',  10);
const MAX_ATTEMPTS     = parseInt(process.env.DISPATCH_MAX_ATTEMPTS       || '3',  10);
const MAX_DAILY_JOBS   = parseInt(process.env.DISPATCH_MAX_DAILY_JOBS     || '3',  10);

// ── Soft supply nudge ────────────────────────────────────────────────────────
// When a job is dispatched, near-ready pros in the area (identity-verified but OFFLINE
// or with a pending agreement/setup) don't get the real offer. This gives them a gentle,
// job-detail-free "work is available near you — come Online" email so they activate and
// start receiving offers. Never sent to online-ready pros (they don't need it), or to
// suspended/rejected/closed accounts. Throttled to once per Easer per day via email dedupe.
function buildWorkAvailableNudge(firstName) {
  const LOGO = 'https://www.assembleatease.com/images/logo.jpg';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f6f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#0d1b2a">
<div style="max-width:520px;margin:0 auto;padding:24px 16px">
  <div style="text-align:center;margin-bottom:14px"><img src="${LOGO}" alt="AssembleAtEase" width="40" height="40" style="border-radius:50%;display:inline-block"/></div>
  <div style="background:#fff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden">
    <div style="padding:22px 24px;border-bottom:3px solid #00BFFF">
      <div style="font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.08em;color:#00BFFF">Work available near you</div>
      <div style="font-size:20px;font-weight:800;margin-top:6px">A job just came in near you, ${esc(firstName)}.</div>
    </div>
    <div style="padding:24px">
      <p style="font-size:15px;line-height:1.6;color:#334155;margin:0 0 12px">You didn’t get this one because your account isn’t set to receive offers yet — but jobs like it are coming into your area. Get ready and you’ll be matched automatically.</p>
      <p style="font-size:14px;line-height:1.7;color:#334155;margin:0 0 4px"><strong>To start receiving offers:</strong> open the app, come <strong>Online</strong>, and finish any remaining setup (like accepting the current agreement).</p>
      <p style="margin:22px 0 4px;text-align:center"><a href="${SITE}/assembler/" style="display:inline-block;background:#00BFFF;color:#04222c;font-weight:800;text-decoration:none;padding:12px 24px;border-radius:999px">Open the app &amp; go Online</a></p>
      ${EMAIL_SIGN_OFF_SLOT}
    </div>
  </div>
  <p style="font-size:12px;color:#94a3b8;text-align:center;margin-top:14px">You’re receiving this because you’re registered as an AssembleAtEase Easer.</p>
</div></body></html>`;
}

async function sendSoftJobNudges(sb, offeredEaserIds, bookingZip) {
  try {
    if (!/^\d{5}$/.test(String(bookingZip || '').trim())) return; // no usable job location → skip
    const { data: candidates, error } = await sb.from('profiles')
      .select('id, full_name, email, zip, is_available')
      .eq('role', 'assembler')
      .in('status', ['active', 'pending'])
      .eq('identity_verified', true)
      .or('account_closure_status.is.null,account_closure_status.eq.cancelled');
    if (error || !candidates?.length) return;
    const offered = new Set(offeredEaserIds || []);
    const demoEaserIds = await loadDemoEaserIds(sb);
    // "Near you" is the offer rule: within the Easer's own travel distance.
    const radii = await loadTravelRadii(sb, candidates.map(c => c.id));
    for (const e of candidates) {
      if (offered.has(e.id) || !e.email) continue;      // already got the real offer
      if (demoEaserIds.has(e.id)) continue;             // demo accounts are never nudged toward real work
      if (e.is_available === true) continue;            // already online — no nudge needed
      if (!serviceAreaCheck(bookingZip, { zip: e.zip, travel_radius_miles: radii.get(e.id) }).ok) continue; // outside their travel distance
      const first = String(e.full_name || 'there').split(' ')[0] || 'there';
      await sendEmail({
        to: e.email,
        subject: 'A job is available near you — come Online',
        html: buildWorkAvailableNudge(first),
        replyTo: ownerEmail(),
        meta: { notificationType: 'easer_work_available', recipientType: 'easer', recipientUserId: e.id, dedupeWindowMin: 1440 },
      }).catch(() => {});
    }
  } catch (e) {
    console.error('sendSoftJobNudges failed:', e?.message || e);
  }
}

export const CREW_ASSIGNMENT_REQUIRED = 'CREW_ASSIGNMENT_REQUIRED';

/** The owner's words for a booking that needs more than one pro. */
export function crewAssignmentMessage(crewSize) {
  return crewSize === 2 ? '2-person job: assign both pros' : `${crewSize}-person job: assign all ${crewSize} pros`;
}

export const CREW_SIZE_UNREADABLE = 'CREW_SIZE_UNREADABLE';
export const CREW_SIZE_UNREADABLE_MESSAGE = 'Crew size could not be read: assign by hand';

/**
 * The pros a booking needs: bookings.required_crew_size as sold, or, for a
 * booking read before migration 149 (no such column), the most any of its
 * lines needs in the catalog. The line read is tried twice. If it still fails,
 * a booking for a service that sells a line for two or more pros is
 * `unreadable` (held for the owner, never offered to one pro); any other
 * booking is one pro, so an ordinary job is never held by a lookup error.
 * Returns { crewSize, unreadable }.
 */
export async function readBookingCrew(sb, booking) {
  const stored = Number(booking?.required_crew_size);
  if (Number.isInteger(stored) && stored >= 1) return { crewSize: Math.min(4, stored), unreadable: false };
  if (!booking?.id) return { crewSize: 1, unreadable: false };
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const groups = (await loadBookingItems(booking.id, { sb })).get(booking.id) || [];
      return { crewSize: requiredCrewSizeForLines(groups.flatMap(group => group.items.map(item => ({ service: group.label, name: item.name })))), unreadable: false };
    } catch (error) {
      lastError = error;
    }
  }
  console.error('[dispatch] crew size read failed:', lastError?.message || lastError);
  const service = String(booking.service || '');
  const mayNeedCrew = servicesSellingCrew().some(name => service.includes(name));
  return { crewSize: 1, unreadable: mayNeedCrew };
}

/**
 * The owner hold for a crew answer, or null when one pro may be offered the
 * job: { code, message }. One place for the words dispatch and Retry show.
 */
export function crewHoldFor({ crewSize, unreadable } = {}) {
  if (unreadable) return { code: CREW_SIZE_UNREADABLE, message: CREW_SIZE_UNREADABLE_MESSAGE };
  if (crewSize > 1) return { code: CREW_ASSIGNMENT_REQUIRED, message: crewAssignmentMessage(crewSize) };
  return null;
}

/** The crew a booking needs, as a number (see readBookingCrew). */
export async function bookingRequiredCrewSize(sb, booking) {
  return (await readBookingCrew(sb, booking)).crewSize;
}

/**
 * Dispatch a confirmed booking to the best available Easers.
 * Writes per-Easer offer records to dispatch_offers table.
 * Called internally — no HTTP request, no auth check.
 *
 * Returns { dispatched, message, offeredTo, dryRun? }
 */
export async function dispatchBooking(bookingId, { dryRun = false, excludeEaserId = null, ownerRequested = false } = {}) {
  const sb = getSupabase();

  const { data: booking, error: bErr } = await sb
    .from('bookings').select('*').eq('id', bookingId).single();
  if (bErr || !booking) return { dispatched: 0, message: 'Booking not found' };
  if (booking.status !== BOOKING_STATUS.CONFIRMED) return { dispatched: 0, message: `Booking not confirmed (status: ${booking.status})` };
  if (!isBookingPaymentReadyForStaffing(booking)) {
    return {
      dispatched: 0,
      message: `Payment is not verified for dispatch (payment status: ${booking.payment_status || 'missing'})`,
      blocked: true,
      code: 'DISPATCH_PAYMENT_NOT_VERIFIED',
    };
  }
  if (booking.financial_operation_key || booking.financial_operation_type || booking.financial_operation_started_at
      || booking.financial_reconciliation_required_at || booking.cancellation_reconciliation_required_at) {
    return { dispatched: 0, message: 'Booking locked by a financial operation or reconciliation review' };
  }
  if (booking.assembler_id) return { dispatched: 0, message: 'Already assigned' };
  if (booking.selected_quote_offer_id && booking.quote_offer_crew_size > 1) {
    if (!dryRun) await sb.from('bookings').update({ needs_manual_dispatch: true }).eq('id', booking.id).is('assembler_id', null);
    return { dispatched: 0, message: 'Selected quote requires a crew. Assign and confirm each crew member before dispatch.', code: 'QUOTE_CREW_ASSIGNMENT_REQUIRED' };
  }
  // A booking sold as a job for two or more pros (bookings.required_crew_size,
  // migration 149) is never offered to one pro: not by an automatic round and
  // not by the owner's Dispatch Now. It comes to the owner once, who assigns
  // the lead and adds the second pro. Approving a quote does not clear this.
  const crew = await readBookingCrew(sb, booking);
  const requiredCrewSize = crew.crewSize;
  const crewHold = crewHoldFor(crew);
  if (crewHold) {
    const { message, code } = crewHold;
    if (!dryRun) {
      const { data: flagged } = await sb.from('bookings')
        .update({ needs_manual_dispatch: true })
        .eq('id', booking.id)
        .is('assembler_id', null)
        .not('needs_manual_dispatch', 'is', true)
        .select('id');
      if ((flagged || []).length) {
        await logActivity(sb, {
          bookingId: booking.id,
          eventType: 'dispatch_crew_required',
          actorType: 'system',
          actorName: 'dispatch',
          description: `${booking.ref || booking.id} was not offered automatically. ${message}`,
          metadata: { code, requiredCrewSize },
        });
        await notifyOwnerManualDispatch(sb, { booking, reason: message, source: 'dispatch-crew-size' })
          .catch(error => console.error('[dispatch] crew owner alert failed:', error?.message || error));
      }
    }
    return { dispatched: 0, message, code, requiredCrewSize };
  }
  if (booking.dispatch_paused) return { dispatched: 0, message: 'Dispatch paused by owner' };
  if (booking.needs_manual_dispatch) return { dispatched: 0, message: 'Flagged for manual dispatch' };
  // The owner's area switch (api/_dispatch-areas.js, owner 2026-12-14). A job
  // not offered to anyone yet does not go out automatically in an area the owner
  // switched off, even if it was booked while the area was on: it comes to the
  // owner. A job already offered finishes its rounds. The owner's own Dispatch,
  // Retry and Preview buttons pass ownerRequested and dispatch regardless.
  if (!ownerRequested && !booking.dispatch_offered_at) {
    const jobZip = parseServiceLocation({ zip: booking.service_zip, address: booking.address }).zip;
    const { rows } = await loadDispatchAreaSwitches(sb);
    const refusal = automaticRoundRefusal({ zip: jobZip, offeredAt: booking.dispatch_offered_at, rows });
    if (refusal) {
      const { message, code } = refusal;
      if (!dryRun) {
        const { data: flagged } = await sb.from('bookings')
          .update({ needs_manual_dispatch: true })
          .eq('id', booking.id)
          .is('assembler_id', null)
          .not('needs_manual_dispatch', 'is', true)
          .select('id');
        if ((flagged || []).length) {
          // dispatch_status stays as it was: 'manual_required' means dispatch ran
          // and gave up (strandedReason, ops-alert), and here it never ran.
          await logActivity(sb, {
            bookingId: booking.id,
            eventType: 'dispatch_area_off',
            actorType: 'system',
            actorName: 'dispatch',
            description: `${booking.ref || booking.id} was not offered automatically. ${message}`,
            metadata: { code, zip: jobZip },
          });
          await notifyOwnerManualDispatch(sb, { booking, reason: message, source: 'dispatch-area-switch' })
            .catch(error => console.error('[dispatch] area-off owner alert failed:', error?.message || error));
        }
      }
      return { dispatched: 0, message, code };
    }
  }
  if ((booking.dispatch_attempt || 0) >= MAX_ATTEMPTS) {
    return { dispatched: 0, message: `Max dispatch attempts (${MAX_ATTEMPTS}) reached` };
  }

  // Deduplication via dispatch_offers table: check for open (sent) offers
  if (!dryRun) {
    const { data: openOffers, error: openOffersError } = await sb
      .from('dispatch_offers')
      .select('id, expires_at')
      .eq('booking_id', bookingId)
      .eq('offer_status', DISPATCH_OFFER_STATUS.SENT);

    if (openOffersError) {
      console.error('dispatch open-offer lookup error:', openOffersError);
      return { dispatched: 0, message: 'Could not verify current dispatch offers' };
    }

    const stillOpen = (openOffers || []).filter(o => new Date(o.expires_at) > new Date());
    if (stillOpen.length > 0) {
      return { dispatched: 0, message: `${stillOpen.length} offer(s) still open — waiting for Easer response` };
    }
  }

  const { city: bookingCity, zip: bookingZip } = bookingLocation(booking);
  const nowMs       = Date.now();

  const found = await findEligibleEasers(sb, booking, { excludeEaserId });
  if (!found.easers.length) return { dispatched: 0, message: found.message, ...(found.code ? { code: found.code } : {}) };
  let eligible = found.easers;

  // ── Authoritative same-day workload from bookings table ───────────────────
  // Query real active job counts for the booking's scheduled date.
  // This replaces the profile counter (which can drift) and is always accurate.
  // "Active" = booking assigned to this Easer on the same date and not yet done.
  if (booking.date) {
    const { data: sameDayJobs } = await sb
      .from('bookings')
      .select('assembler_id')
      .in('assembler_id', eligible.map(e => e.id))
      .eq('date', booking.date)
      .in('status', ACTIVE_BOOKING_STATUSES);

    const sameDayMap = {};
    (sameDayJobs || []).forEach(b => {
      sameDayMap[b.assembler_id] = (sameDayMap[b.assembler_id] || 0) + 1;
    });

    // Override the stale profile counter with the real-time count
    eligible.forEach(e => { e.active_jobs_today = sameDayMap[e.id] || 0; });

    // Apply the hard daily cap with accurate data
    eligible = eligible.filter(e => e.active_jobs_today < MAX_DAILY_JOBS);
    if (!eligible.length) {
      return { dispatched: 0, message: `All eligible Easers are at the ${MAX_DAILY_JOBS}-job daily limit for ${formatAppointmentDate(booking.date)}` };
    }
  }

  // Never automatically re-offer the same booking to an Easer who already
  // received it. Repeated declined/expired/cancelled offers confuse Easers and
  // can loop forever without reaching manual dispatch.
  const easerIdsWithOfferHistory = new Set();
  if (!dryRun) {
    const { data: existingOffers, error: existingOffersError } = await sb
      .from('dispatch_offers')
      .select('easer_id')
      .eq('booking_id', bookingId)
      .in('offer_status', DISPATCH_HISTORY_EXCLUSION_STATUSES);
    if (existingOffersError) {
      console.error('dispatch offer-history lookup error:', existingOffersError);
      return { dispatched: 0, message: 'Could not verify prior dispatch recipients' };
    }
    (existingOffers || []).forEach(o => easerIdsWithOfferHistory.add(o.easer_id));
  }

  // Easers kept off this booking without an offer row: removed by the owner,
  // proposed another time for this date, dropped it, reported its size, or
  // declined the owner's assignment (api/booking/_dispatch-exclusions.js).
  // Never blocks a job: a missing table or a failed read is logged and
  // dispatch runs as it did before migration 152.
  const exclusions = await loadActiveExclusions(sb, booking);
  if (exclusions.missing) console.error('dispatch exclusions table missing (migration 152); none applied');
  else if (exclusions.error) console.error('dispatch exclusions could not be read (none applied):', exclusions.error);

  const scoreable = eligible.filter(e => !easerIdsWithOfferHistory.has(e.id) && !exclusions.easerIds.has(e.id));
  if (!scoreable.length) {
    return {
      dispatched: 0,
      message: eligible.some(e => exclusions.easerIds.has(e.id))
        ? 'All eligible Easers already received offers or are kept off this job'
        : 'All eligible Easers already received offers',
    };
  }

  // ── Enhanced scoring ──────────────────────────────────────────────────────
  const isHighValue = (booking.total_price || 0) > 20000; // > $200

  // Reliability strikes (late / same-day cancellations of accepted jobs) lower
  // an Easer's place in line while they count. Fails OPEN: if the history
  // cannot be read, dispatch continues exactly as before and never blocks a job.
  let strikesByEaser = new Map();
  try {
    strikesByEaser = await loadEaserStrikes(sb, scoreable.map(e => e.id), { nowMs });
  } catch (strikeError) {
    console.error('dispatch reliability lookup failed (no penalty applied):', strikeError?.message || strikeError);
  }

  const scored = scoreable.map(e => {
    const strikes = strikesByEaser.get(e.id)?.strikes || 0;
    return { ...e, _score: dispatchScore(e, { nowMs, isHighValue, strikes }), _strikes: strikes };
  }).sort((a, b) => b._score - a._score);

  const top = selectOfferRecipients(scored, booking.preferred_easer_ids);

  if (dryRun) {
    return {
      dispatched: 0,
      dryRun: true,
      message: `Dry run — would offer to ${top.length} Easer(s)`,
      offeredTo: top.map(e => ({
        id: e.id,
        name: e.full_name,
        tier: e.tier,
        score: e._score,
        email: e.email,
        rating: e.rating,
        city: e.city,
        distanceMiles: e._distanceMiles ?? null,
        travelRadiusMiles: e._radiusMiles ?? null,
      })),
    };
  }

  // ── Write offer records (one per Easer) ──────────────────────────────────
  const attemptNumber = (booking.dispatch_attempt || 0) + 1;
  const expiresAt = new Date(nowMs + OFFER_TTL_MIN * 60 * 1000).toISOString();
  const now = new Date().toISOString();

  const offerRecords = top.map(e => ({
    booking_id: bookingId,
    easer_id: e.id,
    dispatch_score: e._score,
    token: randomUUID(),
    attempt_number: attemptNumber,
    expires_at: expiresAt,
    notification_sent: false,
  }));

  const { data: insertedOffers, error: offerErr } = await sb
    .from('dispatch_offers')
    .insert(offerRecords)
    .select('id, easer_id, token');

  if (offerErr) {
    console.error('dispatch_offers insert error:', offerErr);
    return {
      dispatched: 0,
      message: offerErr.code === '23505'
        ? 'Another dispatch request already created active offers'
        : 'Failed to create offer records',
    };
  }

  // Build token map: easer_id → token
  const tokenByEaser = {};
  (insertedOffers || []).forEach(o => { tokenByEaser[o.easer_id] = o.token; });

  // ── Atomic booking update ────────────────────────────────────────────────
  // Single update — atomic guard: only proceed if still unassigned
  let bookingUpdateQuery = sb.from('bookings').update({
    dispatch_attempt:    attemptNumber,
    dispatch_offered_at: now,
    dispatch_status:     'offered',
    dispatch_offered_to: top.map(e => e.id), // keep for backwards compat
    needs_manual_dispatch: false,             // clear manual flag on retry
    arrival_nudge_count: 0,
    arrival_nudge_sent_at: null,
  })
    .eq('id', bookingId)
    .is('assembler_id', null)
    .eq('status', BOOKING_STATUS.CONFIRMED)
    .eq('payment_status', booking.payment_status)
    .is('financial_operation_key', null)
    .is('financial_operation_type', null)
    .is('financial_operation_started_at', null);

  bookingUpdateQuery = booking.total_price == null
    ? bookingUpdateQuery.is('total_price', null)
    : bookingUpdateQuery.eq('total_price', booking.total_price);
  bookingUpdateQuery = booking.stripe_payment_intent_id == null
    ? bookingUpdateQuery.is('stripe_payment_intent_id', null)
    : bookingUpdateQuery.eq('stripe_payment_intent_id', booking.stripe_payment_intent_id);
  bookingUpdateQuery = booking.stripe_deposit_intent_id == null
    ? bookingUpdateQuery.is('stripe_deposit_intent_id', null)
    : bookingUpdateQuery.eq('stripe_deposit_intent_id', booking.stripe_deposit_intent_id);

  bookingUpdateQuery = booking.dispatch_paused == null
    ? bookingUpdateQuery.is('dispatch_paused', null)
    : bookingUpdateQuery.eq('dispatch_paused', false);
  bookingUpdateQuery = booking.needs_manual_dispatch == null
    ? bookingUpdateQuery.is('needs_manual_dispatch', null)
    : bookingUpdateQuery.eq('needs_manual_dispatch', false);

  // Serialize competing dispatch rounds against the exact attempt snapshot
  // read above. Only one request can advance the attempt counter.
  bookingUpdateQuery = booking.dispatch_attempt == null
    ? bookingUpdateQuery.is('dispatch_attempt', null)
    : bookingUpdateQuery.eq('dispatch_attempt', booking.dispatch_attempt);

  const { data: updatedBookings, error: bookingUpdateErr } = await bookingUpdateQuery.select('id');

  if (bookingUpdateErr || !updatedBookings?.length) {
    // Booking was just assigned — cancel the offers we just created
    await sb.from('dispatch_offers')
      .update({ offer_status: DISPATCH_OFFER_STATUS.CANCELLED })
      .eq('booking_id', bookingId)
      .in('id', (insertedOffers || []).map(o => o.id));
    return { dispatched: 0, message: 'Booking assigned while dispatching — offers cancelled' };
  }

  // ── Send notifications (non-blocking) ────────────────────────────────────
  let notified = 0;
  const notificationFailures = [];
  // Approved extra work is paid with the job, so the offer shows its pay (never
  // its tax). A failed read offers the base booking's pay.
  const offerExtra = changeOrderSplitAddition(booking, await loadSnapshotChangeOrders(sb, bookingId));
  for (const easer of top) {
    // Notifications/emails OPEN the offer in the app — they NEVER accept it. A job
    // is accepted only when the Easer taps Accept inside the app (source of truth).
    const offerUrl = `${SITE}/assembler/my-assignments?offer=${bookingId}`;

    // Show net pay in the push too, so a Pro isn't blind. AssembleCash is funded
    // by the platform margin, so reward use must not shrink the Easer estimate.
    // The owner's job boost (easer_bonus_cents) rides on top of the split and is
    // paid with the job, so the offer shows it: that is what it is for.
    const estPayCents = booking.total_price > 0
      ? computeBookingSplitFromSnapshot({
          totalPriceCents: booking.total_price + offerExtra.totalCents,
          taxCents: (booking.tax_amount || 0) + offerExtra.taxCents,
          isMember: hasEffectiveEaserMembership(easer),
          assemblecashRedeemedCents: booking.assemblecash_redeemed_cents || 0,
          reviewRewardDiscountCents: booking.review_reward_discount_cents || 0,
          giftCardAppliedCents: booking.gift_card_applied_cents || 0,
        }).assemblerDueCents + easerBonusCents(booking)
      : 0;
    const pushPay = estPayCents > 0
      ? new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency: 'USD',
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        }).format(estPayCents / 100) + ' estimated earnings · '
      : '';
    // Same number as the push, formatted for a 160-char budget.
    const smsPay = estPayCents > 0 ? `$${(estPayCents / 100).toFixed(2)} est. ` : '';
    const pushResult = await sendPushToUser(easer.id, {
      title: 'New Job Available',
      body:  `${booking.service || 'Service'} · ${pushPay}${booking.date || ''}${booking.time ? ' at ' + booking.time : ''} · Tap to review`,
      url:   offerUrl,
      jobId: bookingId,
      urgent: true,
    }, { bookingId, notificationType: 'dispatch_offer', recipientType: 'easer' }).catch(function(err) {
      console.error('[dispatch] Push failed for easer', easer.id, err && (err.message || String(err)));
      return { ok: false, error: err?.message || String(err) };
    });

    let emailResult = { ok: false, error: 'Missing Easer email' };
    try {
      emailResult = await sendEmail({
        to:       easer.email,
        // Ref in the subject for the same reason as assign.js: dedupe keys on
        // subject, so two same-service offers in one city collapsed into one.
        subject:  `New Job Available — ${booking.service || 'Service'} in ${bookingCity} (${booking.ref})`,
        html:     buildOfferEmail(easer, booking, bookingCity, offerUrl, expiresAt, offerExtra),
        replyTo:  'service@assembleatease.com',
        // A dispatch offer is time-boxed and job-specific — never collapse one
        // into an earlier offer. Retries after expiry are legitimate re-offers.
        meta:     { bookingId, notificationType: 'dispatch_offer', recipientType: 'easer', recipientUserId: easer.id, notificationKey: `dispatch-offer:${bookingId}:${easer.id}:${expiresAt}`, expiresAt },
      });
    } catch (err) {
      console.error('Dispatch email error:', easer.email, err.message);
      emailResult = { ok: false, error: err.message };
    }

    // Third channel, same rule as the other two: it OPENS the offer, it never
    // accepts it. Refuses itself when consent was not recorded, so this call is
    // always safe to make. Awaited rather than fired-and-forgotten because a
    // serverless function can be frozen the moment it responds.
    //
    // Deliberately carries the Easer's estimated earnings and NOT the customer
    // total (Rule 3) and no address — a job's location is not disclosed until it
    // is accepted in the app.
    const smsResult = await sendSms({
      recipient: easer,
      body: `New AssembleAtEase job: ${booking.service || 'Service'}${booking.date ? ' ' + formatAppointmentDateShort(booking.date) : ''}${booking.time ? ' at ' + formatSlotShort(booking.time) : ''}. ${smsPay}Open the app to accept. Ref ${booking.ref}`,
      meta: {
        bookingId,
        notificationType: 'dispatch_offer',
        recipientType: 'easer',
        recipientUserId: easer.id,
        notificationKey: `dispatch-offer:${bookingId}:${easer.id}:${expiresAt}`,
        expiresAt,
      },
    });

    const delivered = Boolean(
      (emailResult?.ok && !emailResult?.suppressed)
      || pushResult?.ok
      || smsResult?.ok
    );
    if (emailResult?.logged === false || pushResult?.logged === false) {
      await logActivity(sb, {
        bookingId,
        eventType: 'notification_audit_failed',
        actorType: 'system',
        actorName: 'notifications',
        description: `Job offer notification was attempted for ${easer.full_name || 'Easer'}, but an attempt log could not be saved`,
        metadata: { easerId: easer.id, emailLogError: emailResult?.logError || null, pushLogError: pushResult?.logError || null },
      });
    }
    if (delivered) {
      const { error: sentStateErr } = await sb.from('dispatch_offers')
        .update({ notification_sent: true })
        .eq('booking_id', bookingId)
        .eq('easer_id', easer.id)
        .eq('attempt_number', attemptNumber);
      if (!sentStateErr) notified++;
    } else {
      notificationFailures.push({
        easerId: easer.id,
        easerName: easer.full_name,
        email: easer.email || null,
        emailError: emailResult?.error || emailResult?.reason || null,
        pushError: pushResult?.error || pushResult?.reason || null,
        smsError: smsResult?.error || smsResult?.skipped || null,
      });
      await logActivity(sb, {
        bookingId,
        eventType: 'dispatch_notification_failed',
        actorType: 'system',
        actorName: 'dispatch',
        description: `Job offer created for ${easer.full_name || 'Easer'}, but no notification channel confirmed delivery`,
        metadata: { easerId: easer.id, email: easer.email || null, attemptNumber },
      });
    }
  }

  // Soft supply nudge — pull near-ready pros in the area toward going Online. Fire-and-
  // forget, never blocks or affects the real dispatch; throttled + job-detail-free.
  sendSoftJobNudges(sb, top.map(e => e.id), bookingZip).catch(err => console.error('soft job nudge error:', err?.message || err));

  await logActivity(sb, {
    bookingId,
    eventType: 'dispatched',
    actorType: 'system',
    actorName: 'dispatch',
    description: `Created ${top.length} job offer(s); ${notified} had a channel-confirmed notification`,
    metadata: {
      attemptNumber,
      expiresAt,
      offeredEaserIds: top.map(easer => easer.id),
      notified,
      failedNotificationCount: notificationFailures.length,
    },
  });

  console.log(JSON.stringify({
    event: 'dispatch',
    bookingId,
    attempt: attemptNumber,
    offered: top.length,
    notified,
    expiry: expiresAt,
    easers: top.map(e => ({ id: e.id, name: e.full_name, score: e._score, tier: e.tier })),
  }));

  return {
    dispatched: top.length,
    notified,
    message: notified > 0
      ? `Created ${top.length} offer(s); notified ${notified} Easer(s) — expires in ${OFFER_TTL_MIN} min`
      : `Created ${top.length} offer(s), but no notification channel confirmed delivery`,
    offeredTo: top.map(e => ({
      name: e.full_name,
      tier: e.tier,
      score: e._score,
      token: tokenByEaser[e.id],
    })),
    attemptNumber,
    expiresAt,
    notificationFailures,
  };
}

// ── Address helpers ───────────────────────────────────────────────────────────
/**
 * The job's ZIP and city, for the market gate, proximity scoring and the offer
 * text. The stored service location comes first: bookings from the customer
 * app keep the street address without the city or ZIP (e.g. "7906 Headwaters
 * Trail, 4101" with service_zip 78254), and reading the address alone found no
 * ZIP, so the market gate failed open and a San Antonio job could be offered to
 * any Easer in Texas. The address text is still read when nothing is stored.
 */
export function bookingLocation(booking = {}) {
  const parsed = parseServiceLocation({ zip: booking.service_zip, city: booking.service_city, address: booking.address });
  return {
    zip: parsed.zip || extractZip(booking.address || ''),
    city: parsed.city || extractCity(booking.address || ''),
  };
}

function extractCity(address) {
  if (!address) return '';
  // Format A: "Street, City ST ZIP" — city embedded in last segment before state+zip
  const m = address.match(/,\s*([A-Za-z][A-Za-z\s]+?)\s+[A-Z]{2}\s+\d{5}/);
  if (m) return m[1].trim();
  // Format B: "Street, City, ST ZIP" — city is second-to-last comma segment
  const parts = address.split(',');
  if (parts.length >= 3) return parts[parts.length - 2].trim();
  // No city parseable — return empty so city filter is skipped (not defaulted)
  return '';
}

function extractZip(address) {
  const m = address.match(/\b(\d{5})\b/);
  return m ? m[1] : null;
}

/**
 * The Easers who may be offered this booking: active, verified, ready, in the
 * booking's service market, not a demo account (unless it is a test booking),
 * and, where they set work preferences, taking this service at this time.
 * ONE rule for job offers (dispatchBooking) and price requests on custom quotes
 * (api/booking/_quote-offers.js). The daily job cap and offer history stay in
 * dispatchBooking: they depend on the appointment and on prior offers.
 * @returns {Promise<{easers: object[], message: string|null}>}
 */
/**
 * Who gets this round of offers. A booking with preferred Easers (migration
 * 129: the Easer whose price the customer approved, or a partner account's
 * Easers) goes to those of them still eligible and not yet offered it. Once
 * each has had it, or none is eligible, normal matching takes over.
 */
/**
 * Dispatch points for being near the job: the full 75 within 5 miles, falling
 * evenly to 0 at the platform's longest travel distance. Unknown distance
 * scores 0 (it cannot happen for an eligible Easer; serviceAreaCheck requires it).
 */
export function proximityScore(distanceMiles) {
  const d = Number(distanceMiles);
  if (distanceMiles === null || distanceMiles === undefined || !Number.isFinite(d)) return 0;
  const span = TRAVEL_RADIUS_MILES.max - 5;
  return Math.max(0, Math.round(75 * (1 - Math.max(0, d - 5) / span)));
}

/**
 * One eligible Easer's place in line for an offer. Inputs: tier (with a lower
 * score for a Starter Easer on a job over $200), membership (inactive while
 * Easer membership is off), distance, rating, completed jobs, time since
 * their last job, jobs already that day, and reliability strikes, which come
 * only from accepted jobs (a late or
 * same-day cancellation, a confirmed no-show or problem). Declining or not
 * answering an offer is not an input (owner, 2026-12-23; see
 * docs/decisions/2026-12-23-decline-neutral-dispatch.md). The one thing a
 * decline does is keep that same booking from being offered to them again.
 */
export function dispatchScore(e, { nowMs = Date.now(), isHighValue = false, strikes = 0 } = {}) {
  const strikePenalty = EASER_RELIABILITY_POLICY.dispatchPenaltyPerStrike;
  let score = e.tier === 'elite' ? 400 : e.tier === 'professional' ? 250 : 100;

  // High-value job: penalize starter Easers
  if (isHighValue && e.tier === 'starter') score -= 100;

  if (hasEffectiveEaserMembership(e)) score += 150;
  // Nearer Easers first (0-75; the same ZIP scores the full 75 it always did).
  score += proximityScore(e._distanceMiles);

  // Rating bonus (0–75): a Bayesian average (api/_reviews-truth.js), so an
  // Easer with no reviews ranks like a 4.5 and one review cannot swing it
  // far. Before 2026-12-20 no reviews scored 0 and a 1-star average 15.
  score += dispatchRatingPoints(e);

  // Experience bonus (0–50)
  score += Math.min(50, (e.completed_jobs || 0) * 2);

  // Fairness: hours since last assignment (0–30)
  if (e.last_assigned_at) {
    const hrs = (nowMs - new Date(e.last_assigned_at).getTime()) / 3600000;
    score += Math.min(30, Math.round(hrs));
  } else {
    score += 30; // Never assigned: maximum fairness bonus
  }

  // Overload penalty: already has jobs today
  const jobsToday = e.active_jobs_today || 0;
  if (jobsToday > 1) score -= (jobsToday - 1) * 50;

  // Reliability: each active strike costs points (EASER_RELIABILITY_POLICY).
  if (strikes > 0) score -= strikes * strikePenalty;

  return Math.max(0, score);
}

export function selectOfferRecipients(scored, preferredIds) {
  const preferred = Array.isArray(preferredIds) ? preferredIds.filter(Boolean).map(String) : [];
  if (preferred.length) {
    const chosen = scored.filter(e => preferred.includes(String(e.id)));
    if (chosen.length) return chosen.slice(0, BATCH_SIZE);
  }
  return scored.slice(0, BATCH_SIZE);
}

export async function findEligibleEasers(sb, booking, { excludeEaserId = null } = {}) {
  const bookingZip = bookingLocation(booking).zip;
  // ── Easer eligibility query ───────────────────────────────────────────────
  const { data: easers } = await sb
    .from('profiles')
    .select('id, full_name, email, phone, sms_consent_at, sms_opted_out_at, city, zip, status, application_status, tier, rating, review_count, completed_jobs, has_membership, is_available, identity_verified, contractor_agreement_signed_at, contractor_agreement_version, code_of_conduct_agreed_at, application_fee_paid, application_fee_waived, fee_waived_by_owner, application_fee_refunded, application_fee_refunded_cents, application_fee_refund_pending_cents, application_fee_refund_review_required_at, application_fee_refund_review_reason, account_closure_status, application_decision_key, last_assigned_at, active_jobs_today, stripe_connect_account_id, stripe_connect_onboarding_complete, stripe_connect_charges_enabled, stripe_connect_payouts_enabled, profile_photo_requested_at')
    .eq('role', 'assembler')
    .eq('status', 'active')
    .eq('identity_verified', true)
    .in('tier', ['starter', 'professional', 'elite'])
    .or('account_closure_status.is.null,account_closure_status.eq.cancelled')
    .not('phone', 'is', null);

  if (!easers || !easers.length) return { easers: [], message: 'No eligible Easers in system' };

  // ── Filter by canonical readiness and service area ────────────────────────
  // Payout setup (Stripe Connect) does NOT gate dispatch — offers still flow to
  // approved Easers who haven't finished payout setup; their earnings are held
  // at release (release-payouts) until Stripe payouts are ready.
  // Note: MAX_DAILY_JOBS cap is applied below with authoritative booking counts.
  // Do NOT filter on active_jobs_today here — the profile counter can be stale.
  const readinessPairs = await Promise.all(easers.map(async (easer) => ({
    easer,
    readiness: await getEaserReadiness(easer),
  })));
  // Demo (App Review) accounts get test bookings only. Read with its own query,
  // so this is a no-op until migration 106 adds the column.
  const demoEaserIds = await loadDemoEaserIds(sb);
  const ready = readinessPairs.filter(({ easer, readiness }) => {
    if (!readiness.isReady) return false;
    // When re-dispatching a job a Pro just dropped, don't bounce it straight back
    // to them — it should go to OTHER online Pros (per the drop-and-rematch flow).
    if (excludeEaserId && easer.id === excludeEaserId) return false;
    return true;
  }).map(({ easer }) => easer);

  // Service area: an Easer is offered only jobs within their travel distance of
  // their home ZIP (serviceAreaCheck in _source-of-truth.js). Never match on
  // city NAME, which drifts, and never on a market alone: one ZIP prefix can be
  // 150 miles wide. This replaced a market gate that failed OPEN for an Easer
  // whose ZIP had no market, which offered the Whitehouse and Harker Heights
  // Easers every job in Texas (owner, 2026-11-21: "why are offers being sent to
  // locations thats 200 miles away"). It fails CLOSED: a job or an Easer that
  // cannot be placed on the map goes to nobody, and the job waits for the owner.
  const radii = await loadTravelRadii(sb, ready.map(e => e.id));
  const areaChecks = ready.map(easer => ({
    easer,
    area: serviceAreaCheck(bookingZip, { zip: easer.zip, travel_radius_miles: radii.get(easer.id) }),
  }));
  let eligible = areaChecks.filter(({ area }) => area.ok).map(({ easer, area }) => ({
    ...easer,
    _distanceMiles: area.distanceMiles,
    _radiusMiles: area.radiusMiles,
  }));
  eligible = withoutDemoEasers(eligible, demoEaserIds, booking);

  if (!eligible.length) {
    if (areaChecks.length && areaChecks.every(({ area }) => area.reason === 'job_location_unknown')) {
      return { easers: [], message: `This job's ZIP (${bookingZip || 'none'}) could not be placed on the map. Assign it by hand.`, code: 'JOB_LOCATION_UNKNOWN' };
    }
    return { easers: [], message: 'No ready Easer lives within their travel distance of this job', code: 'NO_EASER_IN_RANGE' };
  }

  // Work preferences (migration 110): the services an Easer takes and the hours
  // they work. Read with its own query and failing open, so an Easer with none
  // set, or a database without the columns, dispatches exactly as before.
  const workPreferences = await loadWorkPreferences(sb, eligible.map(e => e.id));
  if (workPreferences.size) {
    eligible = eligible.filter(e => easerTakesBooking(workPreferences.get(e.id), booking).ok);
    if (!eligible.length) {
      return { easers: [], message: 'No Easer in the area takes this service at this time' };
    }
  }
  return { easers: eligible, message: null };
}

// ── Offer email ───────────────────────────────────────────────────────────────
function buildOfferEmail(easer, booking, city, offerUrl, expiresAt, offerExtra = { totalCents: 0, taxCents: 0 }) {
  const firstName   = (easer.full_name || 'there').split(' ')[0];
  // Net take-home from the canonical split. AssembleCash is platform-funded, so
  // the offer must not look smaller just because the customer used a reward.
  const split = computeBookingSplitFromSnapshot({
    totalPriceCents: (booking.total_price || 0) + offerExtra.totalCents,
    taxCents: (booking.tax_amount || 0) + offerExtra.taxCents,
    isMember: hasEffectiveEaserMembership(easer),
    assemblecashRedeemedCents: booking.assemblecash_redeemed_cents || 0,
    reviewRewardDiscountCents: booking.review_reward_discount_cents || 0,
    giftCardAppliedCents: booking.gift_card_applied_cents || 0,
  });
  const bonusCents = easerBonusCents(booking);
  const payEstimate = booking.total_price > 0
    ? '$' + Math.round((split.assemblerDueCents + bonusCents) / 100).toLocaleString()
      + (bonusCents > 0 ? ' (includes a $' + (bonusCents / 100).toFixed(2) + ' bonus)' : '')
    : 'Custom quote — price set by owner after review';
  const expiryMin   = Math.round((new Date(expiresAt) - Date.now()) / 60000);
  const tierLabel   = { starter: 'Starter', professional: 'Professional', elite: 'Elite' }[easer.tier] || easer.tier;

  return `<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#111">
<div style="max-width:560px;margin:0 auto;padding:20px 16px">
  <div style="background:#fff;border-radius:14px;overflow:hidden;border:1px solid #e5e7eb">
    <div style="background:linear-gradient(135deg,#003d47,#00BFFF);padding:1.5rem;text-align:center">
      <p style="margin:0 0 4px;font-size:0.7rem;font-weight:700;text-transform:uppercase;letter-spacing:0.1em;color:rgba(255,255,255,0.7)">${esc(tierLabel)} Easer</p>
      <h2 style="margin:0;color:#fff;font-size:1.25rem;font-weight:700">New Job Available</h2>
      <p style="margin:6px 0 0;color:rgba(255,255,255,0.85);font-size:0.85rem">Hi ${esc(firstName)} — first to accept gets the job</p>
    </div>
    <div style="padding:1.5rem">
      <div style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:10px;padding:1.1rem;margin-bottom:1.25rem">
        <p style="margin:0 0 8px;font-size:1.05rem;font-weight:700;color:#111">${esc(booking.service)}</p>
        <p style="margin:0 0 4px;font-size:0.875rem;color:#374151">Location: ${esc(city)}</p>
        <p style="margin:0 0 4px;font-size:0.875rem;color:#374151">Date: ${esc(booking.date ? formatAppointmentDate(booking.date) : 'TBD')}${booking.time ? ' · ' + esc(booking.time) : ''}</p>
        <p style="margin:8px 0 0;font-size:0.95rem;font-weight:${booking.total_price > 0 ? '700' : '500'};color:#00BFFF">Est. pay: ${payEstimate}</p>
      </div>
      <div style="background:#fef9ec;border:1px solid #fbbf24;border-radius:8px;padding:0.75rem 1rem;margin-bottom:1.25rem">
        <span style="font-size:0.85rem;color:#92400e;font-weight:600">Offer expires in about ${expiryMin} minutes</span>
      </div>
      <a href="${esc(offerUrl)}" style="display:block;text-align:center;background:#00BFFF;color:#fff;padding:14px 20px;border-radius:8px;text-decoration:none;font-size:0.95rem;font-weight:700">View Job &amp; Respond →</a>
      <p style="margin:10px 0 0;text-align:center;font-size:11px;color:#9ca3af">Opens your dashboard — review the details and tap Accept there.</p>
      ${EMAIL_SIGN_OFF_SLOT}
    </div>
    <div style="padding:0.875rem 1.5rem;border-top:1px solid #f0f0f0;text-align:center;font-size:11px;color:#9ca3af">
      View all your assignments at <a href="${SITE}/assembler/my-assignments" style="color:#00BFFF">AssembleAtEase</a>
    </div>
  </div>
</div></body></html>`;
}
