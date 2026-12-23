#!/usr/bin/env node
// Location on the way, the browser side (assets/js/en-route-share.js).
//
// Owner approved 2026-12-22: an Easer may share their location from On the way
// until Arrived, and only if they choose to. The server owns every rule
// (api/_en-route-location.js). This test holds the browser to it:
//
//   - with the feature off or migration 148 missing, the module does nothing;
//   - the post rule is the server's, with no number of its own;
//   - a hidden page stops watching, and the time limit is never passed;
//   - a 410 or 401 ends sharing with no further request;
//   - in the Android app the plugin posts to the pinned https URL and the page
//     never watches;
//   - nothing about a position or the trip token is ever written to storage;
//   - the row reads "sharing" only after the server stored a point (Article 16);
//   - On the way and Arrived are saved first, and sharing never holds them up.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';
import { EN_ROUTE_CLIENT_RULES, EN_ROUTE_SHARE_MAX_MS } from '../api/_en-route-location.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const source = read('assets/js/en-route-share.js');
const RULES = { ...EN_ROUTE_CLIENT_RULES };
const NATIVE_POST_URL = 'https://www.assembleatease.com/api/booking/en-route-location';
const TOKEN = 'trip-token-secret-123';
const START = Date.parse('2026-12-22T15:00:00Z');
const LAT = 30.26715;
const LNG = -97.74306;
const METRES_PER_DEGREE_LAT = 111195;

const flush = async () => {
  for (let i = 0; i < 12; i += 1) await new Promise(resolve => setImmediate(resolve));
};

function fakeElement(tag) {
  const node = {
    tag, children: [], style: {}, attrs: {}, listeners: {}, isConnected: true, textContent: '', className: '', id: '', disabled: false, type: '',
    setAttribute(key, value) { this.attrs[key] = value; },
    appendChild(child) { this.children.push(child); return child; },
    append(...kids) { this.children.push(...kids); },
    replaceChildren() { this.children = []; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    click() { for (const fn of this.listeners.click || []) fn(); },
  };
  return node;
}
const textsOf = node => [node.textContent, ...node.children.flatMap(textsOf)].filter(Boolean);
const buttonsOf = node => [...(node.tag === 'button' ? [node] : []), ...node.children.flatMap(buttonsOf)];

function makeEnv({
  consent = { ok: true, available: true, choice: 'on', maxMinutes: RULES.maxMinutes, rules: RULES, activeShare: null },
  consentStatus = 200,
  startReplies = null,
  pointReply = () => ({ status: 200, body: { ok: true, sharing: true, stored: true } }),
  stopReply = () => ({ status: 200, body: { ok: true, sharing: false, reason: 'stopped' } }),
  capacitor = null,
  permission = 'granted',
  marker = null,
} = {}) {
  const clock = { now: START };
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(clock.now); else super(...args); }
    static now() { return clock.now; }
  }
  let seq = 0;
  const timers = [];
  const setTimeoutFn = (fn, ms) => { seq += 1; timers.push({ id: seq, at: clock.now + Math.max(0, Number(ms) || 0), fn, every: null }); return seq; };
  const setIntervalFn = (fn, ms) => { seq += 1; timers.push({ id: seq, at: clock.now + Number(ms), fn, every: Number(ms) }); return seq; };
  const clearFn = id => { const at = timers.findIndex(timer => timer.id === id); if (at >= 0) timers.splice(at, 1); };
  async function advance(ms) {
    await flush();
    const target = clock.now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > target) break;
      clock.now = next.at;
      if (next.every) next.at += next.every; else timers.shift();
      next.fn();
      await flush();
    }
    clock.now = target;
    await flush();
  }
  // A frozen background tab: the clock moves, no timer runs.
  async function jump(ms) {
    clock.now += ms;
    await flush();
  }

  const fetches = [];
  const starts = startReplies ? [...startReplies] : null;
  const startReply = () => {
    if (starts && starts.length) return starts.shift();
    return { status: 200, body: { ok: true, sharing: true, token: TOKEN, endsAt: new Date(clock.now + EN_ROUTE_SHARE_MAX_MS).toISOString(), rules: RULES, destination: null } };
  };
  async function fetchFn(url, init = {}) {
    const body = init.body ? JSON.parse(init.body) : null;
    const call = { url, method: init.method || 'GET', headers: init.headers || {}, keepalive: init.keepalive === true, body };
    fetches.push(call);
    let reply;
    const base = String(url).split('?')[0];
    if (base === '/api/assembler/en-route-sharing' && call.method === 'GET') reply = { status: consentStatus, body: consent };
    else if (base === '/api/assembler/en-route-sharing') reply = { status: 200, body: { ...consent, choice: body.enabled ? 'on' : 'off' } };
    else if (body && body.action === 'start') reply = startReply();
    else if (body && body.action === 'point') reply = pointReply(call);
    else if (body && body.action === 'stop') reply = stopReply(call);
    else reply = { status: 404, body: null };
    if (reply.throws) throw new TypeError('Failed to fetch');
    return { status: reply.status, ok: reply.status >= 200 && reply.status < 300, json: async () => reply.body };
  }

  const watches = [];
  const cleared = [];
  const currentCalls = [];
  const geolocation = {
    watchPosition(success, error, options) { watches.push({ success, error, options }); return watches.length; },
    clearWatch(id) { cleared.push(id); },
    getCurrentPosition(success, error, options) { currentCalls.push({ success, error, options }); },
  };
  const storageWrites = [];
  const store = new Map(marker ? [['aae_en_route_device', JSON.stringify(marker)]] : []);
  const localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { storageWrites.push({ area: 'local', key, value: String(value) }); store.set(key, String(value)); },
    removeItem: key => { store.delete(key); },
  };
  const sessionStorage = {
    getItem: () => null,
    setItem: (key, value) => { storageWrites.push({ area: 'session', key, value: String(value) }); },
    removeItem: () => {},
  };
  const docListeners = {};
  const winListeners = {};
  const document = {
    visibilityState: 'visible',
    addEventListener: (type, fn) => { (docListeners[type] ||= []).push(fn); },
    createElement: fakeElement,
  };
  const info = [];
  const sandbox = {
    document,
    navigator: { geolocation, permissions: { query: async () => ({ state: permission }) } },
    fetch: fetchFn,
    setTimeout: setTimeoutFn, clearTimeout: clearFn, setInterval: setIntervalFn, clearInterval: clearFn,
    Date: FakeDate,
    console: { info: (...args) => info.push(args.join(' ')), log() {}, warn() {}, error() {} },
    localStorage, sessionStorage,
    Capacitor: capacitor,
    addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn); },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'en-route-share.js' });
  const api = sandbox.AAEEnRouteShare;
  const events = [];
  const sheets = [];
  return {
    api, clock, advance, jump, fetches, watches, cleared, currentCalls, storageWrites, store, document, info, events, sheets,
    init: (options = {}) => api.init({ getToken: async () => 'easer-jwt', onChange: (state, event) => { if (event) events.push(event); }, ...options }),
    setVisibility: async value => {
      document.visibilityState = value;
      for (const fn of docListeners.visibilitychange || []) fn();
      await flush();
    },
    fix: async (index, { lat = LAT, lng = LNG, accuracy = 15, ageMs = 0 } = {}) => {
      watches[index].success({ coords: { latitude: lat, longitude: lng, accuracy }, timestamp: clock.now - ageMs });
      await flush();
    },
    points: () => fetches.filter(call => call.body && call.body.action === 'point'),
    startsMade: () => fetches.filter(call => call.body && call.body.action === 'start'),
    stops: () => fetches.filter(call => call.body && call.body.action === 'stop'),
    nonConsent: () => fetches.filter(call => call.url.split('?')[0] !== '/api/assembler/en-route-sharing'),
    consentGets: () => fetches.filter(call => call.url.split('?')[0] === '/api/assembler/en-route-sharing' && call.method === 'GET'),
  };
}

