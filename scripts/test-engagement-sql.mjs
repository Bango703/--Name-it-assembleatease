// Migration 147 run in a local PostgreSQL engine (PGlite: no network, no
// production data): it applies twice without error, seeds every program OFF,
// its CHECK constraints accept exactly what the code writes and the limits the
// owner panel enforces, a year-less text block cannot be saved twice at one
// version, and assemblecash_expiring_lots_v1 returns the lots behind the same
// balance assemblecash_available_balance (migration 037) reports. Only the
// service role can read the tables or call the function.
// Invented people only; the .test domain is reserved and never delivers.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

process.env.SENTRY_DSN = 'off';
globalThis.fetch = async () => { throw new Error('network is off in engagement tests'); };

const { ENGAGEMENT_PROGRAMS } = await import('../api/_engagement.js');
const { NOT_BUILT_PROGRAMS } = await import('../api/owner/engagement.js');
const { PREFERENCE_CATEGORIES, PREFERENCE_SOURCES } = await import('../api/_email-preferences.js');
const { BLOCK_FIELDS, ENGAGEMENT_PHOTOS } = await import('../api/_engagement-content.js');

const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n');
const MIGRATION = read('api/migrations/147_engagement_email_program.sql');

// assemblecash_available_balance exactly as migration 037 (its latest definition) has it.
function balanceFunction() {
  const text = read('api/migrations/037_owner_easer_workflow_completion.sql');
  const start = text.indexOf('CREATE OR REPLACE FUNCTION public.assemblecash_available_balance(p_email TEXT)');
  assert.ok(start >= 0, '037 defines assemblecash_available_balance');
  const bodyStart = text.indexOf('AS $$', start);
  const end = text.indexOf('$$;', bodyStart + 5);
  return text.slice(start, end + 3);
}
// 037 must be the newest definition, or this test checks the wrong rule.
{
  const definers = readdirSync(new URL('../api/migrations/', import.meta.url)).filter(f => f.endsWith('.sql')).sort()
    .filter(f => /CREATE (?:OR REPLACE )?FUNCTION (?:public\.)?assemblecash_available_balance\b/i.test(read(`api/migrations/${f}`)));
  assert.equal(definers.at(-1), '037_owner_easer_workflow_completion.sql', `the newest balance definition is ${definers.at(-1)}`);
}

const db = new PGlite();
await db.exec(`
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TABLE platform_schema_state (migration_number INTEGER PRIMARY KEY, migration_name TEXT);
  CREATE TABLE notification_log (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), recipient_email TEXT, status TEXT);
  CREATE TABLE bookings (
    id UUID PRIMARY KEY, status TEXT NOT NULL, payment_status TEXT, financial_operation_key TEXT,
    financial_reconciliation_required_at TIMESTAMPTZ, assemblecash_earned_cents INTEGER
  );
  CREATE TABLE assemblecash_ledger (
    id UUID DEFAULT gen_random_uuid() PRIMARY KEY, customer_email TEXT NOT NULL,
    booking_id UUID REFERENCES bookings(id) ON DELETE SET NULL, booking_ref TEXT,
    amount_earned_cents INTEGER NOT NULL DEFAULT 0, amount_redeemed_cents INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending', reason TEXT, expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE email_suppressions (email TEXT PRIMARY KEY, reason TEXT NOT NULL DEFAULT 'unsubscribe', source TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  ${balanceFunction()}
  GRANT EXECUTE ON FUNCTION public.assemblecash_available_balance(TEXT) TO service_role;
`);

// PGlite has no PostgREST listener; NOTIFY is harmless but strip it to keep the run quiet.
const apply = () => db.exec(MIGRATION.replace(/^NOTIFY pgrst.*$/m, ''));
await apply();
await apply();

const rejects = async (sql, params, label) => {
  await assert.rejects(db.query(sql, params), undefined, label);
};

