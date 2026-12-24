import { getSupabase } from '../_supabase.js';
import { privateLineConfig } from '../_private-line.js';
import { easerAppPolicy, isIPhoneBrowser, offersBelongInApp, easerClientHandlesPrivateCall } from '../_easer-app-policy.js';
import { loadBookingItems } from './_booking-items.js';
import {
  hasCurrentEaserAgreement,
  requireAssignedWorkEaser,
  respondWithEaserAccessError,
} from '../_easer-access.js';
import { hasEffectiveEaserMembership } from '../_easer-membership.js';
import {
  BOOKING_STATUS,
  DISPATCH_OFFER_STATUS,
  ACTIVE_BOOKING_STATUSES,
  isTexasZip,
  VISIBLE_ASSIGNMENT_STATUSES,
  computeBookingSplitFromSnapshot,
  SALES_TAX_RATE,
  easerBonusCents,
  EASER_DECLINE_REASONS,
  EASER_DROP_REASONS,
  SCOPE_REPORT_REASONS,
  easerDeclineReason,
} from '../_source-of-truth.js';
import { isOwnerManualLiveFlow } from '../_owner-easer.js';
import { loadCrew, CREW_ROLE } from './_crew.js';
import { loadChangeOrders, changeOrderSplitAddition } from './_change-orders.js';
import { evaluateEaserAppointmentGate } from './_appointment-gates.js';
import { evaluateCustomerContactRelease, maskCustomerNameForEaser } from './_customer-contact-release.js';
import { loadEaserJobExtras, applyEaserJobExtras } from './_easer-job-extras.js';
import { loadEaserScopeReportsByBooking, easerScopeReportView } from './_scope-reports.js';
import {
  loadRequiredCompletionPhotoCounts,
  summarizeCurrentCompletionPhotos,
} from './_completion-evidence.js';

const EASER_JOB_STAGES = Object.freeze(['en_route', 'arrived', 'in_progress']);


const INTERNAL_FINANCIAL_FIELDS = [
  'amount_charged',
  'same_day_fee_cents',
  'same_day_easer_bonus_cents',
  'platform_fee',
  'platform_fee_pct',
  'payment_status',
  'refund_amount',
  'refunded_at',
  'payout_status',
  'payout_mode_snapshot',
  'payout_review_status',
  'paid_out_at',
  'payout_notes',
  'stripe_transfer_status',
  'stripe_transfer_created_at',
  'stripe_bank_payout_status',
  'stripe_bank_payout_paid_at',
  'total_price',
  'tax_amount',
  'assemblecash_redeemed_cents',
  'gift_card_applied_cents',
  'review_reward_discount_cents',
  'cancellation_fee',
  'cancellation_easer_due_cents',
  'cancellation_easer_payout_status',
  'easer_fee_snapshot_easer_id',
  'easer_fee_pct_snapshot',
  'easer_estimated_due_snapshot',
];

// Recognised Texas city names. This is a PRIVACY ALLOWLIST, not a service-area
// list: the address field is free text, and the segment before the state can be
// anything the customer typed — "Private Person", a business, a name. Echoing it
// back to a pro who has not accepted the job would leak exactly what the offer
// stage is meant to withhold, which is why this list exists at all.
const RECOGNISED_CITIES = new Set([
  'austin', 'bee cave', 'buda', 'cedar park', 'dripping springs', 'georgetown',
  'hutto', 'kyle', 'lakeway', 'leander', 'manor', 'pflugerville', 'round rock',
  'sunset valley', 'west lake hills', 'del valle', 'elgin', 'wimberley',
  'san marcos', 'taylor', 'bastrop',
  'houston', 'spring', 'katy', 'the woodlands', 'sugar land', 'pearland',
  'conroe', 'pasadena', 'baytown', 'league city', 'cypress', 'humble', 'tomball',
  'dallas', 'fort worth', 'plano', 'frisco', 'irving', 'arlington', 'garland',
  'mckinney', 'allen', 'denton', 'richardson', 'mesquite', 'grand prairie',
  'san antonio', 'new braunfels', 'schertz', 'converse', 'boerne', 'seguin',
  'lubbock', 'midland', 'odessa', 'amarillo', 'el paso', 'waco', 'temple',
  'killeen', 'tyler', 'bryan', 'college station', 'abilene', 'san angelo',
  'corpus christi', 'brownsville', 'mcallen', 'edinburg', 'laredo', 'beaumont',
]);

