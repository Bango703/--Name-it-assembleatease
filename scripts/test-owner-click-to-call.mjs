#!/usr/bin/env node
// Owner click-to-call: the customer must never learn the owner's personal
// number, and this endpoint must never become an open dialer.
//
// The owner dashboard renders customer numbers as `tel:` links. Tapping one
// dials from the owner's own handset, so the customer sees that number on their
// screen and keeps it — every callback afterwards reaches a personal phone
// rather than the business. This bridges instead: Telnyx rings the owner,
// presented as the business number, and only dials the customer once the owner
// has picked up.
//
// Two things must hold, and both are asserted here:
//
//   THE NUMBER TO DIAL NEVER COMES FROM THE BROWSER. It is read from the
//   booking. An owner password is not authority to dial an arbitrary number
//   through the business line, and accepting one from the request would turn
//   this into an open dialer the moment that password leaked.
//
//   THE WEBHOOK IS AUTHENTICATED. It is a public endpoint that places outbound
//   calls. Without a signature check anyone could forge an answer event and
//   make the business line dial a number of their choosing.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  ownerCallConfig,
  buildOwnerLegRequest,
  buildCustomerLegRequest,
  parseClientState,
} from '../api/_owner-call.js';

const read = path => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

const CONFIG = {
  apiKey: 'KEY', appId: 'app-1',
  from: '+19792325139', ownerPhone: '+17372906129', enabled: true, missing: [],
};

// ------------------------------------------------------------ configuration --
const off = ownerCallConfig({});
assert.equal(off.enabled, false, 'Calling must be off when unconfigured');
assert.ok(off.missing.length >= 3, 'It must name what is missing, not just fail');

// --------------------------------------------------------- the owner's leg --
const leg = buildOwnerLegRequest(CONFIG, {
  customerPhone: '512-555-0147', bookingId: 'b-1', bookingRef: 'AAE-TEST',
});
assert.equal(leg.ok, true);
assert.equal(leg.body.to, CONFIG.ownerPhone, 'The OWNER is dialled first, not the customer');
assert.equal(leg.body.from, CONFIG.from, 'The call presents the business number');
assert.notEqual(leg.body.to, leg.customerPhone, 'The customer must not be the first leg');

// A customer is never rung before the owner is on the line, and never at all if
// the owner does not answer.
assert.ok(leg.body.timeout_secs > 0, 'The owner leg must time out rather than ring forever');

// Bad numbers are refused rather than dialled.
assert.equal(buildOwnerLegRequest(CONFIG, { customerPhone: '555' }).ok, false);
assert.equal(buildOwnerLegRequest(CONFIG, { customerPhone: '' }).ok, false);

// ------------------------------------------------------------ client state --
const state = parseClientState(leg.body.client_state);
assert.ok(state, 'The state Telnyx returns must be readable');
assert.equal(state.customer, '+15125550147', 'The customer number rides in state, normalised');
assert.equal(state.ref, 'AAE-TEST');

// Anything not produced by this platform is rejected, so a forged answer event
// cannot smuggle in a number to dial.
assert.equal(parseClientState('garbage'), null);
assert.equal(parseClientState(''), null);
assert.equal(
  parseClientState(Buffer.from(JSON.stringify({ v: 1, stage: 'owner_leg', customer: 'nope' })).toString('base64')),
  null,
  'State carrying an invalid number must be rejected',
);
assert.equal(
  parseClientState(Buffer.from(JSON.stringify({ v: 1, stage: 'customer_leg', customer: '+15125550147' })).toString('base64')),
  null,
  'Only an owner leg may trigger a second call',
);

