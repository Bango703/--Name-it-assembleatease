// An in-memory Stripe for the payout tests: no network, nothing real.
//
// One backend, two ways in:
//   - client: the object shape the server code calls (paymentIntents.retrieve,
//     transfers.create / list / retrieve, accounts.retrieve, balance.retrieve), for tests
//     that hand a stripe object to an exported function;
//   - install(): replaces node:https request for api.stripe.com, so a handler
//     that builds its own `new Stripe(key)` talks to the same backend. Any other
//     host is refused, so a test can never reach a real service.
//
// Transfers honour idempotency keys the way Stripe does: the same key returns
// the first answer. Every create call is recorded in state.creates.
//
// Options:
//   charges:   { [paymentIntentId]: { id, amount, amountCaptured, amountRefunded, settled, availableOn } }
//   available: platform available balance in cents
//   onCreate:  (params, key, state) => undefined | { error: { code, statusCode, type } }
//                                          | { ambiguousAfterCreate: true }
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

const nowSec = () => Math.floor(Date.now() / 1000);

function stripeError({ code = 'invalid_request', statusCode = 400, type = 'StripeInvalidRequestError', message } = {}) {
  return Object.assign(new Error(message || `Stripe: ${code}`), { code, statusCode, type, raw: { code } });
}

export function createFakeStripe({ charges = {}, available = 10_000_000, onCreate = null } = {}) {
  const state = { transfers: [], creates: [], keys: new Map(), requests: [], retrieves: [] };
  let seq = 0;

  const intentFor = id => {
    const c = charges[id];
    if (!c) throw stripeError({ code: 'resource_missing', statusCode: 404, message: `No such payment_intent: '${id}'` });
    const availableOn = c.availableOn ?? (c.settled ? nowSec() - 3600 : nowSec() + 86400);
    return {
      id,
      object: 'payment_intent',
      status: 'succeeded',
      latest_charge: {
        id: c.id,
        object: 'charge',
        amount: c.amount,
        amount_captured: c.amountCaptured ?? c.amount,
        amount_refunded: c.amountRefunded ?? 0,
        balance_transaction: { id: `txn_${c.id}`, object: 'balance_transaction', status: c.settled ? 'available' : 'pending', available_on: availableOn },
      },
    };
  };

  function createTransfer(params, key) {
    state.creates.push({ params: JSON.parse(JSON.stringify(params)), key });
    if (key && state.keys.has(key)) return { ...state.keys.get(key) };
    const hook = onCreate ? onCreate(params, key, state) : null;
    if (hook?.error) throw stripeError(hook.error);
    const transfer = {
      id: `tr_fake${String(++seq).padStart(6, '0')}`,
      object: 'transfer',
      amount: Number(params.amount),
      currency: params.currency,
      destination: params.destination,
      transfer_group: params.transfer_group,
      source_transaction: params.source_transaction || null,
      metadata: { ...(params.metadata || {}) },
      created: nowSec(),
      reversed: false,
    };
    state.transfers.push(transfer);
    if (key) state.keys.set(key, transfer);
    if (hook?.ambiguousAfterCreate) {
      // The transfer exists in Stripe, the answer never arrived.
      throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' });
    }
    return { ...transfer };
  }

  const listTransfers = ({ transfer_group } = {}) => ({
    object: 'list',
    data: state.transfers.filter(t => !transfer_group || t.transfer_group === transfer_group).map(t => ({ ...t })),
    has_more: false,
    url: '/v1/transfers',
  });

  const retrieveTransfer = id => {
    const t = state.transfers.find(x => x.id === id);
    if (!t) throw stripeError({ code: 'resource_missing', statusCode: 404, message: `No such transfer: '${id}'` });
    return { ...t };
  };

  const client = {
    paymentIntents: {
      async retrieve(id) { state.retrieves.push(id); return intentFor(id); },
    },
    transfers: {
      async create(params, opts = {}) { return createTransfer(params, opts.idempotencyKey || null); },
      async list(params = {}) { return listTransfers(params); },
      async retrieve(id) { return retrieveTransfer(id); },
    },
    accounts: {
      async retrieve(id) { return { id, object: 'account', settings: { payouts: { schedule: { delay_days: 2 } } } }; },
    },
    balance: {
      async retrieve() { return { object: 'balance', available: [{ amount: available, currency: 'usd' }], pending: [{ amount: 0, currency: 'usd' }] }; },
    },
  };

  // Form-encoded Stripe request bodies: a[b]=c and a[0]=c.
  function parseForm(text) {
    const out = {};
    for (const [rawKey, value] of new URLSearchParams(text || '')) {
      const path = rawKey.replace(/\]/g, '').split('[');
      let node = out;
      path.forEach((part, i) => {
        if (i === path.length - 1) node[part] = value;
        else node = node[part] || (node[part] = {});
      });
    }
    if (out.amount != null) out.amount = Number(out.amount);
    return out;
  }

  function route(method, path, body, headers) {
    const url = new URL(path, 'https://api.stripe.com');
    state.requests.push({ method, path: url.pathname });
    try {
      if (method === 'GET' && url.pathname === '/v1/balance') return [200, client.balance.retrieve()];
      let m = /^\/v1\/payment_intents\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && m) { state.retrieves.push(m[1]); return [200, intentFor(m[1])]; }
      if (method === 'POST' && url.pathname === '/v1/transfers') {
        const key = headers['Idempotency-Key'] || headers['idempotency-key'] || null;
        return [200, createTransfer(parseForm(body), key)];
      }
      m = /^\/v1\/transfers\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && m) return [200, retrieveTransfer(m[1])];
      if (method === 'GET' && url.pathname === '/v1/transfers') {
        return [200, listTransfers({ transfer_group: url.searchParams.get('transfer_group') })];
      }
      m = /^\/v1\/accounts\/([^/]+)$/.exec(url.pathname);
      if (method === 'GET' && m) return [200, client.accounts.retrieve(m[1])];
      return [404, { error: { type: 'invalid_request_error', message: `fake-stripe: ${method} ${url.pathname} not faked` } }];
    } catch (err) {
      if (err?.type === 'StripeConnectionError') return [500, { error: { type: 'api_error', message: err.message } }];
      return [err?.statusCode || 400, { error: { type: 'invalid_request_error', code: err?.code, message: err?.message } }];
    }
  }

  let original = null;
  function install() {
    if (original) return;
    original = https.request;
    https.request = (options, callback) => {
      const host = options?.host || options?.hostname;
      const req = new EventEmitter();
      let body = '';
      req.setTimeout = () => req;
      req.destroy = err => { if (err) req.emit('error', err); };
      req.write = chunk => { if (chunk) body += chunk; return true; };
      req.end = () => {
        setImmediate(async () => {
          if (host !== 'api.stripe.com') {
            req.emit('error', new Error(`fake-stripe: request to ${host} refused`));
            return;
          }
          const [status, payloadOrPromise] = route(options.method, options.path, body, options.headers || {});
          const payload = await payloadOrPromise;
          const res = Readable.from([Buffer.from(JSON.stringify(payload))]);
          res.statusCode = status;
          res.headers = { 'request-id': `req_fake_${state.requests.length}`, 'content-type': 'application/json' };
          if (callback) callback(res);
          req.emit('response', res);
        });
      };
      process.nextTick(() => req.emit('socket', { connecting: false }));
      return req;
    };
  }
  function uninstall() {
    if (original) https.request = original;
    original = null;
  }

  return { client, state, install, uninstall };
}