// What a pro needs before accepting is "how far is this?", and the ZIP answers
// that on its own. The street is still withheld until acceptance.
//
// This used to check the city against a 15-entry Austin allowlist and return
// "Austin-area service zone" for everything else. Once bookings went statewide
// that became actively WRONG rather than merely vague: a Spring booking (a
// Houston suburb) and a Lubbock booking both announced themselves as Austin, so
// a pro judging a drive off it was being misled.
//
// Now the ZIP is always shown when it is a real Texas ZIP, and the city name is
// added only when it is one we recognise — so an unrecognised city degrades to
// "TX 77389", which is still enough to judge the drive, rather than either
// echoing free text or naming a metro the job is not in.
export function deriveOfferLocation(address) {
  const parts = String(address || '')
    .split(',')
    .map(part => part.trim())
    .filter(Boolean);
  if (!parts.length) return 'Texas service area';

  if (/^(?:USA|US|United States)$/i.test(parts.at(-1))) parts.pop();

  let city = '';
  let zip = '';
  const stateZip = String(parts.at(-1) || '').match(/^(?:TX|Texas)\s+(\d{5})(?:-\d{4})?$/i);
  if (stateZip) {
    city = String(parts.at(-2) || '').trim();
    zip = stateZip[1];
  } else if (/^\d{5}(?:-\d{4})?$/.test(String(parts.at(-1) || ''))
      && /^(?:TX|Texas)$/i.test(String(parts.at(-2) || ''))) {
    zip = String(parts.at(-1)).slice(0, 5);
    city = String(parts.at(-3) || '').trim();
  }

  if (!isTexasZip(zip)) return 'Texas service area';
  if (!RECOGNISED_CITIES.has(city.toLowerCase())) return `TX ${zip}`;
  const titled = city.toLowerCase().replace(/(?:^|[\s-])[a-z]/g, c => c.toUpperCase());
  return `${titled}, TX ${zip}`;
}

/**
 * Everything an Easer needs to decide on a job they have been assigned but have
 * not yet accepted -- without the street address, which waits for acceptance.
 *
 * This used to run only when the booking had an open dispatch_offers row. An
 * OWNER-assigned job never has one: assign.js creates none and cancels any that
 * are open. So a job the owner handed a pro arrived with no street (correctly
 * withheld) and no city either, and the home screen printed "Address TBD" while
 * the assignment email for the same job said "Spring, TX 77389".
 *
 * The city now comes from the same deriveOfferLocation the email uses, so the
 * email, the home screen and the jobs screen cannot disagree. Token, expiry and
 * score still come only from a real offer, because only a real offer has them.
 *
 * _needs_acceptance is the server's verdict that this job is still waiting on
 * this pro. The home screen renders it; it does not work it out (Article 4).
 * Without it the job sat under "Upcoming" looking exactly like a confirmed one,
 * and cron/stale-booking takes it back 24 hours after assignment.
 */
export function enrichUnacceptedAssignments(bookings = [], offerMap = {}) {
  for (const b of bookings) {
    if (b.assembler_accepted_at) continue;
    if (ACTIVE_BOOKING_STATUSES.includes(b.status)) {
      b._offer_location = deriveOfferLocation(b.address);
    }
    b._needs_acceptance = b.status === BOOKING_STATUS.CONFIRMED;
    const offer = offerMap[b.id];
    if (offer) {
      b._offer_expires_at = offer.expires_at;
      b._offer_token      = offer.token;
      b._offer_score      = offer.dispatch_score;
    }
  }
  return bookings;
}

