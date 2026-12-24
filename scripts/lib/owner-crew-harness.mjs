// Drives the real api/owner/crew.js handler against an in-memory PostgREST
// stand-in on https://db.test (no network, no production data). Every
// notification the handler attempts reaches reserve_notification_send_v1,
// which the stand-in records and answers "skip", so nothing is ever sent and
// each attempt is counted with its recipient type and subject.
//
// Import this BEFORE any api/ module: it sets the environment those read.
process.env.SUPABASE_URL = 'https://db.test';
process.env.SUPABASE_SERVICE_KEY = 'test-service-key';
process.env.OWNER_PASSWORD = 'crew-harness-owner';
process.env.RESEND_API_KEY = 'test-resend-key';
process.env.EASER_MEMBERSHIP_ENABLED = 'false';
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_FROM_NUMBER;
delete process.env.VAPID_PUBLIC_KEY;
delete process.env.VAPID_PRIVATE_KEY;
delete process.env.VERCEL_ENV;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function matches(row, params) {
  for (const [key, raw] of params) {
    if (['select', 'order', 'limit', 'offset'].includes(key)) continue;
    const value = String(raw);
    const cell = row[key];
    if (value.startsWith('eq.')) { if (String(cell) !== value.slice(3)) return false; }
    else if (value === 'is.null') { if (cell != null) return false; }
    else if (value.startsWith('in.(')) {
      const list = value.slice(4, -1).split(',').map(s => s.replace(/^"|"$/g, ''));
      if (!list.includes(String(cell))) return false;
    } else if (value.startsWith('neq.')) { if (String(cell) === value.slice(4)) return false; }
  }
  return true;
}

/**
 * external: (url, init) => Response, for any host other than db.test.
 * state: { bookings: [], profiles: [], booking_crew: [], booking_change_orders: [], payout_ledger: [] }
 * rpcs: { name: (body, state) => result | Response }
 */
export async function withCrewStandIn(state, rpcs, fn, { external = null } = {}) {
  const seen = { notifications: [], rpcs: [], writes: [] };
  const original = { fetch: globalThis.fetch, log: console.log, warn: console.warn, error: console.error };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.host !== 'db.test') {
      if (external) return external(url, init);
      throw new Error(`unexpected request to ${url.host}`);
    }
    const method = String(init.method || 'GET').toUpperCase();
    const parts = url.pathname.split('/').filter(Boolean);
    const single = String(new Headers(init.headers).get('accept') || '').includes('vnd.pgrst.object');
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : null;
    if (url.pathname.endsWith('/auth/v1/user')) {
      return state.authUser ? json(state.authUser) : json({ message: 'invalid token' }, 401);
    }
    if (parts.includes('rpc')) {
      const name = parts.at(-1);
      seen.rpcs.push({ name, body });
      if (name === 'reserve_notification_send_v1') {
        seen.notifications.push({ ...body.p_log });
        return json({ action: 'skip', reason: 'test_harness' });
      }
      if (rpcs?.[name]) {
        const out = rpcs[name](body, state);
        return out instanceof Response ? out : json(out);
      }
      return json(null);
    }
    const table = parts.at(-1);
    const rows = state[table] || [];
    if (method === 'GET' || method === 'HEAD') {
      const hit = rows.filter(r => matches(r, url.searchParams));
      return json(single ? (hit[0] ?? null) : hit);
    }
    seen.writes.push({ table, method, body, query: url.search });
    if (method === 'POST') return json(single ? (Array.isArray(body) ? body[0] : body) : (Array.isArray(body) ? body : [body]));
    if (method === 'PATCH') {
      const hit = rows.filter(r => matches(r, url.searchParams));
      hit.forEach(r => Object.assign(r, body));
      return json(single ? (hit[0] ?? null) : hit);
    }
    return json(single ? null : []);
  };
  console.log = console.warn = console.error = () => {};
  try { return { result: await fn(), seen }; }
  finally { globalThis.fetch = original.fetch; console.log = original.log; console.warn = original.warn; console.error = original.error; }
}

export function ownerRequest(body) {
  return { method: 'POST', headers: { 'x-owner-password': process.env.OWNER_PASSWORD }, body };
}

export function captureResponse() {
  const res = { statusCode: 200, body: null };
  res.status = code => { res.statusCode = code; return res; };
  res.json = payload => { res.body = payload; return res; };
  return res;
}

export const IDS = {
  booking: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  lead: '11111111-1111-4111-8111-111111111111',
  helper: '22222222-2222-4222-8222-222222222222',
};

export function readyEaser(id, extra = {}) {
  return {
    id,
    full_name: 'Helper Pro',
    email: 'helper@example.test',
    phone: '5125550147',
    role: 'assembler',
    status: 'active',
    application_status: 'approved',
    tier: 'professional',
    identity_verified: true,
    contractor_agreement_signed_at: '2026-08-20T00:00:00Z',
    code_of_conduct_agreed_at: '2026-08-20T00:00:00Z',
    application_fee_paid: true,
    payment_confirmed: true,
    sms_consent_at: '2026-08-20T00:00:00Z',
    is_available: true,
    ...extra,
  };
}