// -------------------------------------------------------- the customer leg --
const second = buildCustomerLegRequest(CONFIG, state, 'ccid-123');
assert.equal(second.to, '+15125550147', 'The second leg dials the customer');
assert.equal(second.from, CONFIG.from, 'The customer sees the business number, never the owner personal one');
assert.notEqual(second.from, CONFIG.ownerPhone, 'The whole point: the personal number is never presented');
assert.equal(second.link_to, 'ccid-123', 'link_to names the owner leg');
// Telnyx defaults bridge_on_answer to false: link_to alone left both people on
// separate silent lines on every owner call until 2026-10-18.
assert.equal(second.bridge_on_answer, true, 'bridge_on_answer is what joins the audio');
const { peerToHangUp } = await import('../api/_owner-call.js');
assert.equal(peerToHangUp(second.client_state), 'ccid-123', 'when the customer leg ends, the owner leg is ended too');
// 2026-11-21: the owner leg learns the customer leg once it is placed, so
// hanging up first stops the customer's phone ringing and frees the line
// (Telnyx allowed 2 concurrent calls; a ringing leg blocked the next call).
const { firstLegStateWithPeer } = await import('../api/_owner-call.js');
const ownerWithPeer = firstLegStateWithPeer(leg.body.client_state, 'cust-leg-9');
assert.equal(peerToHangUp(ownerWithPeer), 'cust-leg-9', 'when the owner hangs up, the ringing customer leg is ended');
assert.equal(parseClientState(ownerWithPeer).customer, '+15125550147', 'the owner leg keeps its own state');
assert.equal(peerToHangUp(leg.body.client_state), null, 'an owner leg names no peer until the customer leg exists');
assert.equal(peerToHangUp(firstLegStateWithPeer(null, 'out-7')), 'out-7', 'an answered inbound call learns its outbound leg');
assert.equal(peerToHangUp(Buffer.from(JSON.stringify({ v: 1, stage: 'something_else', peer: 'x' })).toString('base64')), null);

// --------------------------------------------------------------- endpoints --
const endpoint = await read('api/owner/call-customer.js');
assert.match(endpoint, /verifyOwner\(req\)/, 'The endpoint must be owner-authenticated');
assert.match(endpoint, /resolveCallTarget\(sb, target\)/, 'The number must be read from the named record');

// -------------------------------------------------- every person, one path --
// Owner, 2026-10-16: an AI-line caller had only a case, so the only way to call
// her back was the owner's personal phone.
const targets = await read('api/_owner-call-targets.js');
for (const table of ['bookings', 'operations_cases', 'profiles', 'partner_leads']) {
  assert.match(targets, new RegExp(`\\.from\\('${table}'\\)`), `numbers are read from ${table}`);
}
assert.doesNotMatch(targets, /body\?\.(to|phone|customerPhone|number)/, 'the resolver never reads a number from the request');
const { parseCallTarget, CALL_TARGET_TYPES } = await import('../api/_owner-call-targets.js');
const uuid = '0b0414f3-299e-4724-9a0a-191fdfc3416f';
assert.deepEqual(parseCallTarget({ bookingId: uuid }), { ok: true, type: 'booking', id: uuid }, 'bookingId alone still calls the booking customer');
assert.equal(parseCallTarget({ type: 'case', id: uuid }).ok, true);
assert.equal(parseCallTarget({ type: 'anyone', id: uuid }).ok, false, 'unknown target types are refused');
assert.equal(parseCallTarget({ type: 'case', id: '+15125550147' }).ok, false, 'an id that is not a record id is refused');
assert.deepEqual([...CALL_TARGET_TYPES], ['booking', 'booking_easer', 'case', 'easer', 'partner']);