const EN_ROUTE = { id: 'b1', status: 'en_route', _crew_role: 'lead' };

// ── 1. Inert unless the server says available ───────────────────────────────
for (const [label, options] of [
  ['available false', { consent: { ok: true, available: false, choice: 'on', maxMinutes: RULES.maxMinutes, rules: RULES, activeShare: null } }],
  ['the setting could not be loaded', { consentStatus: 503, consent: { error: 'Your location sharing setting could not be loaded. Try again.' } }],
  ['rules missing', { consent: { ok: true, available: true, choice: 'on', maxMinutes: RULES.maxMinutes, rules: null, activeShare: null } }],
]) {
  const env = makeEnv(options);
  await env.init();
  env.api.afterEnRoute('b1', EN_ROUTE);
  await env.api.start('b1');
  env.api.sync([EN_ROUTE]);
  await env.advance(RULES.heartbeatSeconds * 3000);
  const row = fakeElement('div');
  env.api.renderRow(row, EN_ROUTE);
  assert.equal(env.nonConsent().length, 0, `${label}: no request besides the one GET`);
  assert.equal(env.watches.length, 0, `${label}: never watches`);
  assert.equal(row.children.length, 0, `${label}: shows nothing`);
  assert.equal(env.api.state().available, false);
}
console.log('PASS inert with the feature off, migration 148 missing, or no rules from the server');

// ── 2. The post rule, from the server's numbers ─────────────────────────────
{
  const { _shouldPost } = makeEnv().api;
  const at = (seconds, metres = 0, accuracy = 15) => [
    { lat: LAT, lng: LNG, at: START },
    { lat: LAT + metres / METRES_PER_DEGREE_LAT, lng: LNG, accuracy },
    START + seconds * 1000,
    RULES,
  ];
  assert.equal(_shouldPost(null, { lat: LAT, lng: LNG, accuracy: 15 }, START, RULES), true, 'the first fix posts');
  assert.equal(_shouldPost(...at(RULES.minIntervalSeconds - 1, RULES.minMoveMetres * 5)), false, 'under the minimum interval nothing posts, however far');
  assert.equal(_shouldPost(...at(RULES.minIntervalSeconds, RULES.minMoveMetres - 20)), false, 'at the interval, under the minimum move does not post');
  assert.equal(_shouldPost(...at(RULES.minIntervalSeconds, RULES.minMoveMetres + 10)), true, 'at the interval, past the minimum move posts');
  assert.equal(_shouldPost(...at(RULES.heartbeatSeconds, 0)), true, 'the heartbeat posts without moving');
  assert.equal(_shouldPost(...at(RULES.heartbeatSeconds, 0, RULES.maxAccuracyMetres + 1)), false, 'a fix the server would reject as imprecise is not sent');
  assert.equal(_shouldPost(null, { lat: LAT, lng: LNG, accuracy: 15 }, START, null), false, 'no rules, no post');
  assert.deepEqual([RULES.minIntervalSeconds, RULES.minMoveMetres, RULES.heartbeatSeconds], [30, 120, 120], 'the table above is the approved 30 s / 120 m / 120 s');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
  assert.doesNotMatch(code, /\b(?:30000|120000|120)\b/, 'the module holds no rule number of its own');
  for (const key of ['minIntervalSeconds', 'minMoveMetres', 'heartbeatSeconds', 'maxAccuracyMetres']) {
    assert.match(code, new RegExp(`rules\\.${key}`), `${key} is read from the server's rules`);
  }
  console.log('PASS the post rule: first fix, 30 s with 120 m, 120 s heartbeat, all from the server');
}

