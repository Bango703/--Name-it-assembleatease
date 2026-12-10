import { getSupabase } from '../_supabase.js';
import { voiceConfig, verifyVoiceSignature } from '../_voice-call-history.js';
import {
  ownerCallConfig, parseClientState, buildCustomerLegRequest, placeCall, peerToHangUp, firstLegStateWithPeer,
  ringbackStartRequest, ringbackStopRequest, callLegState, isSecondLeg, callLegOutcome,
} from '../_owner-call.js';
import { normalizeUsPhone } from '../_phone.js';
import { rateLimitKey } from '../_ratelimit.js';
import { evaluateCustomerContactRelease } from '../booking/_customer-contact-release.js';
import { ACTIVE_BOOKING_STATUSES } from '../_source-of-truth.js';
import { recordOperationalEvents } from '../_observability.js';

/**
 * POST /api/webhooks/telnyx-call-control — the second half of a click-to-call.
 *
 * When the owner's phone is answered, this dials the customer and bridges the
 * two legs. Nothing else in the platform can do that, because Telnyx only tells
 * us the owner picked up by calling this endpoint.
 *
 * Signature verification is the same Ed25519 check the messaging webhook uses,
 * and for the same reason: this endpoint is public, and without it anyone could
 * forge an answer event and make the business line dial a number of their
 * choosing. The number to dial is never read from the request body — it comes
 * from the client_state this platform itself created when the call started.
 */
