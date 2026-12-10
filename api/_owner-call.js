import { normalizeUsPhone } from './_phone.js';

/**
 * _owner-call.js — the ONE place that knows how to put the owner on the phone
 * with a customer without leaking the owner's personal number.
 *
 * WHAT WAS WRONG
 * The owner dashboard renders customer numbers as `tel:` links. Tapping one
 * opens the phone's own dialer, so the call goes out from the owner's personal
 * handset and the customer sees that number on their screen — and keeps it
 * forever. Every callback, every future question, and every time they pass the
 * number to a friend, it reaches a personal phone rather than the business.
 *
 * HOW THIS WORKS (click-to-call bridge)
 *   1. Owner presses Call in the dashboard.
 *   2. Telnyx dials the OWNER's phone, presented as the business number.
 *   3. When the owner answers, Telnyx dials the CUSTOMER, also presented as the
 *      business number, and bridges the two legs.
 *
 * The owner can be anywhere, on any phone, with no browser microphone
 * permission and no change to the Content-Security-Policy. Both legs bill at
 * ordinary outbound rates — roughly seven cents for a five-minute call.
 *
 * The customer only ever sees the business number. That is the entire point.
 */

/** Config for outbound owner calls, or a reason it is not available. */
export function ownerCallConfig(env = process.env) {
  const apiKey = String(env.TELNYX_API_KEY || '').trim();
  const appId = String(env.TELNYX_CALL_CONTROL_APP_ID || '').trim();
  const from = normalizeUsPhone(env.TELNYX_FROM_NUMBER);
  const ownerPhone = normalizeUsPhone(env.OWNER_PERSONAL_PHONE);

  const missing = [];
  if (!apiKey) missing.push('TELNYX_API_KEY');
  if (!appId) missing.push('TELNYX_CALL_CONTROL_APP_ID');
  if (!from) missing.push('TELNYX_FROM_NUMBER (valid E.164)');
  if (!ownerPhone) missing.push('OWNER_PERSONAL_PHONE (valid E.164)');

  return { apiKey, appId, from, ownerPhone, enabled: missing.length === 0, missing };
}

/**
 * Ring the owner first. The customer is dialled only once the owner picks up,
 * so a customer is never left listening to silence while the owner's phone
 * rings — and never called at all if the owner does not answer.
 *
 * `client_state` carries the customer number and booking through the webhook,
 * because Telnyx hands it back untouched on the answer event. It is base64 by
 * Telnyx's contract, not by ours, and holds nothing secret.
 */
export function buildOwnerLegRequest(config, { customerPhone, bookingId, bookingRef }) {
  const to = normalizeUsPhone(customerPhone);
  if (!to) return { ok: false, error: 'The customer does not have a valid US phone number on file.' };

  const clientState = Buffer.from(JSON.stringify({
    v: 1,
    stage: 'owner_leg',
    customer: to,
    bookingId: bookingId || null,
    ref: bookingRef || null,
  })).toString('base64');

  return {
    ok: true,
    customerPhone: to,
    body: {
      connection_id: config.appId,
      to: config.ownerPhone,
      from: config.from,
      client_state: clientState,
      // The owner's own phone should show the business identity too, so a
      // missed call in their recents is recognisable rather than a mystery.
      from_display_name: 'AssembleAtEase',
      timeout_secs: 30,
    },
  };
}