// ── 3. Web: start, post, pause while hidden, the time limit ─────────────────
{
  const env = makeEnv();
  await env.init();
  assert.deepEqual(env.consentGets().map(call => call.url), ['/api/assembler/en-route-sharing?client=web'], 'the choice is read for this client');
  const row = fakeElement('div');
  env.api.renderRow(row, EN_ROUTE);
  assert.deepEqual(textsOf(row), ['Share location'], 'before On the way is shared: one button');
  env.api.afterEnRoute('b1', EN_ROUTE);
  await env.advance(0);
  const [start] = env.startsMade();
  assert.ok(start, 'choice on: On the way starts sharing');
  assert.equal(start.headers.Authorization, 'Bearer easer-jwt', 'start is the signed-in Easer');
  assert.deepEqual(start.body, { action: 'start', bookingId: 'b1', client: 'web' });
  assert.equal(env.watches.length, 1, 'one watch');
  assert.deepEqual({ ...env.watches[0].options }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 60000 });
  assert.deepEqual(textsOf(row), ['Starting location sharing', 'Stop sharing'], 'not "sharing" before the server took a point');
  assert.equal(env.api.state().sharing, false);

  await env.fix(0, { ageMs: 3000 });
  const [point] = env.points();
  assert.ok(point, 'the first fix posts');
  assert.equal(point.headers['X-AAE-Trip-Token'], TOKEN, 'points carry the trip token');
  assert.equal(point.headers.Authorization, undefined, 'and no sign-in');
  assert.equal(point.keepalive, true);
  assert.deepEqual(point.body, { action: 'point', lat: LAT, lng: LNG, accuracy: 15, fixAgeSeconds: 3, client: 'web' });
  assert.equal(env.api.state().sharing, true, 'sharing once the server stored it');
  assert.deepEqual(textsOf(row), ['Sharing your location while this page is open', 'Stop sharing']);

  await env.advance(5000);
  await env.fix(0, { lat: LAT + 0.01 });
  assert.equal(env.points().length, 1, 'a second fix inside the interval is not sent');

  await env.setVisibility('hidden');
  assert.deepEqual(env.cleared, [1], 'a hidden page stops watching');
  const before = env.fetches.length;
  await env.advance(RULES.heartbeatSeconds * 1000 * 3);
  assert.equal(env.currentCalls.length, 0, 'no heartbeat while hidden');
  assert.equal(env.fetches.length, before, 'no request while hidden');

  await env.setVisibility('visible');
  assert.equal(env.watches.length, 2, 'visible again before the limit: watches again');
  await env.fix(1);
  assert.equal(env.points().length, 2, 'and the next fix posts, moved or not');

  await env.advance(RULES.heartbeatSeconds * 1000);
  assert.equal(env.currentCalls.length, 1, 'a standing phone still sends a heartbeat');
  env.currentCalls[0].success({ coords: { latitude: LAT, longitude: LNG, accuracy: 20 }, timestamp: env.clock.now });
  await env.advance(0);
  assert.equal(env.points().length, 3, 'the heartbeat fix posts');

  await env.setVisibility('hidden');
  await env.advance(EN_ROUTE_SHARE_MAX_MS);
  await env.setVisibility('visible');
  assert.equal(env.watches.length, 2, 'past the time limit it never watches again');
  assert.equal(env.api.state().bookingId, null, 'and the share is over');
  assert.ok(env.events.some(event => event.text === 'Location sharing stopped after 2 hours.'), 'the Easer is told it stopped');
  assert.deepEqual(textsOf(row), ['Location sharing stopped after 2 hours.'], 'no Share button after the limit');
  assert.equal(env.store.has('aae_en_route_device'), false, 'the device marker is removed');

  const written = env.storageWrites.map(write => `${write.area}:${write.key}=${write.value}`).join('\n');
  assert.equal(env.storageWrites.filter(write => write.area === 'session').length, 0, 'sessionStorage is never written');
  assert.ok(env.storageWrites.every(write => write.key === 'aae_en_route_device'), 'localStorage holds only the device marker');
  assert.doesNotMatch(written, new RegExp(TOKEN), 'the trip token is never stored');
  assert.doesNotMatch(written, /30\.26|-97\.74|lat|lng|accuracy/, 'no position is ever stored');
  assert.match(written, /"bookingId":"b1"/);
  console.log('PASS web: starts on On the way, posts on the rule, pauses while hidden, ends at the time limit, stores no position or token');
}