export const config = { api: { bodyParser: false } };
const MAX_BYTES = 32768;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Cache-Control', 'no-store');

  const settings = voiceConfig(process.env);
  const publicKey = String(process.env.TELNYX_PUBLIC_KEY || '').trim();
  if (!publicKey) return res.status(503).json({ error: 'Call control is not configured' });

  let raw;
  try {
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > MAX_BYTES) return res.status(413).json({ error: 'Payload too large' });
      chunks.push(bytes);
    }
    raw = Buffer.concat(chunks);
  } catch {
    return res.status(400).json({ error: 'Unable to read event' });
  }

  if (!verifyVoiceSignature(raw, req.headers || {}, publicKey, Date.now())) {
    console.warn('[call-control] signature rejected');
    return res.status(400).json({ error: 'Invalid webhook signature' });
  }

  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'Invalid JSON' }); }

  const payload = event?.data?.payload || {};
  const eventType = String(event?.data?.event_type || '').toLowerCase();

  if (eventType === 'call.initiated' && payload.direction === 'incoming') {
    const result = await routeInboundBookingCall(payload);
    return res.status(200).json({ ok: true, ...result });
  }

  // Either leg ended (unanswered, busy, declined or hung up): end the other one
  // too, so nobody is left holding a silent line and no phone keeps ringing on
  // a line the account needs for the next call. Hanging up a call that already
  // ended is harmless.
  if (eventType === 'call.hangup') {
    await recordLegEnded(payload);
    const peer = peerToHangUp(payload.client_state);
    const cfg = ownerCallConfig();
    if (peer && cfg.apiKey) {
      await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(peer)}/actions/hangup`, {});
      return res.status(200).json({ ok: true, endedPeer: true });
    }
    return res.status(200).json({ ok: true, ignored: eventType });
  }

  // Only the owner leg being answered starts a second call. Every other event
  // is acknowledged and ignored, so a busy tone cannot dial anyone.
  if (eventType !== 'call.answered') return res.status(200).json({ ok: true, ignored: eventType });

  // The person being called picked up: bridge_on_answer has joined the audio,
  // so the ringing the first leg hears stops here.
  const answeredLeg = callLegState(payload.client_state);
  if (answeredLeg && isSecondLeg(answeredLeg.stage)) {
    const cfg = ownerCallConfig();
    if (answeredLeg.peer && cfg.apiKey) {
      await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(answeredLeg.peer)}/actions/playback_stop`, ringbackStopRequest());
    }
    await recordCallEvent({
      event_type: answeredLeg.stage === 'customer_leg' ? 'owner_call_connected' : 'booking_call_connected',
      stage: answeredLeg.stage,
      reason_code: 'answered',
      reason_detail: answeredLeg.ref || '',
      mutation_result: 'bridged',
      payload: { ref: answeredLeg.ref, bookingId: answeredLeg.bookingId },
    });
    return res.status(200).json({ ok: true, connected: true });
  }

  const state = parseClientState(payload.client_state);
  if (!state) return res.status(200).json({ ok: true, ignored: 'not an owner leg' });

  const callControlId = payload.call_control_id;
  if (!callControlId) return res.status(200).json({ ok: true, ignored: 'no call_control_id' });

  const cfg = ownerCallConfig();
  if (!cfg.enabled) {
    console.error('[call-control] owner answered but calling is unconfigured:', cfg.missing.join(', '));
    return res.status(200).json({ ok: true, ignored: 'unconfigured' });
  }

  // The owner hears ringing while the customer's phone rings. Started before
  // the customer is dialled, so the customer cannot answer into it.
  await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/playback_start`, ringbackStartRequest());
  const result = await placeCall(cfg, buildCustomerLegRequest(cfg, state, callControlId));
  // Give the owner leg the customer leg as its peer, so hanging up before the
  // customer answers stops their phone ringing (and frees the line).
  if (result.ok && result.callControlId) {
    await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/client_state_update`, {
      client_state: firstLegStateWithPeer(payload.client_state, result.callControlId),
    }, 'PUT');
  }
  // A customer leg that could not be placed: stop the ringing, say so, hang up.
  if (!result.ok) {
    await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/playback_stop`, ringbackStopRequest());
    await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/speak`, {
      payload: 'The call could not be placed. Please try again.',
      voice: 'female',
      language: 'en-US',
    });
    await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/hangup`, {});
  }

  const sb = getSupabase();
  try {
    await recordOperationalEvents(sb, {
      event_type: result.ok ? 'owner_call_bridged' : 'owner_call_bridge_failed',
      route: '/api/webhooks/telnyx-call-control',
      method: 'POST',
      actor_role: 'cron',
      stage: 'customer_leg',
      reason_code: result.ok ? 'customer_leg_dialing' : 'customer_leg_rejected',
      reason_detail: result.ok ? (state.ref || '') : String(result.error).slice(0, 200),
      // Dialing, not connected: the customer has not answered yet.
      mutation_result: result.ok ? 'customer_dialing' : 'not_dialed',
      payload: { ref: state.ref || null, bookingId: state.bookingId || null },
    });
  } catch { /* logging is never worth failing the request for */ }

  if (!result.ok) console.error('[call-control] customer leg failed:', result.error);

  // Always 200: a non-2xx makes Telnyx retry, which would dial the customer
  // again. One failed bridge is far better than a customer's phone ringing
  // repeatedly.
  return res.status(200).json({ ok: true, bridged: result.ok, settingsEnabled: settings.enabled });
}

async function routeInboundBookingCall(payload) {
  const callControlId = String(payload.call_control_id || '').trim();
  const caller = normalizeUsPhone(payload.from?.phone_number || payload.from);
  const connectionId = String(payload.connection_id || '').trim();
  const cfg = ownerCallConfig();
  if (!callControlId || !caller || !connectionId || !cfg.apiKey || !cfg.from) {
    return { routed: false, ignored: 'missing_call_fields' };
  }

  // Caller ID is a ROUTING HINT, never an identity claim. It is trivially
  // spoofed, so nothing here discloses anything on the strength of it: the
  // bridge rings a number this platform already holds, and neither party ever
  // learns the other's. What spoofing could still buy is making an Easer's
  // phone ring on repeat, so a number gets a small budget of attempts.
  if (!await rateLimitKey(`inbound-call:${caller}`, 'default')) {
    return { routed: false, ignored: 'rate_limited' };
  }

  const sb = getSupabase();
  const now = Date.now();
  const { data: customerBookings } = await sb.from('bookings')
    .select('id, ref, customer_phone, assembler_id, assembler_name, assembler_accepted_at, status, date, time')
    .eq('customer_phone', caller)
    .in('status', ACTIVE_BOOKING_STATUSES)
    .not('assembler_id', 'is', null)
    .not('assembler_accepted_at', 'is', null)
    .order('date', { ascending: true })
    .limit(10);

  const eligibleCustomerBookings = (customerBookings || []).filter(row => evaluateCustomerContactRelease(row, now).released);
  let booking = eligibleCustomerBookings.length === 1 ? eligibleCustomerBookings[0] : null;
  let callerType = 'customer';
  let destination = null;

  if (booking) {
    const { data: easer } = await sb.from('profiles')
      .select('phone')
      .eq('id', booking.assembler_id)
      .eq('role', 'assembler')
      .maybeSingle();
    destination = normalizeUsPhone(easer?.phone);
  } else {
    const { data: easers } = await sb.from('profiles')
      .select('id, phone')
      .eq('role', 'assembler');
    const easer = (easers || []).find(row => normalizeUsPhone(row.phone) === caller);
    if (easer) {
      const { data: easerBookings } = await sb.from('bookings')
        .select('id, ref, customer_phone, assembler_id, assembler_name, assembler_accepted_at, status, date, time')
        .eq('assembler_id', easer.id)
        .in('status', ACTIVE_BOOKING_STATUSES)
        .not('assembler_accepted_at', 'is', null)
        .order('date', { ascending: true })
        .limit(10);
      const eligibleEaserBookings = (easerBookings || []).filter(row => evaluateCustomerContactRelease(row, now).released);
      booking = eligibleEaserBookings.length === 1 ? eligibleEaserBookings[0] : null;
      callerType = 'easer';
      destination = normalizeUsPhone(booking?.customer_phone);
    }
  }

  if (!booking || !destination || destination === caller) {
    return { routed: false, ignored: 'no_active_booking_match' };
  }

  const answer = await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/answer`, {
    webhook_url: 'https://www.assembleatease.com/api/webhooks/telnyx-call-control',
  });
  if (!answer.ok) return { routed: false, ignored: 'answer_failed' };

  // The caller hears ringing while the other phone rings, not silence.
  await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/playback_start`, ringbackStartRequest());
  const outbound = await callControlRequest(cfg.apiKey, 'https://api.telnyx.com/v2/calls', {
    connection_id: connectionId,
    to: destination,
    from: cfg.from,
    link_to: callControlId,
    // Joins the audio when the other person answers; link_to alone does not.
    bridge_on_answer: true,
    timeout_secs: 45,
    client_state: Buffer.from(JSON.stringify({
      v: 1,
      stage: 'booking_bridge',
      bookingId: booking.id,
      ref: booking.ref,
      callerType,
      peer: callControlId,
    })).toString('base64'),
  });
  // The caller's leg learns the other phone, so if they hang up while it rings,
  // that phone stops ringing too.
  const outboundId = outbound.ok ? outbound.data?.data?.call_control_id : null;
  if (outboundId) {
    await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/client_state_update`, {
      client_state: firstLegStateWithPeer(null, outboundId),
    }, 'PUT');
  }
  try {
    await recordOperationalEvents(sb, {
      event_type: outbound.ok ? 'booking_call_bridged' : 'booking_call_bridge_failed',
      route: '/api/webhooks/telnyx-call-control',
      method: 'POST',
      actor_role: 'system',
      stage: 'booking_bridge',
      reason_code: outbound.ok ? 'matched_active_booking' : 'destination_call_rejected',
      reason_detail: booking.ref || '',
      mutation_result: outbound.ok ? 'destination_dialing' : 'not_dialed',
      payload: { bookingId: booking.id, callerType },
    });
  } catch { /* operational logging must not change call routing */ }
  // The call was answered before the second leg was placed, so a failure here
  // leaves someone listening to silence on a line we picked up. Say what
  // happened and hang up rather than let them wait it out.
  if (!outbound.ok) {
    await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/playback_stop`, ringbackStopRequest());
    await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/speak`, {
      payload: 'Sorry, we could not connect you right now. Please try again in a moment.',
      voice: 'female',
      language: 'en-US',
    });
    await callControlRequest(cfg.apiKey, `https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/hangup`, {});
  }

  return { routed: outbound.ok, bookingRef: booking.ref, callerType };
}

