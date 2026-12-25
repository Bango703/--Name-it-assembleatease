// The real owner engagement API (api/owner/engagement.js) over an in-memory
// database, for the Communications panel's browser tests. Every answer the
// panel renders is the server's own: the program list, the run figures, the
// preview decision, the copy-check sentence, the migration instruction.
// Invented people only; the .test domain never delivers. No email is sent:
// the delivery path is a recorder.
import { createFakeSupabase } from '../../../scripts/lib/fake-supabase.mjs';
import { createOwnerEngagementHandler } from '../../../api/owner/engagement.js';
import { ENGAGEMENT_PROGRAMS } from '../../../api/_engagement.js';

// A test-only signing secret, so the email links can be built offline.
if (!process.env.UNSUBSCRIBE_SECRET && !process.env.CRON_SECRET) process.env.UNSUBSCRIBE_SECRET = 'e2e-engagement-panel-secret';

export const ENGAGEMENT_NOW = new Date('2027-03-02T16:00:00Z');
const DAY = 86400000;
const daysAgo = (d, now = ENGAGEMENT_NOW) => new Date(now.getTime() - d * DAY).toISOString();
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let seq = 100;
export function pastJob(email, name, completedDaysAgo, extra = {}) {
  seq += 1;
  return {
    id: uuid(seq), ref: `AAE-E2E${String(seq).padStart(5, '0')}`, status: 'completed', payment_status: 'captured',
    customer_email: email, customer_name: name, customer_phone: null, service: 'Furniture Assembly',
    date: daysAgo(completedDaysAgo).slice(0, 10), time: '10:00', created_at: daysAgo(completedDaysAgo + 3),
    completed_at: daysAgo(completedDaysAgo), is_test_booking: false, return_visit_required: false,
    assembler_name: 'Jordan Ellis', guest_mutation_token_hash: null,
    payout_paused_at: null, stripe_dispute_hold: false, damage_review_status: null, ...extra,
  };
}

// The customers every test starts with.
export function defaultCustomers() {
  return [
    pastJob('priya.natarajan@inbox.test', 'Priya Natarajan', 100),
    pastJob('dana.whitfield@inbox.test', 'Dana Whitfield', 5),
    pastJob('elena.vasquez@inbox.test', 'Elena Vasquez', 200),
  ];
}

// A Shadow run of the seasonal note yesterday: two would get it, one skipped.
export function shadowRun(now = ENGAGEMENT_NOW) {
  const row = (email, name, extra = {}) => ({ email, name, periodKey: 'spring_outdoor:2027', bookingRef: null, ...extra });
  return {
    id: uuid(9001), program_key: 'customer_seasonal', period_key: '2027-03-01', mode: 'shadow',
    started_at: daysAgo(1, now), finished_at: daysAgo(1, now), eligible: 2, sent: 0, skipped: { recent_job: 1 }, error: null,
    detail: {
      eligible: [row('priya.natarajan@inbox.test', 'Priya Natarajan'), row('elena.vasquez@inbox.test', 'Elena Vasquez')],
      wouldSend: [row('priya.natarajan@inbox.test', 'Priya Natarajan'), row('elena.vasquez@inbox.test', 'Elena Vasquez')],
      sent: [], queued: [], failed: [],
      skipped: { recent_job: [row('dana.whitfield@inbox.test', 'Dana Whitfield', { reason: 'recent_job', label: 'Job completed in the last 7 days' })] },
      info: { noteKey: 'spring_outdoor', year: 2027, date: '2027-03-02', label: 'Spring outdoor projects', version: 0 },
    },
  };
}

const MISSING = { code: '42P01', message: 'relation does not exist' };

export function engagementServer({ migrated = true, modes = {}, bookings = defaultCustomers(), tables = {}, now = ENGAGEMENT_NOW, sendReply = null } = {}) {
  const db = createFakeSupabase({
    tables: {
      platform_schema_state: migrated ? [{ migration_number: 147, migration_name: 'engagement_email_program' }] : [],
      engagement_programs: migrated ? ENGAGEMENT_PROGRAMS.map(p => ({ key: p.key, mode: modes[p.key] || 'off', settings: {}, updated_by: null, updated_at: daysAgo(30, now) })) : [],
      bookings, profiles: [], email_suppressions: [], email_preferences: [], operations_cases: [], notification_log: [],
      engagement_sends: [], engagement_runs: [], engagement_content_blocks: [], engagement_calendar_overrides: [], contact_blocks: [],
      ...tables,
    },
    failOn: migrated ? {} : {
      engagement_programs: { select: MISSING, update: MISSING },
      engagement_content_blocks: { select: MISSING, insert: MISSING, update: MISSING },
      engagement_calendar_overrides: { select: MISSING },
      engagement_sends: { select: MISSING },
      engagement_runs: { select: MISSING },
      email_preferences: { select: MISSING },
    },
    missingColumns: migrated ? {} : { notification_log: ['clicked_at'] },
  });
  const sent = [];
  const deps = {
    budget: async () => ({ ceiling: 500, used: 20, remaining: 480 }),
    loadCreditHolders: async () => new Map(),
    loadBookingItems: async () => new Map(),
    crewSizes: async ids => new Map(ids.map(id => [id, 1])),
    sendEmail: async message => {
      sent.push(message);
      return sendReply ? sendReply(message) : { ok: true, providerAccepted: true, providerId: `re_e2e_${sent.length}` };
    },
  };
  const handler = createOwnerEngagementHandler({ getSb: () => db, verify: () => true, env: {}, clock: () => now, deps });
  async function answer(method, body, query) {
    const out = { status: 200, body: null };
    const res = { setHeader() {}, status(c) { out.status = c; return res; }, json(b) { out.body = b; return res; } };
    await handler({ method, headers: {}, body, query: query || {} }, res);
    return out;
  }
  return { db, sent, answer };
}