// ── 4. The server ends it: 410 and 401 stop all requests ────────────────────
for (const status of [410, 401]) {
  const env = makeEnv({ pointReply: () => ({ status, body: { ok: false, sharing: false, reason: 'ended' } }) });
  await env.init();
  await env.api.start('b1');
  await env.fix(0);
  assert.equal(env.points().length, 1);
  assert.deepEqual(env.cleared, [1], `${status}: the watch is cleared`);
  const count = env.fetches.length;
  await env.advance(RULES.heartbeatSeconds * 1000 * 2);
  assert.equal(env.fetches.length, count, `${status}: no further request`);
  assert.equal(env.currentCalls.length, 0, `${status}: no heartbeat`);
  assert.ok(env.events.some(event => event.text === 'Location sharing stopped.'));
}
{
  const env = makeEnv({ pointReply: () => ({ status: 410, body: { ok: false, sharing: false, reason: 'time_limit' } }) });
  await env.init();
  await env.api.start('b1');
  await env.fix(0);
  assert.ok(env.events.some(event => event.text === 'Location sharing stopped after 2 hours.'), 'the server\'s time limit reads as the time limit');
}
{
  // A server failure waits out the interval instead of hammering.
  const env = makeEnv({ pointReply: () => ({ status: 503, body: { ok: false, sharing: true, reason: 'try_again' } }) });
  await env.init();
  await env.api.start('b1');
  await env.fix(0);
  await env.advance(1000);
  await env.fix(0, { lat: LAT + 0.01 });
  assert.equal(env.points().length, 1, 'after a 503 the next point waits for the interval');
  assert.equal(env.api.state().sharing, false, 'and nothing claims it is sharing');
}
{
  // The server answered but kept nothing (a newer point, an old fix): not "sharing".
  const env = makeEnv({ pointReply: () => ({ status: 200, body: { ok: true, sharing: true, stored: false, reason: 'older_than_saved' } }) });
  await env.init();
  const row = fakeElement('div');
  env.api.renderRow(row, EN_ROUTE);
  await env.api.start('b1');
  await env.fix(0);
  assert.equal(env.points().length, 1);
  assert.equal(env.api.state().sharing, false, 'a point the server did not store never reads as sharing');
  assert.deepEqual(textsOf(row), ['Starting location sharing', 'Stop sharing']);
}
{
  // A phone that froze the tab past the limit: back on screen, it never watches again.
  const env = makeEnv();
  await env.init();
  await env.api.start('b1');
  await env.fix(0);
  await env.setVisibility('hidden');
  await env.jump(EN_ROUTE_SHARE_MAX_MS + 60000);
  await env.setVisibility('visible');
  assert.equal(env.watches.length, 1, 'past the limit a frozen tab does not watch again');
  assert.equal(env.api.state().bookingId, null);
  assert.ok(env.events.some(event => event.text === 'Location sharing stopped after 2 hours.'));
}
console.log('PASS a 410 or 401 ends sharing with no further request; a 503 backs off; an unstored point is not "sharing"; a frozen tab never passes the limit');

// ── 5. Start failures, a choice not made, a page that cannot ask ────────────
{
  const env = makeEnv({ startReplies: [{ status: 503, body: { ok: false } }, { status: 503, body: { ok: false } }] });
  await env.init();
  env.api.afterEnRoute('b1', EN_ROUTE);
  await env.advance(5000);
  assert.equal(env.startsMade().length, 2, 'one silent retry');
  assert.deepEqual(env.events.map(event => event.text), ['Location sharing did not start. Try again.']);
  assert.equal(env.watches.length, 0);
}
{
  const env = makeEnv({ startReplies: [{ status: 200, body: { ok: true, sharing: false, reason: 'not_on_the_way' } }] });
  await env.init();
  await env.api.start('b1');
  assert.equal(env.events.filter(event => event.type === 'notice').length, 0, 'sharing:false shows nothing');
  assert.ok(env.info.some(line => /not_on_the_way/.test(line)), 'the reason goes to the console');
  assert.equal(env.watches.length, 0);
}
{
  const env = makeEnv({ consent: { ok: true, available: true, choice: 'undecided', maxMinutes: RULES.maxMinutes, rules: RULES, activeShare: null } });
  await env.init({ openSheet: bookingId => env.sheets.push(bookingId) });
  env.api.afterEnRoute('b1', EN_ROUTE);
  await env.advance(0);
  assert.deepEqual(env.sheets, ['b1'], 'undecided: the sheet opens');
  assert.equal(env.startsMade().length, 0, 'and nothing starts before the Easer chooses');
  const result = await env.api.choose('b1', false);
  await env.advance(0);
  assert.equal(result.ok, true);
  const consentPost = env.fetches.find(call => call.url === '/api/assembler/en-route-sharing' && call.method === 'POST');
  assert.deepEqual(consentPost.body, { enabled: false, client: 'web' }, '"Don\'t share" saves off');
  assert.equal(env.startsMade().length, 0, 'and starts nothing');
  const text = env.api.sheetText();
  assert.equal(text.lines[3], 'Sharing pauses while this page is closed or your screen is off.', 'the website says it pauses');
  assert.match(text.lines[1], /or 2 hours after you tap On My Way\.$/, 'the hours come from the server');
}
{
  const env = makeEnv({ consent: { ok: true, available: true, choice: 'off', maxMinutes: RULES.maxMinutes, rules: RULES, activeShare: null } });
  await env.init();
  env.api.afterEnRoute('b1', EN_ROUTE);
  await env.advance(0);
  assert.equal(env.nonConsent().length, 0, 'off: On the way shares nothing');
}
{
  const env = makeEnv();
  await env.init({ canWatch: false });
  env.api.afterEnRoute('b1', EN_ROUTE);
  await env.advance(0);
  const row = fakeElement('div');
  env.api.renderRow(row, EN_ROUTE);
  assert.equal(env.nonConsent().length, 0, 'a page without location permission never starts on the website');
  assert.equal(row.children.length, 0, 'and shows nothing');
}
{
  const env = makeEnv();
  await env.init();
  env.api.afterEnRoute('b1', { ...EN_ROUTE, _crew_role: 'helper' });
  await env.advance(0);
  assert.equal(env.nonConsent().length, 0, 'a crew helper never shares');
}
console.log('PASS one silent retry then the approved message; sharing:false silent; undecided asks; off, helpers and blocked pages share nothing');

