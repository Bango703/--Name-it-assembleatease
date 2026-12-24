// An in-memory database and email provider for owner-written notices
// (api/owner/easer-custom-notice.js). Shared by scripts/test-easer-custom-notice.mjs
// and tests/e2e/owner-easer-custom-notice.spec.mjs so both run the real handler
// against the same rules:
//   - fakeSb refuses what migration 154's CHECK constraints refuse;
//   - fakeProvider writes the notification_log row sendEmail would, under the
//     exact key sendEmail stores, so a second send with the same key is
//     already_sent and deliveries are read back by key.
// No request leaves this machine.
import { notificationDeliveryKey } from '../../../api/_notification-policy.js';

export function fakeSb(tables, { fail = {} } = {}) {
  let next = 1;
  const rowsOf = name => (tables[name] = tables[name] || []);
  const match = (row, [op, col, val]) => {
    const v = row[col];
    if (op === 'eq') return v === val;
    if (op === 'in') return val.includes(v);
    if (op === 'gte') return String(v ?? '') >= String(val);
    if (op === 'lt') return String(v ?? '') < String(val);
    return true;
  };
  // migration 154, as the database would refuse it
  const checkNotice = r => {
    const len = s => [...String(s ?? '')].length;
    const ok = len(r.subject) >= 1 && len(r.subject) <= 120 && len(r.body) >= 1 && len(r.body) <= 5000
      && ['active', 'active_and_suspended'].includes(r.audience) && ['draft', 'sending', 'sent'].includes(r.status)
      && Number.isInteger(r.revision) && r.revision >= 1
      && ((r.status === 'draft') === (r.sent_started_at == null)) && ((r.status === 'sent') === (r.sent_finished_at != null));
    return ok ? null : { code: '23514', message: `easer_custom_notices check violated: ${JSON.stringify(r)}` };
  };
  const writes = [];
  return {
    writes,
    from(table) {
      const q = { op: 'select', filters: [], row: null, patch: null, single: false, maybe: false, order: null, limit: null, head: false };
      const b = {
        select(_cols, opts) { if (opts?.head) q.head = true; return b; },
        insert(row) { q.op = 'insert'; q.row = row; return b; },
        update(patch) { q.op = 'update'; q.patch = patch; return b; },
        eq(c, v) { q.filters.push(['eq', c, v]); return b; },
        in(c, v) { q.filters.push(['in', c, v]); return b; },
        gte(c, v) { q.filters.push(['gte', c, v]); return b; },
        lt(c, v) { q.filters.push(['lt', c, v]); return b; },
        not() { return b; },
        order(c, o) { q.order = [c, o]; return b; },
        limit(n) { q.limit = n; return b; },
        single() { q.single = true; return b; },
        maybeSingle() { q.maybe = true; return b; },
        then(resolve, reject) {
          const done = out => Promise.resolve(out).then(resolve, reject);
          if (fail[table]) return done({ data: null, error: { message: 'down' } });
          const rows = rowsOf(table);
          if (q.op === 'insert') {
            const row = { id: `10000000-0000-4000-8000-${String(next++).padStart(12, '0')}`, sent_started_at: null, sent_finished_at: null, revision: 1, sent_count: null, retrying_count: null, cannot_send_count: null, ...q.row };
            if (table === 'easer_custom_notices') { const e = checkNotice(row); if (e) return done({ data: null, error: e }); }
            rows.push(row);
            writes.push({ table, op: 'insert', row: { ...row } });
            return done({ data: q.single ? { ...row } : [{ ...row }], error: null });
          }
          const hit = rows.filter(row => q.filters.every(f => match(row, f)));
          if (q.op === 'update') {
            for (const row of hit) {
              const merged = { ...row, ...q.patch };
              if (table === 'easer_custom_notices') { const e = checkNotice(merged); if (e) return done({ data: null, error: e }); }
            }
            for (const row of hit) Object.assign(row, q.patch);
            writes.push({ table, op: 'update', patch: { ...q.patch }, count: hit.length });
            return done({ data: hit.map(r => ({ ...r })), error: null });
          }
          let out = hit.map(r => ({ ...r }));
          if (q.order) { const [c, o] = q.order; out.sort((a, z) => (String(a[c]) < String(z[c]) ? -1 : 1) * (o?.ascending === false ? -1 : 1)); }
          if (q.limit != null) out = out.slice(0, q.limit);
          if (q.head) return done({ count: out.length, error: null });
          if (q.maybe || q.single) return done({ data: out[0] || null, error: null });
          return done({ data: out, error: null });
        },
      };
      return b;
    },
  };
}

export function fakeProvider(tables, { failFor = new Set(), retryFor = new Set(), now = new Date() } = {}) {
  const sent = [];
  async function send(message) {
    sent.push(message);
    const meta = message.meta || {};
    const key = meta.notificationKey && meta.recipientUserId
      ? notificationDeliveryKey('email', `user:${meta.recipientUserId}`, meta.notificationKey) : null;
    if (key && tables.notification_log.some(r => r.notification_key === key && r.status === 'provider_accepted')) {
      return { ok: true, suppressed: true, reason: 'already_sent' };
    }
    // A provider error sendEmail retries: failed, with the next attempt queued.
    if (meta.recipientUserId && retryFor.has(meta.recipientUserId)) {
      const prior = tables.notification_log.find(r => r.notification_key === key);
      if (prior) Object.assign(prior, { status: 'failed', next_attempt_at: new Date(now.getTime() + 60000).toISOString(), error_text: 'Provider returned 500' });
      else tables.notification_log.push({ channel: 'email', notification_key: key, notification_type: meta.notificationType, recipient_user_id: meta.recipientUserId, status: 'failed', next_attempt_at: new Date(now.getTime() + 60000).toISOString(), error_text: 'Provider returned 500' });
      return { ok: false, retryScheduled: true, error: 'Provider returned 500' };
    }
    if (meta.recipientUserId && failFor.has(meta.recipientUserId)) {
      tables.notification_log.push({ channel: 'email', notification_key: key, notification_type: meta.notificationType, recipient_user_id: meta.recipientUserId, status: 'failed', next_attempt_at: null, error_text: 'Mailbox unavailable' });
      return { ok: false, error: 'Mailbox unavailable' };
    }
    tables.notification_log.push({
      channel: 'email', notification_key: key, notification_type: meta.notificationType, recipient_user_id: meta.recipientUserId || null,
      status: 'provider_accepted', sent_at: now.toISOString(),
    });
    return { ok: true, providerAccepted: true };
  }
  return { send, sent };
}