/** Parse the state Telnyx hands back on the answer webhook. */
export function parseClientState(encoded) {
  try {
    const parsed = JSON.parse(Buffer.from(String(encoded || ''), 'base64').toString('utf8'));
    if (!parsed || parsed.v !== 1 || parsed.stage !== 'owner_leg') return null;
    if (!normalizeUsPhone(parsed.customer)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Second leg: dial the customer and join it to the answered owner leg.
 * `link_to` only names the other call; `bridge_on_answer` is what joins the
 * audio when the customer picks up. Without it (Telnyx defaults it to false)
 * both people sit on separate silent lines, which is what happened on every
 * owner call until 2026-10-18.
 */
export function buildCustomerLegRequest(config, state, ownerCallControlId) {
  return {
    connection_id: config.appId,
    to: state.customer,
    from: config.from,
    from_display_name: 'AssembleAtEase',
    link_to: ownerCallControlId,
    bridge_on_answer: true,
    timeout_secs: 45,
    client_state: Buffer.from(JSON.stringify({
      v: 1, stage: 'customer_leg', bookingId: state.bookingId || null, ref: state.ref || null,
      // Lets the hangup of this leg end the owner's leg too.
      peer: ownerCallControlId || null,
    })).toString('base64'),
  };
}

/**
 * The other leg of a two-leg call, from a hangup event's client_state, or null.
 * Both directions: the second leg carries the first as its peer from the start,
 * so the person still on the first leg is not left in silence; the first leg
 * (owner_leg, booking_inbound) is given the second as its peer once that leg is
 * placed (firstLegStateWithPeer), so hanging up first ends the other phone too.
 *
 * Why the first direction matters (owner, 2026-11-21, Telnyx "Concurrent Call
 * Limit Reached"): the account allows 2 outbound calls at once and one owner
 * call uses both. When the owner hung up on an Easer who had not answered, the
 * Easer's phone kept ringing for up to 45 seconds and held a line, so the next
 * call was refused.
 */
const PEER_STAGES = Object.freeze(['customer_leg', 'booking_bridge', 'owner_leg', 'booking_inbound']);
export function peerToHangUp(encoded) {
  try {
    const parsed = JSON.parse(Buffer.from(String(encoded || ''), 'base64').toString('utf8'));
    if (!parsed || parsed.v !== 1 || !PEER_STAGES.includes(parsed.stage)) return null;
    const peer = String(parsed.peer || '').trim();
    return peer || null;
  } catch {
    return null;
  }
}

/**
 * The first leg's client_state with the second leg attached as its peer, for
 * Telnyx's client_state_update. An owner leg keeps everything it had; an
 * inbound call we answered (no state of ours yet) becomes a booking_inbound leg.
 */
export function firstLegStateWithPeer(encoded, peerCallControlId) {
  let parsed = null;
  try { parsed = JSON.parse(Buffer.from(String(encoded || ''), 'base64').toString('utf8')); } catch { parsed = null; }
  const base = parsed && parsed.v === 1 && parsed.stage === 'owner_leg' ? parsed : { v: 1, stage: 'booking_inbound' };
  return Buffer.from(JSON.stringify({ ...base, peer: String(peerCallControlId || '') || null })).toString('base64');
}

/**
 * Ringing while the other phone rings. A second leg is bridged only when it is
 * answered, so until then the person already on the line heard nothing: on
 * 2026-12-10 the owner heard "Connecting your call", then twenty seconds of
 * silence, took it for a dead call and pressed Call again, which the business
 * line refused because the first call was still up. Customers calling the
 * business line sat in the same silence while their Easer's phone rang.
 *
 * Started on the first leg before the second leg is dialled, so the second leg
 * can never be answered first; stopped when the second leg answers.
 * The file is made by scripts/make-ringback-tone.mjs.
 */
export const RINGBACK_AUDIO_PATH = '/assets/audio/ringback-us.wav';
export const RINGBACK_AUDIO_URL = 'https://www.assembleatease.com' + RINGBACK_AUDIO_PATH;

export function ringbackStartRequest() {
  return { audio_url: RINGBACK_AUDIO_URL, audio_type: 'wav', loop: 'infinity', target_legs: 'self' };
}

export function ringbackStopRequest() {
  return { stop: 'all' };
}

/** Which of our call legs a webhook event belongs to, from its client_state. */
export function callLegState(encoded) {
  try {
    const parsed = JSON.parse(Buffer.from(String(encoded || ''), 'base64').toString('utf8'));
    if (!parsed || parsed.v !== 1 || !PEER_STAGES.includes(parsed.stage)) return null;
    return {
      stage: parsed.stage,
      ref: parsed.ref || null,
      bookingId: parsed.bookingId || null,
      peer: String(parsed.peer || '').trim() || null,
    };
  } catch {
    return null;
  }
}

/** The second leg of a two-leg call: the person being called. */
export function isSecondLeg(stage) {
  return stage === 'customer_leg' || stage === 'booking_bridge';
}

/**
 * How a leg ended, from a call.hangup payload, for the record: the cause, which
 * side hung up, the SIP code and how long the leg was up. No phone numbers.
 */
export function callLegOutcome(payload = {}) {
  const start = Date.parse(payload.start_time || '');
  const end = Date.parse(payload.end_time || payload.occurred_at || '');
  const seconds = Number.isFinite(start) && Number.isFinite(end) && end >= start ? Math.round((end - start) / 1000) : null;
  return {
    hangupCause: String(payload.hangup_cause || 'unknown'),
    hangupSource: String(payload.hangup_source || 'unknown'),
    sipCode: payload.sip_hangup_cause == null ? null : String(payload.sip_hangup_cause),
    seconds,
  };
}

/**
 * Telnyx refuses a new call while the business line's outbound calls are all in
 * use ("OB profile channel limit exceeded"). One owner call uses two, so this
 * means a call is still up.
 */
export function isLineBusyError(error) {
  return /channel limit|concurrent calls/i.test(String(error || ''));
}

/** The owner-facing sentence for a call Telnyx would not place. */
export function ownerCallFailureMessage(error) {
  if (isLineBusyError(error)) return 'The business line is on another call. Hang up that call, then press Call again.';
  return 'The call could not be placed: ' + String(error || 'no reason given');
}

/** POST a call to Telnyx. Never throws; the caller decides what a failure means. */
export async function placeCall(config, body, fetchImpl = fetch) {
  try {
    const resp = await fetchImpl('https://api.telnyx.com/v2/calls', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const detail = json?.errors?.[0]?.detail || `HTTP ${resp.status}`;
      return { ok: false, error: detail };
    }
    return { ok: true, callControlId: json?.data?.call_control_id || null };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}