// ── 6. Blocked, stopped, arrived, job changed ───────────────────────────────
{
  const env = makeEnv();
  await env.init();
  await env.api.start('b1');
  env.watches[0].error({ code: 1 });
  await env.advance(0);
  assert.deepEqual(env.cleared, [1]);
  assert.equal(env.stops()[0].headers['X-AAE-Trip-Token'], TOKEN, 'blocked: the server share is ended too');
  assert.ok(env.events.some(event => event.text === 'Location is blocked for this site. Allow it in your browser settings, then tap Share location.'));
}
{
  const env = makeEnv();
  await env.init();
  await env.api.start('b1');
  await env.api.stop('user', { server: true, bookingId: 'b1' });
  assert.equal(env.stops().length, 1, 'Stop sharing tells the server');
  assert.equal(env.stops()[0].headers['X-AAE-Trip-Token'], TOKEN);
  assert.deepEqual(env.cleared, [1]);
}
{
  const env = makeEnv();
  await env.init();
  await env.api.start('b1');
  const count = env.fetches.length;
  await env.api.stop('arrived', { server: false, bookingId: 'b1' });
  assert.equal(env.fetches.length, count, 'Arrived ends it locally; the check-in already ended it on the server');
  assert.deepEqual(env.cleared, [1]);
  assert.equal(env.events.filter(event => event.type === 'notice').length, 0, 'no new message after Arrived');
}
{
  const env = makeEnv();
  await env.init();
  await env.api.start('b1');
  env.api.sync([{ id: 'b1', status: 'confirmed' }]);
  await env.advance(0);
  assert.equal(env.api.state().bookingId, 'b1', 'a stale "confirmed" from an earlier poll does not end it');
  env.api.sync([{ id: 'b1', status: 'arrived' }]);
  await env.advance(0);
  assert.equal(env.api.state().bookingId, null, 'arrived on a fresh load ends it');
  assert.deepEqual(env.cleared, [1]);
}
{
  const env = makeEnv();
  await env.init();
  await env.api.start('b1');
  env.api.sync([]);
  await env.advance(0);
  assert.equal(env.api.state().bookingId, null, 'a job no longer on the list (reassigned) ends it');
}
console.log('PASS blocked, Stop sharing, Arrived and a changed job each end sharing the right way');

// ── 6b. Stop sharing reads stopped only once the server confirms ────────────
{
  let failing = true;
  const env = makeEnv({ stopReply: () => (failing ? { status: 503, body: { ok: false, sharing: true, reason: 'try_again' } } : { status: 200, body: { ok: true, sharing: false, reason: 'stopped' } }) });
  await env.init();
  const row = fakeElement('div');
  env.api.renderRow(row, EN_ROUTE);
  await env.api.start('b1');
  await env.fix(0);
  const pointsBefore = env.points().length;
  const stopped = env.api.stop('user', { server: true, bookingId: 'b1' });
  await flush();
  assert.deepEqual(env.cleared, [1], 'the phone stops watching at once');
  assert.deepEqual(textsOf(row), ['Stopping location sharing'], 'not "stopped" before the server says so (Article 16)');
  assert.equal(JSON.parse(env.store.get('aae_en_route_device')).stopping, true, 'a reload would try the stop again');
  await env.advance(2000 + 5000 + 12000);
  assert.equal(await stopped, false);
  assert.equal(env.stops().length, 4, 'tried four times');
  assert.ok(env.stops().every(call => call.headers['X-AAE-Trip-Token'] === TOKEN));
  assert.deepEqual(textsOf(row), ['Location sharing did not stop. Try again.', 'Stop sharing'], 'a stop the server never took says so, with the way to try again');
  assert.ok(env.events.some(event => event.text === 'Location sharing did not stop. Try again.' && event.tone === 'error'));
  assert.ok(!env.events.some(event => event.text === 'Location sharing stopped.'), 'it never said stopped');
  assert.equal(env.points().length, pointsBefore, 'and no point was sent meanwhile');
  failing = false;
  buttonsOf(row)[0].click();
  await env.advance(0);
  assert.equal(env.stops().length, 5);
  assert.deepEqual(textsOf(row), ['Location sharing stopped.', 'Share location'], 'stopped once the server confirmed');
  assert.equal(env.store.has('aae_en_route_device'), false, 'and the marker is gone');
}
{
  // A reload after a stop the server never confirmed: tried again with the
  // sign-in (the token was never stored), and never resumed.
  const env = makeEnv({
    marker: { bookingId: 'b1', startedAt: new Date(START).toISOString(), stopping: true },
    consent: { ok: true, available: true, choice: 'on', maxMinutes: RULES.maxMinutes, rules: RULES, activeShare: { bookingId: 'b1', endsAt: new Date(START + 3600000).toISOString(), client: 'web' } },
  });
  await env.init();
  const row = fakeElement('div');
  env.api.renderRow(row, EN_ROUTE);
  env.api.sync([EN_ROUTE]);
  await env.advance(0);
  assert.equal(env.startsMade().length, 0, 'a share the Easer stopped is never resumed');
  const [again] = env.stops();
  assert.ok(again, 'the stop is tried again');
  assert.deepEqual([again.headers.Authorization, again.headers['X-AAE-Trip-Token'], again.body], ['Bearer easer-jwt', undefined, { action: 'stop', bookingId: 'b1' }]);
  assert.deepEqual(textsOf(row), ['Location sharing stopped.', 'Share location']);
}
{
  const env = makeEnv({ marker: { bookingId: 'b1', startedAt: new Date(START).toISOString(), stopping: true } });
  await env.init();
  env.api.sync([EN_ROUTE]);
  await env.advance(0);
  assert.deepEqual([env.stops().length, env.startsMade().length], [0, 0], 'the server has no share: nothing to stop or resume');
  assert.equal(env.store.has('aae_en_route_device'), false, 'and the marker is cleared');
}
{
  // On My Way again while a stop is still being tried: the stop is dropped, so
  // it can never end the new share.
  const env = makeEnv({ stopReply: () => ({ status: 503, body: { ok: false } }) });
  await env.init();
  await env.api.start('b1');
  env.api.stop('user', { server: true, bookingId: 'b1' });
  await flush();
  assert.equal(env.stops().length, 1);
  await env.api.start('b1');
  await env.advance(2000 + 5000 + 12000);
  assert.equal(env.stops().length, 1, 'no stop after the new start');
  assert.equal(env.api.state().bookingId, 'b1');
}
console.log('PASS Stop sharing stops the phone at once, says stopped only on the server\'s answer, tries again, and a reload finishes it');