export function redactAssignmentCustomerData(bookings = [], nowMs = Date.now(), { privateCallingOn = privateLineConfig().enabled } = {}) {
  return bookings.map(booking => {
    // One verdict decides both layers, so the phone can never be visible on a
    // job whose scope is hidden, and the two can never drift apart.
    const release = evaluateCustomerContactRelease(booking, nowMs);

    // Layer 1 — job scope. Released at acceptance: the pro cannot plan a route
    // or understand the work without it.
    if (!release.scopeVisible) {
      booking.customer_name = null;
      booking.address = null;
      booking.details = null;
    }

    // Full first name, last initial. An Easer needs to know who is answering the
    // door, not who the person is, and the surname is the piece that makes a
    // customer findable off-platform. Masked HERE rather than in the views: the
    // helper used to live inside my-assignments.html, was applied on the job
    // card and forgotten on the contact block two screens later, and did not
    // exist at all on the dashboard. The owner is unaffected — owner endpoints
    // read the booking directly.
    if (booking.customer_name) {
      booking.customer_name = maskCustomerNameForEaser(booking.customer_name);
    }

    // The customer's email never reaches an Easer. Nothing an Easer does needs
    // it -- messages go through the in-app relay -- so it is not selected above,
    // and it is cleared here too in case any caller passes a full booking row.
    booking.customer_email = null;

    // Layer 2 — the phone. Held until the pre-appointment window closes the
    // customer's free-cancellation exit. See _customer-contact-release.
    if (!release.released) {
      booking.customer_phone = null;
    }
    // Private calling on (api/_private-line.js): the released number is never
    // sent; "Call customer" rings through the private line instead.
    if (release.released && privateCallingOn) {
      booking.customer_phone = null;
      booking._private_call = true;
    }

    // Article 16: a field the pro cannot see must say why and when, never just
    // come back blank. The UI renders this verdict; it does not compute one.
    booking._contact_release = {
      released: release.released,
      code: release.code,
      releasesAt: release.releasesAt,
      leadHours: release.leadHours,
    };

    if (!ACTIVE_BOOKING_STATUSES.includes(booking.status)) booking.assignment_token = null;
    return booking;
  });
}

/**
 * GET /api/booking/my-assignments
 * Returns bookings assigned to the authenticated assembler PLUS any open
 * dispatch offers sent to this Easer that haven't been accepted yet.
 * Requires Bearer JWT auth.
 */