// 1. Applied twice: one schema record, 15 programs, every one off.
{
  const state = (await db.query('SELECT migration_number FROM platform_schema_state WHERE migration_number = 147')).rows;
  assert.equal(state.length, 1);
  const programs = (await db.query('SELECT key, audience, category, mode, settings FROM engagement_programs ORDER BY key')).rows;
  assert.equal(programs.length, 15);
  assert.ok(programs.every(p => p.mode === 'off'), 'every program starts off');
  assert.ok(programs.every(p => JSON.stringify(p.settings) === '{}'));
  const seeded = programs.map(p => p.key).sort();
  const known = [...ENGAGEMENT_PROGRAMS.map(p => p.key), ...NOT_BUILT_PROGRAMS.map(p => p.key)].sort();
  assert.deepEqual(seeded, known, 'every seeded program is either built or listed as not built, and nothing else');
  for (const p of ENGAGEMENT_PROGRAMS) {
    const row = programs.find(r => r.key === p.key);
    assert.equal(row.audience, p.audience, `${p.key} audience`);
    assert.equal(row.category, p.category, `${p.key} category`);
  }
  for (const p of NOT_BUILT_PROGRAMS) assert.equal(programs.find(r => r.key === p.key).audience, p.audience, `${p.key} audience`);
  await db.exec("UPDATE engagement_programs SET mode = 'live' WHERE key = 'customer_seasonal'");
  await apply();
  assert.equal((await db.query("SELECT mode FROM engagement_programs WHERE key = 'customer_seasonal'")).rows[0].mode, 'live', 'a re-run keeps the owner\'s mode');
  await rejects("UPDATE engagement_programs SET mode = 'loud' WHERE key = 'customer_seasonal'", [], 'mode check');
  const clicked = (await db.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'notification_log' AND column_name = 'clicked_at'")).rows;
  assert.equal(clicked.length, 1);
}

// 2. Preferences: the categories and sources the code knows, and only those.
{
  for (const category of Object.keys(PREFERENCE_CATEGORIES)) {
    for (const source of PREFERENCE_SOURCES) {
      await db.query('INSERT INTO email_preferences (email, category, opted_out_at, source) VALUES ($1, $2, now(), $3)', [`${source}@inbox.test`, category, source]);
    }
  }
  await rejects("INSERT INTO email_preferences (email, category, source) VALUES ('dana@inbox.test', 'everything', 'one_click')", [], 'unknown category');
  await rejects("INSERT INTO email_preferences (email, category, source) VALUES ('dana@inbox.test', 'customer_updates', 'guess')", [], 'unknown source');
  await rejects("INSERT INTO email_preferences (email, category, source) VALUES ('one_click@inbox.test', 'customer_updates', 'one_click')", [], 'one row per address and category');
}

// 3. Text blocks: each field's limit is the panel's limit; photos are real image paths.
{
  const insert = (fields, { year = null, version = 1, blockKey = 'intro:90' } = {}) => {
    const cols = ['program_key', 'block_key', 'year', 'version', 'body_md', ...Object.keys(fields)];
    const values = ['customer_win_back', blockKey, year, version, fields.body_md ?? 'Text.', ...Object.values(fields)];
    const unique = [...new Set(cols)];
    const vals = unique.map(c => values[cols.lastIndexOf(c)]);
    return db.query(`INSERT INTO engagement_content_blocks (${unique.join(', ')}) VALUES (${unique.map((_, i) => `$${i + 1}`).join(', ')})`, vals);
  };
  let version = 1;
  for (const field of Object.values(BLOCK_FIELDS)) {
    if (field.column === 'photo') continue;
    await insert({ [field.column]: 'x'.repeat(field.max) }, { version: version++ });
    await assert.rejects(insert({ [field.column]: 'x'.repeat(field.max + 1) }, { version: version++ }), undefined, `${field.column} longer than ${field.max} is refused`);
  }
  for (const path of Object.keys(ENGAGEMENT_PHOTOS)) await insert({ photo: path }, { version: version++ });
  for (const bad of ['https://cdn.example.com/x.jpg', 'images/../secret.jpg', 'images/Real-TV.JPG', 'images/x.gif']) {
    await assert.rejects(insert({ photo: bad }, { version: version++ }), undefined, `photo ${bad} is refused`);
  }
  await insert({}, { version: 900 });
  await assert.rejects(insert({}, { version: 900 }), undefined, 'a year-less block cannot be saved twice at one version');
  await insert({}, { version: 900, year: 2027 });
  await assert.rejects(insert({}, { version: 900, year: 2027 }), undefined, 'nor a yearly one');
  await assert.rejects(insert({}, { version: 0 }), undefined, 'versions start at 1');
  await rejects("INSERT INTO engagement_content_blocks (program_key, block_key, body_md, status) VALUES ('customer_win_back', 'intro:90', 'x', 'deleted')", [], 'status check');
  await rejects("INSERT INTO engagement_content_blocks (program_key, block_key, body_md) VALUES ('not_a_program', 'intro:90', 'x')", [], 'program must exist');
}

// 4. Calendar overrides: a row moves or skips; the note limit is the panel's.
{
  await db.query("INSERT INTO engagement_calendar_overrides (event_key, year, event_date) VALUES ('super_bowl', 2027, '2027-02-21')");
  await db.query("INSERT INTO engagement_calendar_overrides (event_key, year, skip, note) VALUES ('note:spring_outdoor', 2027, true, $1)", ['x'.repeat(200)]);
  await rejects("INSERT INTO engagement_calendar_overrides (event_key, year) VALUES ('thanksgiving', 2027)", [], 'a row that says nothing');
  await rejects("INSERT INTO engagement_calendar_overrides (event_key, year, skip, note) VALUES ('thanksgiving', 2028, true, $1)", ['x'.repeat(201)], 'note limit');
  await rejects("INSERT INTO engagement_calendar_overrides (event_key, year, event_date) VALUES ('super_bowl', 2027, '2027-02-14')", [], 'one row per event and year');
}

// 5. Runs and sends: the keys that make a re-run send nothing twice.
{
  await db.query("INSERT INTO engagement_runs (program_key, period_key, mode) VALUES ('customer_seasonal', '2027-03-02', 'live')");
  await db.query("INSERT INTO engagement_runs (program_key, period_key, mode) VALUES ('customer_seasonal', '2027-03-02', 'shadow')");
  await rejects("INSERT INTO engagement_runs (program_key, period_key, mode) VALUES ('customer_seasonal', '2027-03-02', 'live')", [], 'one run per program, day and mode');
  await rejects("INSERT INTO engagement_runs (program_key, period_key, mode) VALUES ('customer_seasonal', '2027-03-03', 'off')", [], 'an off program has no run');
  await rejects("INSERT INTO engagement_runs (program_key, period_key, mode, sent) VALUES ('customer_seasonal', '2027-03-04', 'live', -1)", [], 'counts are not negative');
  let n = 0;
  for (const status of ['queued', 'sent', 'skipped', 'failed']) {
    for (const p of ENGAGEMENT_PROGRAMS) {
      await db.query('INSERT INTO engagement_sends (program_key, period_key, recipient_type, email, category, status) VALUES ($1, $2, $3, $4, $5, $6)',
        [p.key, `period-${++n}`, p.audience, 'priya@inbox.test', p.category, status]);
    }
  }
  await rejects("INSERT INTO engagement_sends (program_key, period_key, recipient_type, email, category, status) VALUES ($1, 'period-1', 'customer', 'priya@inbox.test', $2, 'sent')", [ENGAGEMENT_PROGRAMS[0].key, ENGAGEMENT_PROGRAMS[0].category], 'one send per program, period and address');
  await rejects("INSERT INTO engagement_sends (program_key, period_key, recipient_type, email, category, status) VALUES ('customer_seasonal', 'p-x', 'customer', 'priya@inbox.test', 'customer_updates', 'delivered')", [], 'delivery is read from notification_log, not stored here');
  await rejects("INSERT INTO engagement_sends (program_key, period_key, recipient_type, email, category, status) VALUES ('customer_seasonal', 'p-y', 'customer', 'priya@inbox.test', 'customer_reminders', 'sent')", [], 'send categories are program categories');
}

// 6. Expiring lots: the same lots and the same balance as the one balance rule.
{
  const DAY = 86400000;
  const at = days => new Date(Date.now() + days * DAY).toISOString();
  let seq = 0;
  const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  async function booking({ status = 'completed', payment = 'captured', earned = 500, opKey = null, recon = null } = {}) {
    const id = uuid();
    await db.query('INSERT INTO bookings (id, status, payment_status, financial_operation_key, financial_reconciliation_required_at, assemblecash_earned_cents) VALUES ($1, $2, $3, $4, $5, $6)',
      [id, status, payment, opKey, recon, earned]);
    return id;
  }
  async function lot(email, { cents = 500, status = 'available', expires = at(10), bookingOpts = {}, ref = null } = {}) {
    const bookingId = await booking({ earned: cents, ...bookingOpts });
    const id = uuid();
    await db.query('INSERT INTO assemblecash_ledger (id, customer_email, booking_id, booking_ref, amount_earned_cents, status, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [id, email, bookingId, ref || `AAE-L${seq}`, cents, status, expires]);
    return id;
  }
  const redeem = (email, cents) => db.query("INSERT INTO assemblecash_ledger (customer_email, amount_redeemed_cents, status) VALUES ($1, $2, 'redeemed')", [email, cents]);
  const lots = async email => (await db.query('SELECT * FROM assemblecash_expiring_lots_v1($1) ORDER BY expires_at NULLS LAST', [email])).rows;
  const balance = async email => (await db.query('SELECT assemblecash_available_balance($1) AS cents', [email])).rows[0].cents;

  const dana = 'dana@inbox.test';
  const soon = await lot(dana, { cents: 450, expires: at(7) });
  const later = await lot(dana, { cents: 1200, expires: at(30) });
  await lot(dana, { cents: 300, expires: at(-1) });                                            // expired
  await lot(dana, { cents: 300, bookingOpts: { payment: 'refunded' } });                       // refunded booking
  await lot(dana, { cents: 300, bookingOpts: { earned: 299 } });                               // ledger and booking disagree
  await lot(dana, { cents: 300, bookingOpts: { opKey: 'refund-1' } });                         // a money operation in flight
  await lot(dana, { cents: 300, bookingOpts: { recon: at(-2) } });                             // needs reconciliation
  await lot(dana, { cents: 300, status: 'pending' });                                          // not yet available
  await lot(dana, { cents: 300, bookingOpts: { status: 'cancelled' } });                       // booking not completed
  await redeem(dana, 250);
  const rows = await lots('  Dana@Inbox.TEST ');
  assert.deepEqual(rows.map(r => r.lot_id), [soon, later], 'only spendable lots, address matched as the balance matches it');
  assert.deepEqual(rows.map(r => r.amount_cents), [450, 1200]);
  const expected = await balance(dana);
  assert.equal(expected, 450 + 1200 - 250);
  assert.ok(rows.every(r => r.balance_cents === expected), 'every row carries the balance from the one balance rule');
  assert.equal(rows.reduce((s, r) => s + r.amount_cents, 0) - 250, expected, 'the lots are exactly the credit the balance counts');

  const marcus = 'marcus@inbox.test';
  await lot(marcus, { cents: 300, expires: at(-3) });
  const none = await lots(marcus);
  assert.equal(none.length, 1, 'no lots: one row with the balance');
  assert.equal(none[0].lot_id, null);
  assert.equal(none[0].balance_cents, 0);

  const priya = 'priya@inbox.test';
  await lot(priya, { cents: 400, expires: at(5) });
  await redeem(priya, 900);
  const overspent = await lots(priya);
  assert.equal(overspent[0].balance_cents, 0, 'a balance never goes below zero');
  assert.equal(await balance(priya), 0);
  const nullEmail = await db.query('SELECT * FROM assemblecash_expiring_lots_v1(NULL)');
  assert.equal(nullEmail.rows.length, 1);
}

// 7. Service role only.
{
  for (const table of ['email_preferences', 'engagement_programs', 'engagement_content_blocks', 'engagement_calendar_overrides', 'engagement_runs', 'engagement_sends']) {
    const rls = (await db.query('SELECT relrowsecurity FROM pg_class WHERE relname = $1', [table])).rows[0];
    assert.equal(rls.relrowsecurity, true, `${table} has row-level security`);
    for (const role of ['anon', 'authenticated']) {
      const can = (await db.query("SELECT has_table_privilege($1, $2, 'SELECT') AS s, has_table_privilege($1, $2, 'INSERT') AS i", [role, `public.${table}`])).rows[0];
      assert.equal(can.s || can.i, false, `${role} cannot read or write ${table}`);
    }
  }
  const fn = 'public.assemblecash_expiring_lots_v1(text)';
  const perms = (await db.query(`SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon, has_function_privilege('authenticated', $1, 'EXECUTE') AS auth, has_function_privilege('service_role', $1, 'EXECUTE') AS service`, [fn])).rows[0];
  assert.deepEqual(perms, { anon: false, auth: false, service: true });
  await db.exec('SET ROLE anon');
  await assert.rejects(db.query("SELECT * FROM assemblecash_expiring_lots_v1('dana@inbox.test')"), /permission denied/);
  await db.exec('RESET ROLE');
}

await db.close();
console.log('engagement SQL: PASS (147 applies twice; 15 programs, all off, matching the registry; preference, text-block, calendar, run and send checks match what the code writes and the panel allows; year-less blocks unique; expiring lots are the balance\'s own lots; service role only)');