// ── 7. Resume after a reload: only this device, only with permission ────────
for (const [label, marker, permission, expected] of [
  ['this device, allowed', { bookingId: 'b1', startedAt: new Date(START).toISOString() }, 'granted', 1],
  ['no device marker', null, 'granted', 0],
  ['permission not granted', { bookingId: 'b1', startedAt: new Date(START).toISOString() }, 'prompt', 0],
]) {
  const env = makeEnv({
    marker, permission,
    consent: { ok: true, available: true, choice: 'on', maxMinutes: RULES.maxMinutes, rules: RULES, activeShare: { bookingId: 'b1', endsAt: new Date(START + 3600000).toISOString(), client: 'web' } },
  });
  env.api.sync([EN_ROUTE]);
  await env.init();
  await env.advance(0);
  env.api.sync([EN_ROUTE]);
  await env.advance(0);
  assert.equal(env.startsMade().length, expected, `resume, ${label}`);
}
console.log('PASS a reload resumes only on the device that started, with location already allowed, once');

// ── 8. Android app: the plugin posts, the page never watches ────────────────
{
  const calls = { start: [], stop: 0, status: 0 };
  // The service's report: first a 200 that stored nothing (an imprecise fix),
  // then a stored point. Only the second may read "Sharing".
  const reports = [
    { active: true, bookingId: 'b1', expiresAt: START + EN_ROUTE_SHARE_MAX_MS, lastPostAt: START, lastStoredAt: null, lastHttpStatus: 200 },
    { active: true, bookingId: 'b1', expiresAt: START + EN_ROUTE_SHARE_MAX_MS, lastPostAt: START, lastStoredAt: START, lastHttpStatus: 200 },
  ];
  const capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    isPluginAvailable: name => name === 'EnRouteShare',
    Plugins: {
      EnRouteShare: {
        start: async options => { calls.start.push(options); return { started: true }; },
        stop: async () => { calls.stop += 1; },
        status: async () => { calls.status += 1; return reports[Math.min(calls.status, reports.length) - 1]; },
        openSettings: async () => {},
      },
    },
  };
  const env = makeEnv({ capacitor });
  await env.init();
  const row = fakeElement('div');
  env.api.renderRow(row, EN_ROUTE);
  env.api.afterEnRoute('b1', EN_ROUTE);
  await env.advance(0);
  assert.equal(env.startsMade()[0].body.client, 'android');
  assert.deepEqual(env.consentGets().map(call => call.url), ['/api/assembler/en-route-sharing?client=android'], 'the app reads its own choice (the Play disclosure is its own)');
  assert.equal(calls.start.length, 1, 'the plugin is started');
  const options = calls.start[0];
  assert.equal(options.postUrl, NATIVE_POST_URL, 'the exact https URL');
  assert.equal(options.token, TOKEN);
  assert.equal(options.bookingId, 'b1');
  assert.equal(options.expiresAt, START + EN_ROUTE_SHARE_MAX_MS);
  assert.equal(options.minIntervalMs, RULES.minIntervalSeconds * 1000);
  assert.equal(options.heartbeatMs, RULES.heartbeatSeconds * 1000);
  assert.equal(options.minMoveM, RULES.minMoveMetres);
  assert.equal(options.maxAccuracyM, RULES.maxAccuracyMetres);
  assert.deepEqual(
    [options.channelName, options.channelDescription, options.title, options.text, options.stopLabel],
    ['Location sharing', 'Shown when you share your location on the way to a job.', 'Sharing your location', 'Stops when you tap Arrived.', 'Stop sharing'],
  );
  assert.equal(env.watches.length, 0, 'the page never watches in the app');
  assert.equal(env.points().length, 0, 'and never posts a point itself');
  assert.deepEqual(textsOf(row), ['Starting location sharing', 'Stop sharing'], 'not "sharing" until the service reports a post');
  await env.advance(RULES.minIntervalSeconds * 1000);
  assert.equal(calls.status, 1, 'the page asks the service, at the server\'s interval');
  assert.deepEqual(textsOf(row), ['Starting location sharing', 'Stop sharing'], 'a 200 that stored nothing is not "sharing" (Article 16)');
  await env.advance(RULES.minIntervalSeconds * 1000);
  assert.deepEqual(textsOf(row), ['Sharing your location', 'Stop sharing'], '"sharing" once the service reports a stored point');
  assert.match(env.api.sheetText().lines[3], /^AssembleAtEase collects your location from when you tap On My Way to when you tap Arrived, even when the app is closed or not in use\.$/, 'the Play prominent disclosure');
  await env.api.stop('arrived', { server: false, bookingId: 'b1' });
  assert.equal(calls.stop, 1, 'Arrived stops the service');
}
console.log('PASS Android app: the plugin gets the pinned https URL and the server rules; the page never watches');