// No phone number in the owner screens dials from the owner's own handset.
for (const file of ['owner/index.html', 'owner/assets/cases.js', 'owner/assets/partners.js']) {
  assert.doesNotMatch(await read(file), /href=["']tel:/, `${file} must not render tel: links`);
}
assert.match(await read('owner/assets/cases.js'), /callViaBusinessLine\('case'/);
assert.match(await read('owner/assets/partners.js'), /callViaBusinessLine\('partner'/);
assert.doesNotMatch(endpoint, /req\.body\?\.(to|phone|customerPhone|number)/,
  'A phone number must never be accepted from the request — that is an open dialer');
assert.match(endpoint, /CALLING_NOT_CONFIGURED/, 'An unconfigured install must say so');

const webhook = await read('api/webhooks/telnyx-call-control.js');
assert.match(webhook, /verifyVoiceSignature/, 'The webhook must verify the Telnyx signature');
// The forwarded customer/Easer call joins its audio the same way, and a second
// leg that ends takes the first leg with it.
assert.match(webhook, /stage: 'booking_bridge'/);
assert.equal((webhook.match(/bridge_on_answer: true/g) || []).length, 1, 'the forwarded call sets bridge_on_answer');
assert.match(webhook, /eventType === 'call\.hangup'[\s\S]{0,300}peerToHangUp\(payload\.client_state\)/, 'a finished second leg hangs up the first');
// 2026-12-10: the owner heard "Connecting your call", then twenty seconds of
// silence while the customer's phone rang, took it for a dead call and pressed
// Call again. The first leg now hears ringing, started before the second leg is
// dialled and stopped when it answers; inbound callers get the same.
{
  const ownerAnswer = webhook.slice(webhook.indexOf('const result = await placeCall(') - 400, webhook.indexOf('const result = await placeCall('));
  assert.match(ownerAnswer, /playback_start`, ringbackStartRequest\(\)\)/, 'the owner hears ringing, started before the customer is dialled');
  const inbound = webhook.slice(webhook.indexOf('async function routeInboundBookingCall'));
  assert.ok(inbound.indexOf('playback_start') > -1 && inbound.indexOf('playback_start') < inbound.indexOf("'https://api.telnyx.com/v2/calls', {"),
    'an inbound caller hears ringing before the other phone is dialled');
  assert.match(webhook, /isSecondLeg\(answeredLeg\.stage\)[\s\S]{0,300}answeredLeg\.peer[\s\S]{0,200}playback_stop`, ringbackStopRequest\(\)\)/,
    'the ringing stops on the first leg when the called person answers');
  assert.equal((webhook.match(/playback_stop`, ringbackStopRequest\(\)\)/g) || []).length, 3,
    'ringing stops on answer, and before each spoken failure message');
  assert.doesNotMatch(webhook, /'Connecting your call\.'/, 'the spoken line before the silence is gone');
  assert.match(webhook, /eventType === 'call\.hangup'\) \{\s*await recordLegEnded\(payload\)/, 'every leg records how it ended');

  const {
    ringbackStartRequest, ringbackStopRequest, RINGBACK_AUDIO_PATH, RINGBACK_AUDIO_URL,
    callLegState, isSecondLeg, callLegOutcome, isLineBusyError, ownerCallFailureMessage,
  } = await import('../api/_owner-call.js');
  const start = ringbackStartRequest();
  assert.equal(start.loop, 'infinity', 'the ringing repeats until it is stopped');
  assert.equal(start.audio_type, 'wav');
  assert.equal(start.target_legs, 'self', 'only the person waiting hears it');
  assert.equal(start.audio_url, RINGBACK_AUDIO_URL);
  assert.match(RINGBACK_AUDIO_URL, /^https:\/\/www\.assembleatease\.com\/assets\/audio\/ringback-us\.wav$/);
  assert.deepEqual(ringbackStopRequest(), { stop: 'all' });

  // The file Telnyx fetches exists, is the telephone format, and is exactly what
  // the generator writes (scripts/make-ringback-tone.mjs).
  const wav = await readFile(new URL(`..${RINGBACK_AUDIO_PATH}`, import.meta.url));
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.readUInt16LE(20), 1, 'PCM');
  assert.equal(wav.readUInt16LE(22), 1, 'mono');
  assert.equal(wav.readUInt32LE(24), 8000, '8 kHz, the telephone rate');
  assert.equal(wav.readUInt16LE(34), 16, '16-bit');
  assert.equal(wav.readUInt32LE(40) / 16000, 6, 'one ring cycle: two seconds on, four off');
  const { ringbackSamples, wavBytes } = await import('./make-ringback-tone.mjs');
  assert.ok(wav.equals(wavBytes(ringbackSamples())), 'the committed file matches the generator');

  const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64');
  assert.equal(isSecondLeg(callLegState(second.client_state).stage), true, 'the customer leg is the second leg');
  assert.equal(callLegState(second.client_state).peer, 'ccid-123', 'it knows the owner leg to stop ringing');
  assert.equal(isSecondLeg(callLegState(leg.body.client_state).stage), false, 'the owner leg is not');
  assert.equal(isSecondLeg(callLegState(encode({ v: 1, stage: 'booking_bridge', peer: 'in-1' })).stage), true);
  assert.equal(callLegState('garbage'), null);
  assert.equal(callLegState(encode({ v: 1, stage: 'something_else' })), null);

  // The real leg from 2026-12-10, as Telnyx reported it.
  assert.deepEqual(callLegOutcome({
    hangup_cause: 'normal_clearing', hangup_source: 'callee', sip_hangup_cause: '200',
    start_time: '2026-12-10T16:05:31.909758Z', end_time: '2026-12-10T16:07:43.309732Z',
  }), { hangupCause: 'normal_clearing', hangupSource: 'callee', sipCode: '200', seconds: 131 });
  assert.equal(callLegOutcome({}).seconds, null, 'no times, no invented duration');

  const busy = 'OB profile channel limit exceeded D2. The number of concurrent calls for the OB profile is over the limit, limit can be adjusted by customer';
  assert.equal(isLineBusyError(busy), true);
  assert.doesNotMatch(ownerCallFailureMessage(busy), /OB profile|channel|limit/i, 'the owner never reads Telnyx channel wording');
  assert.match(ownerCallFailureMessage(busy), /on another call/);
  assert.match(ownerCallFailureMessage('Invalid destination'), /Invalid destination/, 'any other reason is passed through, not replaced');
  assert.match(endpoint, /ownerCallFailureMessage\(result\.error\)/, 'the endpoint uses the plain message');
  assert.match(endpoint, /LINE_BUSY/);
}
assert.match(webhook, /call\.answered/, 'Only an answered owner leg starts the second call');
assert.match(webhook, /parseClientState/, 'The number dialled must come from our own state');
assert.doesNotMatch(webhook, /payload\.to\b/, 'Never dial a number taken from the event body');
// A retry would ring the customer twice, so failures still return 200.
assert.match(webhook, /return res\.status\(200\)[\s\S]*bridged/, 'Failures must not trigger a Telnyx retry');

const envExample = await read('.env.example');
assert.match(envExample, /^TELNYX_CALL_CONTROL_APP_ID=/m);
assert.match(envExample, /^OWNER_PERSONAL_PHONE=/m);

const dashboard = await read('owner/index.html');
assert.match(dashboard, /callCustomerViaBusinessLine/, 'The dashboard must expose the action');
assert.match(dashboard, /Call via business line/);
assert.match(dashboard, /toast\(e && e\.message/, 'Failures must show the server reason, not a generic message');

// apiPost() prefixes /api/booking; an owner route through it 404s. ownerPost()
// prefixes /api/owner, which is where this endpoint lives.
assert.match(dashboard, /ownerPost\("\/call-customer"/,
  'The dashboard must call the owner route through ownerPost, not apiPost');
assert.doesNotMatch(dashboard, /apiPost\("\/owner\/call-customer"/,
  'apiPost would resolve to /api/booking/owner/call-customer and 404');

console.log('PASS owner click-to-call: owner rung first, customer number never from the browser, '
  + 'business number always presented, webhook authenticated');
