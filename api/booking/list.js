import { getSupabase } from '../_supabase.js';
import { loadBookingItems, countAddOns } from './_booking-items.js';
import { summarizeQuoteOffers } from './_quote-offers.js';
import { loadChangeOrders, summarizeChangeOrders, changeOrderEligibility } from './_change-orders.js';
import { loadCrew, summarizeCrew } from './_crew.js';
import { crewPayable } from './_completion-split.js';
import { payoutRouteHolds, payoutRouteFactsFrom } from './_payout-route-hold.js';
import { crewPayoutRouteReady, crewProState, effectiveRouteHolds, loadCrewLedger, perProRouteApplies } from './_crew-payout-route.js';
import { loadConnectReadiness } from '../_easer-pay-in-stripe.js';
import { attachArrivalVerdict } from '../_geocode.js';
import { verifyOwner } from '../_email.js';
import {
  allocateCollectedTaxCents,
  computeBookingFinancialSummary,
} from '../_source-of-truth.js';
import { describeBookingStage } from './_booking-stage.js';
import { bookingHasPaymentActivity } from './_cancellation-stripe-truth.js';
import { ownerCanMoveAppointment, ownerCanUpdateReturnVisit, ownerScheduleEditLock } from '../owner/_schedule-edit-lock.js';
import { usesOwnerCreatedStripePayment } from '../_owner-easer.js';
import { loadReviewAskVerdicts } from '../_review-asks.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const sb = getSupabase();
  const { status, limit, offset, bookingId, ref } = req.query;
  const safeLimit  = Math.min(Math.max(parseInt(limit, 10) || 25, 1), 100);
  const safeOffset = Math.max(parseInt(offset, 10) || 0, 0);

  let query = sb
    .from('bookings')
    .select('*, messages(count)', { count: 'exact' })
    .order('created_at', { ascending: false });

  if (status && status !== 'all') query = query.eq('status', status);
  if (bookingId) query = query.eq('id', String(bookingId));
  if (ref) query = query.eq('ref', String(ref).trim());
  query = query.range(safeOffset, safeOffset + safeLimit - 1);

  const { data, error, count } = await query;

  if (error) {
    console.error('List bookings error:', error);
    return res.status(500).json({ error: 'Failed to fetch bookings' });
  }

  // Enrich with assembler name/tier/rating — separate query avoids FK constraint uncertainty
  if (data && data.length) {
    const bookingIds = data.map(booking => booking.id);
    const { data: manualPaymentEvents, error: manualPaymentEventsError } = await sb
      .from('owner_manual_payment_events')
      .select('id, booking_id, amount_cents, refunded_cents, latest_refund_id, refunded_at, refund_reason, payment_method, processing_fee_cents, stripe_payment_intent_id, stripe_charge_id, stripe_created_at, booking_total_before_cents, booking_total_after_cents, discount_cents, adjustment_note, payment_note, created_at')
      .in('booking_id', bookingIds)
      .order('created_at', { ascending: true });
    if (manualPaymentEventsError && data.some(booking => booking.source === 'owner_manual')) {
      console.error('Owner manual payment ledger lookup error:', manualPaymentEventsError);
      return res.status(503).json({
        error: 'Owner-manual payment and refund balances cannot be verified. Apply migration 045 and retry.',
        code: 'OWNER_MANUAL_REFUND_LEDGER_UNAVAILABLE',
      });
    }

    const paymentsByBookingId = new Map();
    (manualPaymentEvents || []).forEach(event => {
      if (!paymentsByBookingId.has(event.booking_id)) paymentsByBookingId.set(event.booking_id, []);
      paymentsByBookingId.get(event.booking_id).push(event);
    });

    data.forEach(booking => {
      const paymentEvents = paymentsByBookingId.get(booking.id) || [];
      const ledgerGrossCents = paymentEvents.reduce(
        (sum, event) => sum + Number(event.amount_cents || 0),
        0,
      );
      const ledgerRefundedCents = paymentEvents.reduce(
        (sum, event) => sum + Number(event.refunded_cents || 0),
        0,
      );
      const ledgerProcessingFeeCents = paymentEvents.reduce(
        (sum, event) => sum + Number(event.processing_fee_cents || 0),
        0,
      );
      const ledgerNetCents = Math.max(0, ledgerGrossCents - ledgerRefundedCents);
      const manualStripeRefundableCents = paymentEvents
        .filter(event => ['stripe_manual', 'card_on_site'].includes(event.payment_method))
        .reduce(
          (sum, event) => sum + Math.max(
            0,
            Number(event.amount_cents || 0) - Number(event.refunded_cents || 0),
          ),
          0,
        );
      const legacyCollectedCents = booking.source === 'owner_manual'
        && booking.payment_collected === true
        && paymentEvents.length === 0
        ? Number(booking.amount_charged ?? booking.total_price ?? 0)
        : 0;
      const amountCollectedCents = paymentEvents.length ? ledgerNetCents : legacyCollectedCents;
      booking.payment_events = paymentEvents;
      booking.manual_payment_gross_cents = ledgerGrossCents;
      booking.amount_paid_cents = paymentEvents.length ? ledgerGrossCents : legacyCollectedCents;
      booking.manual_refunded_cents = ledgerRefundedCents;
      booking.manual_stripe_refundable_cents = manualStripeRefundableCents;
      booking.amount_collected_cents = amountCollectedCents;
      booking.remaining_balance_cents = Math.max(
        0,
        Number(booking.total_price || 0) - (paymentEvents.length ? ledgerGrossCents : legacyCollectedCents),
      );
      booking.payment_ledger_legacy = legacyCollectedCents > 0;
      const isOwnerManual = booking.source === 'owner_manual';
      const ownerManualGrossCents = paymentEvents.length ? ledgerGrossCents : legacyCollectedCents;
      booking.financial_summary = computeBookingFinancialSummary({
        // Owner-created bookings must never turn an unpaid total into revenue.
        // Their verified payment ledger (or the audited legacy full-payment
        // flag) is the only customer-money source of truth.
        amountChargedCents: isOwnerManual ? ownerManualGrossCents : booking.amount_charged,
        totalPriceCents: isOwnerManual ? 0 : booking.total_price,
        giftCardAppliedCents: isOwnerManual ? 0 : (booking.gift_card_applied_cents || 0),
        refundAmountCents: isOwnerManual && paymentEvents.length
          ? ledgerRefundedCents
          : booking.refund_amount,
        taxAmountCents: isOwnerManual && paymentEvents.length
          ? allocateCollectedTaxCents({
            invoiceTotalCents: booking.total_price,
            invoiceTaxCents: booking.tax_amount,
            grossCollectedCents: ledgerGrossCents,
          })
          : booking.tax_amount,
        stripeFeeCents: isOwnerManual && paymentEvents.length
          ? ledgerProcessingFeeCents
          : booking.stripe_fee,
        assemblerDueCents: booking.assembler_due,
        payoutAmountCents: booking.payout_amount,
        easerBonusCents: booking.easer_bonus_cents,
        easerReimbursementCents: booking.easer_reimbursement_cents,
      });
    });

    const aIds = [...new Set(data.filter(b => b.assembler_id).map(b => b.assembler_id))];
    if (aIds.length) {
      const { data: profiles } = await sb
        .from('profiles')
        .select('id, full_name, tier, rating, completed_jobs, phone, payout_method_preference')
        .in('id', aIds);
      if (profiles) {
        const pm = {};
        profiles.forEach(p => { pm[p.id] = p; });
        data.forEach(b => {
          if (b.assembler_id && pm[b.assembler_id]) {
            b.assembler_name  = pm[b.assembler_id].full_name;
            b.assembler_tier  = pm[b.assembler_id].tier;
            b.assembler_rating= pm[b.assembler_id].rating;
            b.assembler_jobs  = pm[b.assembler_id].completed_jobs;
            b.assembler_phone = pm[b.assembler_id].phone || null;
            b.assembler_payout_method_preference = pm[b.assembler_id].payout_method_preference || null;
          }
        });
      }
    }

    // Recipient truth, not sender labels, determines what is unread for the
    // owner. Customer and Easer messages are both operationally important.
    const bIds = bookingIds;
    const { data: unreadMsgs, error: unreadError } = await sb
      .from('messages')
      .select('booking_id, sender')
      .in('booking_id', bIds)
      .eq('recipient_type', 'owner')
      .is('read_at', null);
    if (unreadError) {
      console.error('Unread booking messages lookup error:', unreadError);
      return res.status(503).json({
        // Any failure here was blamed on migration 037, which is applied. The
        // real cause could be a timeout, RLS, or anything else — pass Postgres's
        // own words through rather than inventing one (Article 16).
        error: `Bookings loaded, but owner message notifications could not be verified: ${unreadError.message || 'reason unknown'}`,
        code: 'MESSAGE_NOTIFICATION_TRUTH_UNAVAILABLE',
      });
    }
    // The owner must see exactly the scope the customer bought and the Easer
    // will be shown — including add-ons. Without this the owner priced quotes
    // blind while the Easer had the full list.
    try {
      const itemsByBooking = await loadBookingItems(bookingIds, { sb, includePricing: true });
      data.forEach(booking => {
        const groups = itemsByBooking.get(booking.id) || [];
        booking._booking_items = groups;
        booking._add_on_count = countAddOns(groups);
      });
    } catch (itemsError) {
      console.error('Owner booking-items lookup error:', itemsError);
      // Null (not []) so the dashboard can say "could not load" rather than
      // silently render an empty scope that looks like "no add-ons".
      data.forEach(booking => { booking._booking_items = null; booking._add_on_count = null; });
    }

    // Where each booking stands, and whether Decline is possible, decided here
    // by the rules the server acts on. The dashboard renders these; it does not
    // work out a stage or a closing action of its own (AAE-SWYEKDE7TW: an
    // unpaid checkout read as a job for today, and offered a Decline the
    // server always refuses).
    data.forEach(booking => {
      const stage = describeBookingStage(booking);
      booking._stage = stage.key;
      booking._stage_label = stage.label;
      booking._stage_kind = stage.kind;
      booking._stage_waiting_on = stage.waitingOn;
      booking._decline_allowed = !bookingHasPaymentActivity(booking);
    });

    // The last secure payment link each unpaid booking was sent, and whether it
    // arrived, so the owner sees it before sending another that only repeats it
    // (Rule 16; AAE-SWYEKDE7TW already had a delivered link). Optional: an
    // unreadable log says so rather than implying none was sent.
    const linkIds = data
      .filter(booking => ['pending', 'failed'].includes(String(booking.payment_status || '')) && booking.stripe_payment_intent_id)
      .map(booking => booking.id);
    if (linkIds.length) {
      const { data: linkRows, error: linkError } = await sb.from('notification_log')
        .select('booking_id, status, sent_at, provider_accepted_at, delivered_at')
        .eq('notification_type', 'payment_continuation')
        .eq('recipient_type', 'customer')
        .in('booking_id', linkIds)
        .order('sent_at', { ascending: false });
      const lastByBooking = new Map();
      for (const row of linkRows || []) if (!lastByBooking.has(row.booking_id)) lastByBooking.set(row.booking_id, row);
      data.forEach(booking => {
        if (!linkIds.includes(booking.id)) return;
        if (linkError) { booking._payment_link_last = { unknown: true }; return; }
        const row = lastByBooking.get(booking.id);
        booking._payment_link_last = row
          ? { status: row.status, sentAt: row.provider_accepted_at || row.sent_at, deliveredAt: row.delivered_at || null }
          : null;
      });
    }

    // Whether the owner may ask this customer for a review, and the open case
    // to warn about: the rule api/review-request.js enforces (api/_review-asks.js).
    // Optional: an unreadable source leaves the button, marked unchecked, and
    // the send re-checks everything first.
    const reviewable = data.filter(booking => booking.status === 'completed' && booking.customer_email);
    if (reviewable.length) {
      try {
        const verdicts = await loadReviewAskVerdicts(sb, reviewable);
        reviewable.forEach(booking => { booking._review_ask = verdicts.get(booking.id) || { unknown: true }; });
      } catch (reviewAskError) {
        console.error('[list] review ask lookup failed:', reviewAskError?.message || reviewAskError);
        reviewable.forEach(booking => { booking._review_ask = { unknown: true }; });
      }
    }

    // Arrival verification, decided HERE and rendered there. The thresholds and
    // the accuracy weighting are one rule in one module (Article 4) — the owner
    // dashboard must not grow a second opinion about what "at the address" means.
    // The owner gets the verdict and distance; where the Easer stood
    // (arrived_lat, arrived_lng) is removed before the rows leave the server.
    data.forEach(booking => {
      attachArrivalVerdict(booking);
    });

    // Who else is on each job, and what each person is owed. Read through the one
    // crew loader so the owner panel and the Easer dashboard can never disagree
    // about a split. Optional enrichment, exactly like change orders below: a
    // crew lookup fault must not degrade a booking whose money is perfectly fine.
    let crewReadOk = true;
    try {
      const crewByBooking = await loadCrew(bookingIds, { sb, strict: true });
      // Names are resolved here rather than joined in SQL so the loader stays a
      // pure crew reader and this stays the only place that needs profiles.
      const crewEaserIds = [...new Set([...crewByBooking.values()].flat().map(c => c.easer_id))];
      const namesById = new Map();
      if (crewEaserIds.length) {
        const { data: profs } = await sb.from('profiles').select('id, full_name').in('id', crewEaserIds);
        for (const pr of profs || []) namesById.set(pr.id, pr.full_name);
      }
      data.forEach(booking => {
        const rows = (crewByBooking.get(booking.id) || []).map(c => ({
          ...c, easer_name: namesById.get(c.easer_id) || 'Easer',
        }));
        booking._crew = rows;
        booking._crew_summary = summarizeCrew(rows);
      });
    } catch (crewError) {
      console.error('[list] crew load failed:', crewError?.message || crewError);
      crewReadOk = false;
      data.forEach(booking => { booking._crew = []; });
    }

    // Approved change orders change what the customer owes and what the Easer is
    // paid on, so the owner must see them on the booking, not only in Stripe.
    let changeOrdersReadOk = true;
    try {
      const ordersByBooking = await loadChangeOrders(bookingIds, { sb });
      data.forEach(booking => {
        const rows = ordersByBooking.get(booking.id) || [];
        booking._change_orders = rows;
        booking._change_order_summary = summarizeChangeOrders(rows);
        const eligible = changeOrderEligibility(booking);
        booking._change_order_eligible = eligible.ok;
        booking._change_order_blocked_reason = eligible.ok ? null : eligible.reason;
      });
    } catch (changeOrderError) {
      // Change orders are an OPTIONAL enrichment. The booking, its money, its
      // items and its Easer are all loaded and correct; only the extras lookup
      // failed. Degrading the whole booking view over it — a red "totals may be
      // incomplete" on every job — is worse than the failure itself, and reads
      // as data loss on records that are perfectly fine.
      //
      // A first attempt tried to classify WHY it failed (missing table vs real
      // error) and still showed red for the "real" case. That was the same
      // mistake twice: guessing at error codes, and letting a backend problem
      // shout from a place the owner cannot act on. A backend failure belongs in
      // the platform-errors panel, which is exactly where console.error puts it.
      console.error('Change-order lookup error:', changeOrderError?.message || changeOrderError);
      changeOrdersReadOk = false;
      data.forEach(booking => {
        booking._change_orders = [];
        booking._change_order_summary = { count: 0, rows: [], billableTotalCents: 0, billableTaxCents: 0, capturedTotalCents: 0, refundedCents: 0, pendingTotalCents: 0, pendingCount: 0, openCount: 0, cardNotConfirmedCount: 0 };
        // The one place it DOES surface is the control the owner would reach for,
        // stated plainly instead of as an alarm.
        booking._change_order_eligible = false;
        booking._change_order_blocked_reason = 'Additional work is unavailable right now.';
      });
    }

    // A completed job's payout: what each pro is paid (crewPayable, the same
    // amount "Record payout for this pro" records) and what holds it from the
    // one-payee paths (payoutRouteHolds, the same verdict the hourly release
    // and the finance views read). A crew or change-order read that failed
    // holds and says so rather than showing a guess.
    //
    // Migration 151: on the Connect rail the hourly run then pays each pro
    // their own transfer, so each row also says where the pay comes from,
    // whether it was sent, and what happens next (crewProState).
    const routeReady = data.some(b => b.status === 'completed')
      ? (await crewPayoutRouteReady(sb)) === true
      : false;
    // With 151: what each recorded pro was paid (the boost part the others are
    // still owed depends on it) and whether each pro's Stripe account can take
    // a transfer, so a row never says "Sends automatically" for a pro the
    // hourly run will skip. The same reads the hourly run and the Pay gate use.
    const crewJobs = routeReady ? data.filter(b => b.status === 'completed') : [];
    let ledgerByBooking = new Map();
    let connectByPro = new Map();
    if (crewJobs.length) {
      try {
        ledgerByBooking = await loadCrewLedger(sb, crewJobs.map(b => b.id));
      } catch (ledgerError) {
        console.error('Crew payout ledger lookup error:', ledgerError?.message || ledgerError);
        ledgerByBooking = null;
      }
      connectByPro = await loadConnectReadiness(sb, [...new Set(crewJobs.flatMap(b => [b.assembler_id, ...(b._crew || []).map(r => r.easer_id)]).filter(Boolean))]);
    }
    data.forEach(booking => {
      if (booking.status !== 'completed') return;
      const crew = booking._crew || [];
      const ledger = ledgerByBooking ? ledgerByBooking.get(booking.id) || null : null;
      const payable = crewPayable(booking, crew, { splitBoost: routeReady, ledger });
      const rawHolds = payoutRouteHolds(booking, crewReadOk && changeOrdersReadOk
        ? payoutRouteFactsFrom(crew, booking._change_orders || [])
        : null);
      const connectMode = booking.payout_mode_snapshot === 'stripe_connect';
      booking._crew_payable = [payable.lead, ...payable.helpers].filter(Boolean).map(p => {
        const state = crewProState(p, { routeReady, connectMode, connectReady: connectByPro.has(p.easerId) ? connectByPro.get(p.easerId) : null });
        return {
          easer_id: p.easerId,
          easer_name: p.row ? (crew.find(c => c.id === p.row.id)?.easer_name || 'Easer') : (booking.assembler_name || 'Easer'),
          role: p.role,
          payable_cents: p.payableCents,
          bonus_cents: p.bonusCents || 0,
          paid: p.paid,
          has_crew_row: Boolean(p.row),
          transfer_status: p.row?.transfer_status || null,
          stripe_transfer_id: p.row?.stripe_transfer_id || null,
          source_charge_id: p.row?.source_charge_id || null,
          waiting_reason: p.row?.transfer_last_error || null,
          state: state.state,
          state_label: state.label,
          next_action: state.nextAction,
          owner_may_record: state.ownerMayRecord,
        };
      });
      booking._payout_route_holds = effectiveRouteHolds(booking, rawHolds, { routeReady });
      // Paid one pro at a time by the hourly run (no owner step unless a row says so).
      booking._payout_per_pro_auto = routeReady && connectMode && perProRouteApplies(rawHolds);
      booking._payout_per_pro = perProRouteApplies(rawHolds);
    });

    // What Easers said about the customer after the job (migration 110). Optional:
    // without the table, or on a failed read, the booking shows nothing extra.
    try {
      const { data: feedbackRows, error: feedbackError } = await sb.from('customer_feedback')
        .select('booking_id, easer_id, rating, flagged, flag_reason, note, created_at')
        .in('booking_id', bookingIds);
      if (!feedbackError) {
        const byBooking = new Map();
        (feedbackRows || []).forEach(row => {
          if (!byBooking.has(row.booking_id)) byBooking.set(row.booking_id, []);
          byBooking.get(row.booking_id).push(row);
        });
        data.forEach(booking => { booking._customer_feedback = byBooking.get(booking.id) || []; });
      }
    } catch (feedbackLoadError) {
      console.error('[list] customer feedback load failed:', feedbackLoadError?.message || feedbackLoadError);
    }

    // Easer prices on custom quotes and partner-account bookings (migration
    // 129). Optional: before the migration, or on a failed read, the booking
    // shows nothing extra rather than a wrong count.
    const askedIds = data.filter(b => b.quote_offers_requested_at).map(b => b.id);
    if (askedIds.length) {
      try {
        const { data: offerRows, error: offerError } = await sb.from('quote_price_offers')
          .select('booking_id, status, respond_by').in('booking_id', askedIds);
        if (!offerError) {
          const byBooking = new Map();
          (offerRows || []).forEach(row => {
            if (!byBooking.has(row.booking_id)) byBooking.set(row.booking_id, []);
            byBooking.get(row.booking_id).push(row);
          });
          data.forEach(booking => {
            if (byBooking.has(booking.id)) booking._quote_offers = summarizeQuoteOffers(byBooking.get(booking.id));
          });
        }
      } catch (offerLoadError) {
        console.error('[list] quote offers load failed:', offerLoadError?.message || offerLoadError);
      }
    }
    const partnerIds = [...new Set(data.filter(b => b.commercial_partner_id).map(b => b.commercial_partner_id))];
    if (partnerIds.length) {
      try {
        const { data: partnerRows, error: partnerError } = await sb.from('partner_leads')
          .select('id, name, account_code').in('id', partnerIds);
        if (!partnerError) {
          const byId = new Map((partnerRows || []).map(row => [row.id, row]));
          data.forEach(booking => {
            const partner = byId.get(booking.commercial_partner_id);
            if (partner) booking._partner_account = { id: partner.id, name: partner.name, code: partner.account_code };
          });
        }
      } catch (partnerLoadError) {
        console.error('[list] partner account load failed:', partnerLoadError?.message || partnerLoadError);
      }
    }

    if (unreadMsgs && unreadMsgs.length) {
      const unreadByBooking = new Map();
      unreadMsgs.forEach(message => {
        const current = unreadByBooking.get(message.booking_id) || {
          count: 0,
          customer: false,
          assembler: false,
        };
        current.count += 1;
        if (message.sender === 'customer') current.customer = true;
        if (message.sender === 'assembler') current.assembler = true;
        unreadByBooking.set(message.booking_id, current);
      });
      data.forEach(booking => {
        const unread = unreadByBooking.get(booking.id);
        if (!unread) return;
        booking.unread_message_count = unread.count;
        booking.has_unread_customer_msg = unread.customer;
        booking.has_unread_easer_msg = unread.assembler;
      });
    }
  }

  // Whether Move to a New Time is offered, the Edit dialog's date and time lock
  // that names it, and whether an owner-created job's money is on our Stripe
  // (worked like any card booking), decided here (owner/index.html renders them).
  (data || []).forEach(booking => {
    booking.owner_can_move = ownerCanMoveAppointment(booking);
    booking.owner_can_update_return_visit = ownerCanUpdateReturnVisit(booking);
    booking.schedule_edit_lock = ownerScheduleEditLock(booking);
    booking.owner_created_stripe_payment = usesOwnerCreatedStripePayment(booking);
  });

  return res.status(200).json({ bookings: data || [], count });
}