// The plugin's refusals each reach the Easer as their own line, and a service
// running for another job is never shown as this job's sharing.
const androidApp = plugin => ({
  isNativePlatform: () => true,
  getPlatform: () => 'android',
  isPluginAvailable: name => name === 'EnRouteShare',
  Plugins: { EnRouteShare: { stop: async () => {}, openSettings: async () => {}, ...plugin } },
});
for (const [code, expected] of [
  ['PERMISSION_DENIED', ['Location is off for the app. Turn it on in Settings.', 'Open Settings']],
  ['PRECISE_DENIED', ['Precise location is off for the app. Turn it on in Settings.', 'Open Settings']],
  ['NOTIFICATIONS_OFF', ['Notifications are off for the app. Turn them on in Settings.', 'Open Settings']],
  ['LOCATION_OFF', ['Location is turned off on this phone. Turn it on, then tap Share location.', 'Share location']],
  ['START_FAILED', ['Location sharing did not start. Try again.', 'Share location']],
]) {
  const env = makeEnv({ capacitor: androidApp({ start: async () => { throw Object.assign(new Error('refused'), { code }); }, status: async () => ({ active: false }) }) });
  await env.init();
  const row = fakeElement('div');
  env.api.renderRow(row, EN_ROUTE);
  env.api.afterEnRoute('b1', EN_ROUTE);
  await env.advance(0);
  assert.deepEqual(textsOf(row), expected, `${code}: the Easer reads what happened and what to do`);
  assert.equal(env.stops().length, 1, `${code}: the share the server opened is closed`);
  assert.equal(env.stops()[0].headers['X-AAE-Trip-Token'], TOKEN);
  assert.equal(env.watches.length, 0, `${code}: the page does not fall back to watching`);
}
{
  const env = makeEnv({ capacitor: androidApp({
    start: async () => ({ started: true }),
    status: async () => ({ active: true, bookingId: 'another-job', expiresAt: START + EN_ROUTE_SHARE_MAX_MS, lastPostAt: START, lastStoredAt: START, lastHttpStatus: 200 }),
  }) });
  await env.init();
  const row = fakeElement('div');
  env.api.renderRow(row, EN_ROUTE);
  env.api.afterEnRoute('b1', EN_ROUTE);
  await env.advance(RULES.minIntervalSeconds * 1000);
  assert.deepEqual(textsOf(row), ['Location sharing stopped.', 'Share location'], 'a service sharing another job is not this job\'s sharing');
  assert.equal(env.api.state().sharing, false);
}
// Ended on the phone (the notification's Stop sharing, Location turned off):
// the page tells the server too, and says stopped only on its answer.
for (const [endReason, line] of [
  [null, 'Location sharing stopped.'],
  ['location_off', 'Location is turned off on this phone. Turn it on, then tap Share location.'],
]) {
  let reports = 0;
  const env = makeEnv({ capacitor: androidApp({
    start: async () => ({ started: true }),
    status: async () => {
      reports += 1;
      return reports === 1
        ? { active: true, bookingId: 'b1', expiresAt: START + EN_ROUTE_SHARE_MAX_MS, lastPostAt: START, lastStoredAt: START, lastHttpStatus: 200 }
        : { active: false, bookingId: null, endReason };
    },
  }) });
  await env.init();
  const row = fakeElement('div');
  env.api.renderRow(row, EN_ROUTE);
  env.api.afterEnRoute('b1', EN_ROUTE);
  await env.advance(RULES.minIntervalSeconds * 1000 * 2);
  assert.equal(env.stops().length, 1, `${endReason}: the server is told the share ended on the phone`);
  assert.equal(env.stops()[0].headers['X-AAE-Trip-Token'], TOKEN);
  assert.equal(textsOf(row)[0], line, `${endReason}: ${line}`);
}
console.log('PASS Android app: a refusal says which one; a service for another job is never shown as this one');