// How a leg of one of our two-leg calls ended, so the owner can read what
// happened after "dialing" (Article 14). Before 2026-12-10 the record stopped at
// "customer dialing", and whether anyone answered existed only at Telnyx.
async function recordLegEnded(payload) {
  const leg = callLegState(payload.client_state);
  if (!leg) return;
  const outcome = callLegOutcome(payload);
  const ownerCall = leg.stage === 'owner_leg' || leg.stage === 'customer_leg';
  // Telnyx's "callee" is whoever was dialled: the owner on owner_leg, the called
  // person on the second legs. An inbound caller is the "caller" of their leg.
  const who = { owner_leg: 'owner', customer_leg: 'called person', booking_bridge: 'called person', booking_inbound: 'caller' }[leg.stage];
  const theirSide = leg.stage === 'booking_inbound' ? 'caller' : 'callee';
  const ended = outcome.hangupSource === theirSide ? `${who} hung up`
    : outcome.hangupSource === 'unknown' ? `${who} leg ended` : `${who} leg ended by the platform`;
  await recordCallEvent({
    event_type: ownerCall ? 'owner_call_ended' : 'booking_call_ended',
    stage: leg.stage,
    reason_code: outcome.hangupCause,
    reason_detail: ended + (outcome.seconds == null ? '' : ` after ${outcome.seconds}s`),
    mutation_result: 'call_leg_ended',
    payload: { ref: leg.ref, bookingId: leg.bookingId, ...outcome },
  });
}

async function recordCallEvent(event) {
  try {
    await recordOperationalEvents(getSupabase(), {
      route: '/api/webhooks/telnyx-call-control',
      method: 'POST',
      actor_role: 'system',
      ...event,
    });
  } catch { /* logging is never worth failing a call for */ }
}

async function callControlRequest(apiKey, url, body, method = 'POST') {
  try {
    const response = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const raw = await response.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
    return response.ok ? { ok: true, data } : { ok: false, error: data?.errors?.[0]?.detail || `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}