export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  res.setHeader('Cache-Control', 'private, no-store');

  const sb = getSupabase();
  const access = await requireAssignedWorkEaser(req, { supabase: sb });
  if (!access.ok) return respondWithEaserAccessError(res, access);
  const { user, profile: easerProfile, applicationFeeRefundHold } = access;
  const agreementCurrent = hasCurrentEaserAgreement(easerProfile);
  const warnings = [];

  function pushWarning(code, message) {
    warnings.push({ code, message });
  }

  const statusFilter = req.query?.status || null;
  const ACTIVE_STATUSES  = ACTIVE_BOOKING_STATUSES;
  const VISIBLE_STATUSES = VISIBLE_ASSIGNMENT_STATUSES;

  // Membership status comes from the same required profile read used for the
  // active/approved authorization decision, avoiding a second source of truth.
  const easerIsMember = hasEffectiveEaserMembership(easerProfile);
  // Canonical fee — must match the completion payout (assembler-complete.js) so the
  // dashboard estimate never overstates what the Pro will actually receive.

  // ── 0. Jobs this Easer is on as CREW rather than as the lead ────────────
  // assembler_id only names the lead. A helper the owner added is on the job and
  // must see it, or they are expected to show up at an address they cannot read.
  // Read first so the booking query below can include them in one round trip.
  let crewBookingIds = [];
  try {
    const { data: myCrew } = await sb
      .from('booking_crew')
      .select('booking_id')
      .eq('easer_id', user.id)
      .eq('role', 'helper')
      .is('removed_at', null);
    crewBookingIds = [...new Set((myCrew || []).map(r => r.booking_id).filter(Boolean))];
  } catch (crewErr) {
    // Never blank an Easer's job list over a crew lookup. They still see every
    // job they lead; a helper-only job is missing rather than the page breaking.
    console.error('[my-assignments] crew lookup failed:', crewErr?.message || crewErr);
  }

  // ── 1. Bookings assigned to this Easer ──────────────────────────────────
  let query = sb
    .from('bookings')
    .select('id, ref, source, service, customer_name, customer_phone, date, time, return_visit_required, return_visit_date, return_visit_time, return_visit_completed_scope, return_visit_remaining_scope, address, details, status, assigned_at, assembler_accepted_at, completed_at, cancelled_at, checked_in_at, en_route_at, job_started_at, assembler_due, easer_bonus_cents, easer_bonus_reason, amount_charged, platform_fee, platform_fee_pct, payment_status, refund_amount, refunded_at, payout_status, payout_mode_snapshot, payout_review_status, paid_out_at, payout_notes, stripe_transfer_status, stripe_transfer_created_at, stripe_bank_payout_status, stripe_bank_payout_paid_at, expected_bank_arrival_at, assignment_token, total_price, tax_amount, assemblecash_redeemed_cents, gift_card_applied_cents, review_reward_discount_cents, evidence_requested_at, cancellation_fee, cancellation_easer_due_cents, cancellation_easer_payout_status, easer_fee_snapshot_easer_id, easer_fee_pct_snapshot, easer_estimated_due_snapshot, same_day_fee_cents, same_day_easer_bonus_cents, is_test_booking');

  query = crewBookingIds.length
    ? query.or(`assembler_id.eq.${user.id},id.in.(${crewBookingIds.join(',')})`)
    : query.eq('assembler_id', user.id);
  query = query.order('assigned_at', { ascending: false });

  if (statusFilter) {
    query = VISIBLE_STATUSES.includes(statusFilter)
      ? query.eq('status', statusFilter)
      : query.in('status', VISIBLE_STATUSES);
  } else {
    query = query.in('status', VISIBLE_STATUSES);
  }

  const { data: assignedBookings, error } = await query;
  if (error) {
    console.error('My assignments error:', error);
    return res.status(500).json({ error: 'Failed to load assignments' });
  }

  // ── 2. Open dispatch offers not yet accepted — bookings not yet in the list ──
  // These are jobs dispatched to this Easer but assembler_id is still null
  // (or set to someone else). Without this, Easer can't see the job unless
  // they still have the email open.
  let openOffers = [];
  if (!agreementCurrent) {
    // Reminder only. Offers below are still loaded and accepted as normal.
    pushWarning(
      'agreement_update_available',
      'An updated version of the contractor agreement needs your signature. You will keep receiving job offers.',
    );
  }
  if (applicationFeeRefundHold) {
    pushWarning(
      'new_offers_paused',
      'New job offers are temporarily paused. Existing assigned work remains available. Contact support if you need help.',
    );
  } else try {
    const { data, error } = await sb
      .from('dispatch_offers')
      .select('booking_id, expires_at, token, dispatch_score')
      .eq('easer_id', user.id)
      .eq('offer_status', DISPATCH_OFFER_STATUS.SENT)
      .gt('expires_at', new Date().toISOString());
    if (error) throw error;
    openOffers = data || [];
  } catch (offerError) {
    console.error('My assignments open-offers warning:', offerError);
    pushWarning('open_offers_partial_failure', 'Some dispatch offers could not be loaded right now.');
  }

  const assignedIds = new Set((assignedBookings || []).map(b => b.id));
  const unacceptedOfferBookingIds = (openOffers || [])
    .map(o => o.booking_id)
    .filter(id => !assignedIds.has(id));

  let offerBookings = [];
  if (unacceptedOfferBookingIds.length > 0) {
    try {
      const { data, error } = await sb
        .from('bookings')
        .select('id, ref, service, date, time, status, total_price, tax_amount, assemblecash_redeemed_cents, gift_card_applied_cents, address')
        .in('id', unacceptedOfferBookingIds)
        .eq('status', BOOKING_STATUS.CONFIRMED)
        .is('assembler_id', null);
      if (error) throw error;
      offerBookings = data || [];
    } catch (bookingError) {
      console.error('My assignments offer-booking warning:', bookingError);
      pushWarning('offer_bookings_partial_failure', 'Some pending offers could not be expanded into bookings.');
    }
  }

  // Build offer map for enrichment
  const offerMap = {};
  (openOffers || []).forEach(o => { offerMap[o.booking_id] = o; });

  // Enrich offer-only bookings — mark as pending offer, hide customer PII until accepted
  offerBookings.forEach(b => {
    b._is_pending_offer = true;
    b._offer_location = deriveOfferLocation(b.address);
    delete b.address;
    b.customer_name  = null;  // hide until accepted
    b.customer_phone = null;
    b.customer_email = null;
    if (offerMap[b.id]) {
      b._offer_expires_at = offerMap[b.id].expires_at;
      b._offer_token      = offerMap[b.id].token;
      b._offer_score      = offerMap[b.id].dispatch_score;
    }
  });

  // Enrich assigned bookings this Easer has not accepted yet. Must run before
  // redactAssignmentCustomerData, which withholds the street address.
  enrichUnacceptedAssignments(assignedBookings || [], offerMap);

  // Can this Easer refuse the job? An owner-assigned job has NO dispatch_offers
  // row (assign.js stores its token on the booking and nulls dispatch_token), so
  // _offer_token is undefined and the app used to leave the Decline button with
  // no click handler at all — a dead control on a job the Easer could not refuse.
  // Declinable is about the JOB's state, never about whether a token happens to
  // exist; the in-app request is authenticated, which is stronger than a token.
  (assignedBookings || []).forEach(b => {
    b._can_decline = !b.assembler_accepted_at && !b.financial_operation_key;
  });

  // Customer operational contact data is available only while an accepted job
  // is active. Pending/unaccepted assignments and terminal history are always
  // server-redacted so UI mistakes cannot expose retained customer PII.
  // An Easer app too old for the private-line button keeps the number it dials.
  redactAssignmentCustomerData(assignedBookings || [], Date.now(), {
    privateCallingOn: privateLineConfig().enabled && easerClientHandlesPrivateCall(req),
  });

  // ── 3. Merge and add pay estimates ──────────────────────────────────────
  const allBookings = [...offerBookings, ...(assignedBookings || [])];
  allBookings.forEach(booking => {
    booking._return_visit_open = booking.status === BOOKING_STATUS.COMPLETED
      && booking.return_visit_required === true;
    // Released jobs go back to the owner when they cannot be re-offered
    // (api/booking/drop-job.js), so every Easer may release except the owner on
    // their own offline job. A demo account on a test job releases with no strike.
    booking._can_self_drop = !isOwnerManualLiveFlow(booking, easerProfile);
    const appointmentDate = booking.return_visit_required ? booking.return_visit_date : booking.date;
    const appointmentTime = booking.return_visit_required ? booking.return_visit_time : booking.time;
    booking._stage_availability = Object.fromEntries(EASER_JOB_STAGES.map(stage => {
      const gate = evaluateEaserAppointmentGate({
        date: appointmentDate,
        time: appointmentTime,
        stage,
      });
      return [stage, {
        allowed: gate.allowed === true,
        code: gate.code || null,
        earliestAt: gate.earliestAt || null,
        earlyWindowMinutes: Number(gate.earlyWindowMinutes || 0),
      }];
    }));
    delete booking.source;
  });

  const bookingIds = allBookings.map(b => b.id).filter(Boolean);

  // What THIS Easer is owed on each job, and how many people are on it. Read
  // through the one crew loader so the Easer view and the owner view can never
  // disagree about a split.
  // crewSize counts the lead and the helpers. A lead row exists only once a
  // helper joined (migration 150), so the lead is counted whether or not it has
  // a row; a lone lead row from an old backfill is still a one-person job.
  const crewShareByBooking = new Map();
  if (bookingIds.length) {
    try {
      const crewByBooking = await loadCrew(bookingIds, { sb });
      for (const [bookingId, rows] of crewByBooking) {
        const helpers = rows.filter(r => r.role === CREW_ROLE.HELPER && r.payout_status !== 'void');
        const mine = rows.find(r => r.easer_id === user.id);
        if (!mine && !helpers.length) continue;
        crewShareByBooking.set(bookingId, {
          dueCents: Number(mine?.due_cents || 0),
          role: mine?.role || CREW_ROLE.LEAD,
          crewSize: 1 + helpers.length,
          helperDueCents: helpers.reduce((sum, r) => sum + Number(r.due_cents || 0), 0),
        });
      }
    } catch (crewErr) {
      // Degrades to the single-Easer estimate rather than showing nothing.
      console.error('[my-assignments] crew share load failed:', crewErr?.message || crewErr);
    }
  }

  // Approved extra work is paid with the job, so the estimate includes its pay
  // (never its tax). A failed read estimates the base booking.
  let changeOrdersByBooking = new Map();
  if (bookingIds.length) {
    try {
      changeOrdersByBooking = await loadChangeOrders(bookingIds, { sb });
    } catch (changeOrderErr) {
      console.error('[my-assignments] change orders unavailable; estimating the base booking:', changeOrderErr?.message || changeOrderErr);
    }
  }

  if (bookingIds.length) {
    try {
      // Same loader the owner uses, so the two roles can never see different
      // scope. No pricing: the Easer must not see customer money (Rule 3).
      const [itemsByBooking, requiredPhotoCounts] = await Promise.all([
        loadBookingItems(bookingIds, { sb }),
        loadRequiredCompletionPhotoCounts(sb, bookingIds),
      ]);
      allBookings.forEach(booking => {
        booking._booking_items = itemsByBooking.get(booking.id) || [];
        booking._required_completion_photo_count = requiredPhotoCounts.get(booking.id);
        booking._completion_photo_count_known = false;
      });
    } catch (bookingItemsLookupError) {
      console.error('My assignments booking-items warning:', bookingItemsLookupError);
      pushWarning('booking_scope_partial_failure', 'The exact item scope could not be loaded for some jobs.');
      allBookings.forEach(booking => {
        if (!Array.isArray(booking._booking_items)) booking._booking_items = [];
        booking._required_completion_photo_count = null;
        booking._completion_photo_count_known = false;
      });
    }
  }

  const completionEvidenceBookings = allBookings
    .filter(booking => assignedIds.has(booking.id) && booking.job_started_at);
  const completionEvidenceBookingIds = completionEvidenceBookings
    .map(booking => booking.id)
    .filter(Boolean);
  if (completionEvidenceBookingIds.length) {
    try {
      const { data: evidenceRows, error: evidenceError } = await sb
        .from('booking_evidence')
        .select('booking_id, evidence_type, uploaded_by, uploaded_on_behalf_of, created_at')
        .in('booking_id', completionEvidenceBookingIds)
        .eq('evidence_type', 'completion_photo');
      if (evidenceError) throw evidenceError;
      const rowsByBooking = new Map();
      (evidenceRows || []).forEach(row => {
        if (!rowsByBooking.has(row.booking_id)) rowsByBooking.set(row.booking_id, []);
        rowsByBooking.get(row.booking_id).push(row);
      });
      completionEvidenceBookings.forEach(booking => {
        const required = booking._required_completion_photo_count;
        if (!booking.job_started_at || !Number.isInteger(required)) return;
        const summary = summarizeCurrentCompletionPhotos(
          rowsByBooking.get(booking.id) || [],
          { ...booking, assembler_id: user.id },
          required,
          { acceptSuppliedOnBehalf: true },
        );
        booking._completion_photo_uploaded_count = summary.evidenceCount;
        booking._completion_photo_remaining_count = Math.max(
          0,
          summary.requiredAfterRequestCount - summary.evidenceCountAfterRequest,
        );
        booking._completion_photo_count_known = true;
        if (booking.evidence_requested_at) booking._evidence_uploaded = summary.satisfied;
      });
    } catch (evidenceLookupError) {
      console.error('My assignments completion-photo count warning:', evidenceLookupError);
      allBookings.forEach(booking => {
        if (booking.evidence_requested_at) booking._evidence_uploaded = false;
        booking._completion_photo_count_known = false;
        booking._completion_photo_remaining_count = null;
      });
    }
  }

  allBookings.forEach(b => {
    if (b.status === BOOKING_STATUS.COMPLETED && !b._return_visit_open) return;
    // The owner's job boost is paid with the job, so every estimate includes it.
    const jobBonus = easerBonusCents(b);
    if (jobBonus > 0) b._bonus_cents = jobBonus;
    if (b._return_visit_open && Number(b.assembler_due || 0) > 0) {
      b._pay_estimate_lo = Number(b.assembler_due) + jobBonus;
      b._pay_estimate_hi = Number(b.assembler_due) + jobBonus;
      return;
    }
    const price = Number(b.amount_charged || b.total_price) || 0;
    if (price > 0) {
      // Same-day fee is additive — exclude it from the 30/70 base and add the
      // fixed rush bonus, exactly like completion, so the ESTIMATE matches PAYOUT.
      const sdFee = Math.max(0, Number(b.same_day_fee_cents || 0));
      const sdBonus = Math.min(sdFee, Math.max(0, Number(b.same_day_easer_bonus_cents || 0)));
      const sdTax = Math.round(sdFee * SALES_TAX_RATE);
      const rawCharged = b.amount_charged != null ? Number(b.amount_charged) : Number(b.total_price || 0);
      const extra = changeOrderSplitAddition(b, changeOrdersByBooking.get(b.id));
      // Canonical split (tax excluded) — must match the completion payout exactly.
      const split = computeBookingSplitFromSnapshot({
        amountChargedCents: rawCharged + extra.totalCents - (sdFee + sdTax),
        taxCents: (b.tax_amount || 0) + extra.taxCents - sdTax,
        isMember: easerIsMember,
        feePct: b.easer_fee_snapshot_easer_id === user.id
          ? b.easer_fee_pct_snapshot
          : null,
        assemblecashRedeemedCents: b.assemblecash_redeemed_cents || 0,
        reviewRewardDiscountCents: b.review_reward_discount_cents || 0,
        giftCardAppliedCents: b.gift_card_applied_cents || 0,
      });
      const estimateDue = split.assemblerDueCents + sdBonus + jobBonus;
      b._pay_estimate_lo = estimateDue;
      b._pay_estimate_hi = estimateDue;
      if (sdBonus > 0) b._same_day_bonus_cents = sdBonus;

      // On a CREWED job the pool was divided and this person's share is the crew
      // row, not the whole split. Only overridden when a crew actually exists:
      // on a single-Easer job the live computation above is the more accurate
      // number, and every job today is single-Easer. Showing an Easer the whole
      // pool when two people are splitting it would promise pay we will not send
      // (Rule 10).
      //
      // A helper is shown their row. The lead is shown what completion pays
      // them: the pool less the helpers' rows, plus the job boost, which is the
      // lead's (a boost cannot be set once a helper is on the job).
      const myShare = crewShareByBooking.get(b.id);
      if (myShare && myShare.crewSize > 1) {
        // No row of my own means I am the lead: a helper always has a row.
        const isLead = myShare.role === CREW_ROLE.LEAD;
        const myDue = isLead
          ? Math.max(0, split.assemblerDueCents + sdBonus - myShare.helperDueCents) + jobBonus
          : myShare.dueCents;
        b._pay_estimate_lo = myDue;
        b._pay_estimate_hi = myDue;
        b._crew_size = myShare.crewSize;
        b._crew_role = myShare.role;
        if (!isLead) { delete b._bonus_cents; delete b._same_day_bonus_cents; }
      }
    } else if (b.total_price === 0 || b.total_price === null) {
      b._custom_quote = true; // signal to UI: price TBD
    }
  });

  const jobExtras = await loadEaserJobExtras(sb, allBookings, user.id);
  allBookings.forEach(booking => applyEaserJobExtras(booking, jobExtras.get(booking.id)));

  // The Easer's own size report on each job (api/booking/scope-report.js).
  // Before migration 153 there is none, and nothing else changes.
  const scopeReports = await loadEaserScopeReportsByBooking(sb, user.id, allBookings);
  allBookings.forEach(booking => { booking._scope_report = easerScopeReportView(scopeReports.byBooking.get(booking.id)); });
  // Before migration 153 a size report cannot be saved, so the reasons that
  // need one are not offered (a decline or drop with one would be refused).
  const sizeReportsAvailable = !scopeReports.missing;

  // The Easer response carries only the user's earnings and job-operation truth.
  // Raw customer-payment, refund, review, fee, and Stripe-transfer fields remain
  // available to owner and financial workflows but never cross this boundary.
  allBookings.forEach(booking => {
    INTERNAL_FINANCIAL_FIELDS.forEach(field => { delete booking[field]; });
  });

  // iPhone browsers take new work in the Easer app once the owner has set the
  // date (api/_easer-app-policy.js). Accepted jobs always stay listed here.
  const app = easerAppPolicy();
  const offersInApp = offersBelongInApp(req, app);
  const listed = offersInApp ? allBookings.filter(booking => Boolean(booking.assembler_accepted_at)) : allBookings;

  const response = {
    bookings: listed,
    app: { ...app, iphoneBrowser: isIPhoneBrowser(req.headers?.['user-agent']), offersInApp },
    access: {
      agreementCurrent,
      newOffersAllowed: !applicationFeeRefundHold,
    },
    // The one list of each (api/_source-of-truth.js); the app renders these.
    reasons: {
      decline: EASER_DECLINE_REASONS
        .filter(r => r.offered !== false && (sizeReportsAvailable || r.opensSizeReport !== true))
        .map(r => ({ code: r.code, label: r.easerLabel, opensSizeReport: r.opensSizeReport === true })),
      drop: EASER_DROP_REASONS
        .filter(r => sizeReportsAvailable || r.sizeRelease !== true)
        .map(r => ({ label: r.label, sizeRelease: r.sizeRelease })),
      sizeReport: sizeReportsAvailable ? SCOPE_REPORT_REASONS.map(r => ({ code: r.code, label: r.label })) : [],
      sizeReportsAvailable,
      sizeReportLabel: easerDeclineReason('bigger_than_booked')?.easerLabel || null,
    },
  };
  if (warnings.length > 0) {
    response.meta = {
      partial: true,
      warnings,
    };
  }

  return res.status(200).json(response);
}