// ── 9. Copy: the fact and the action, never tracking ────────────────────────
{
  const copyBlock = source.slice(source.indexOf('var COPY = {'), source.indexOf('\n  };', source.indexOf('var COPY = {')));
  const strings = [...copyBlock.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map(m => m[1].replace(/\\'/g, '\''));
  assert.ok(strings.length >= 30, 'the copy was read');
  const explaining = /\b(because|so that|so they|so you|until you|while you|in order to|protects you|which means)\b|, so /i;
  assert.deepEqual(strings.filter(text => explaining.test(text)), [], 'Easer copy states the fact and the action');
  assert.deepEqual(strings.filter(text => /\b(track|tracking|tracked|monitor|monitoring|GPS|required)\b/i.test(text)), [], 'never track, monitor, GPS or required');
  assert.doesNotMatch(source, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u, 'no emojis');
  assert.doesNotMatch(copyBlock, /Travis|\bI\b/, 'business voice');
}
console.log('PASS copy: no explaining, no tracking words, no emojis, business voice');

// ── 10. The pages: saved first, never held up, Arrived stops it ─────────────
{
  const page = read('assembler/my-assignments.html');
  const handlerStart = page.indexOf("btn2.addEventListener('click', async function() {");
  const handler = page.slice(handlerStart, page.indexOf('stageBlock.append(btn2, stageMessage);', handlerStart));
  assert.ok(handlerStart > 0 && handler.includes("fetch('/api/booking/easer-status'"), 'the status handler was found');
  const firstShare = handler.indexOf('AAEEnRouteShare');
  assert.ok(firstShare > handler.indexOf("fetch('/api/booking/easer-status'"), 'the step is sent before anything about sharing');
  assert.ok(handler.indexOf('refreshAssignmentListQuietly();') < firstShare, 'after the step is saved and the list refresh is sent');
  assert.doesNotMatch(page, /await\s+AAEEnRouteShare\.afterEnRoute/, 'On the way never waits for sharing');
  assert.match(handler, /if \(s\.stage === 'en_route'\) AAEEnRouteShare\.afterEnRoute\(b\.id, b\);/);
  assert.match(handler, /if \(s\.stage === 'arrived'\) AAEEnRouteShare\.stop\('arrived', \{ server: false, bookingId: b\.id \}\);/, 'Arrived ends sharing');
  assert.ok(handler.indexOf("const d = await r.json();") < firstShare && handler.indexOf('if (!r.ok || d.error) {') < firstShare, 'only on a saved step');
  assert.match(page, /<script src="\.\.\/assets\/js\/en-route-share\.js\?v=[^"]+" defer><\/script>/);
  assert.match(page, /AAEEnRouteShare\.init\(\{ getToken: getToken, openSheet: openEnRouteSheet, onChange: onEnRouteShareChange \}\);/);
  assert.equal((page.match(/AAEEnRouteShare\.sync\(allAssignments\);/g) || []).length, 3, 'sync after the first load, the poll and the quiet refresh');
  assert.match(page, /id="en-route-sheet"[^>]*class="sheet-overlay"|class="sheet-overlay" id="en-route-sheet"/);
  assert.match(page, /if \(s\.stage === 'arrived' && b\.status === 'en_route' && b\._crew_role !== 'helper' && window\.AAEEnRouteShare\)/, 'the row is above Arrived, for the lead only');

  const home = read('assembler/index.html');
  const cta = home.slice(home.indexOf("var r=await fetch('/api/booking/easer-status'"), home.indexOf('window.location.reload();', home.indexOf("var r=await fetch('/api/booking/easer-status'")));
  assert.match(cta, /if\(ctaStage==='arrived'&&window\.AAEEnRouteShare\) AAEEnRouteShare\.stop\('arrived',\{server:false,bookingId:lj\.id\}\);\s*$/, 'Home: Arrived stops sharing before the reload');
  assert.match(home, /AAEEnRouteShare\.init\(\{ getToken: getFreshActionToken, canWatch: false \}\);/, 'Home never watches on the website');
  assert.match(home, /if \(window\.AAEEnRouteShare\) AAEEnRouteShare\.sync\(bookings\);\s*\n\s*renderDashboardPayload\(bookings/);

  const profile = read('assembler/profile.html');
  assert.match(profile, /share\.init\(\{\s*canWatch: false,/, 'Profile never watches');
  assert.match(profile, /toggle\.checked = state\.choice === 'on';/, 'the switch shows the saved choice');
  assert.match(profile, /share\.setConsent\(wanted\)\.then\(function\(result\) \{\s*if \(!result\.ok\) \{\s*toggle\.checked = !wanted;/, 'a failed save puts the switch back');
  assert.match(profile, /id="en-route-pref-section" style="display:none"/, 'hidden until the server says available');
  assert.match(profile, /if \(wanted && share\.state\(\)\.choice !== 'on' && sheet && sheetBox\) \{\s*toggle\.checked = false;\s*openSheet\(\);\s*return;\s*\}/,
    'turning it on shows the disclosure sheet; the switch never records a yes by itself');
  assert.match(profile, /share\.renderSheet\(sheetBox, null, \{ close: function\(\) \{ closeSheet\(true\); \} \}\);/, 'the same sheet as On My Way');
  assert.match(profile, /<div class="sheet-overlay" id="en-route-sheet" role="dialog" aria-modal="true" aria-labelledby="en-route-sheet-title" aria-hidden="true">\s*<div class="sheet-box" id="en-route-sheet-box" tabindex="-1"><\/div>/);

  // Only the Jobs page may ask for a location, and only it watches.
  const vercel = JSON.parse(read('vercel.json'));
  const policies = vercel.headers.flatMap(rule => rule.headers.filter(header => header.key === 'Permissions-Policy').map(header => ({ source: rule.source, value: header.value })));
  assert.ok(policies.some(policy => /my-assignments/.test(policy.source) && /geolocation=\(self\)/.test(policy.value)), 'vercel.json allows geolocation=(self) on the Jobs page');
  assert.equal(policies.filter(policy => /geolocation=\(self\)/.test(policy.value)).length, 1, 'and nowhere else');
  console.log('PASS pages: the step is saved first, sharing never holds it up, Arrived stops it, only the Jobs page watches');
}

console.log('\nEn-route share client tests passed.');
