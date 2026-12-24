// Use the name on the ID, on the owner's Easer record (owner, 2026-12-23).
// A passed ID check held because the account name did not match: the owner
// sees the legal name read off the ID, exactly, before anything changes; the
// confirmation sends that name back; the record then notes that the owner's
// re-check verified it and what Stripe's pass says about the age (Stripe does
// not verify anyone under the age of majority; our 18+ rule saw no date of
// birth). An ID marked with Mark ID Verified says the owner marked it, not the
// check, what that skipped, and why the check had held it.
//
// The answers are the server's own: api/_identity-recheck.js useIdNameAction
// runs here against an in-memory database and a fake Stripe, and the verdicts
// come from api/_identity-followup.js and api/_identity-outcome.js. No request
// leaves this machine.
//
// IDENTITY_NAME_SHOTS=<dir> saves owner-record.png (the confirmation) and
// owner-record-verified.png (the record afterwards).
import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { identityFollowupVerdict } from '../../api/_identity-followup.js';
import { identityRecordVerdict, IDENTITY_AGE_STRIPE_NOTE, IDENTITY_OVERRIDE_SKIPS, loadIdentityRecords } from '../../api/_identity-outcome.js';
import { useIdNameAction } from '../../api/_identity-recheck.js';

// No email provider here: the verified emails answer { ok: false } without a network call.
delete process.env.RESEND_API_KEY;

const NOW = new Date('2026-12-23T20:00:00Z');
const SHOTS = process.env.IDENTITY_NAME_SHOTS || '';
const u = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HELD_ID = u(1);
const MARKED_ID = u(2);
// A made-up name shaped like the real case: two first names on the account;
// two first names and two last names on the ID, in capitals as on a license.
const ID_OUTPUTS = { first_name: 'DANIEL ANDRES', last_name: 'ROJAS PENA' };

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

const applicant = (over = {}) => ({
  id: HELD_ID, role: 'assembler', full_name: 'Daniel Andres', email: 'applicant@example.test', phone: '2145550100',
  city: 'Dallas', zip: '75201', status: 'pending', application_status: 'applied', account_closure_status: null,
  contractor_agreement_signed_at: '2026-12-02T06:58:00Z', identity_verified: false, id_verification_status: 'failed',
  identity_provider: 'stripe', persona_inquiry_id: null, stripe_identity_session_id: 'vs_e2e_held', stripe_verification_id: 'vs_e2e_held',
  identity_resume_token_expires_at: '2026-12-30T07:12:00Z', created_at: '2026-12-02T06:58:00Z', completed_jobs: 0, ...over,
});

// The smallest database useIdNameAction needs: profiles and activity_logs.
function memoryDb(profile) {
  const db = { profiles: [profile], activity_logs: [] };
  const from = (table) => {
    const state = { op: 'select', patch: null, filters: [] };
    const run = () => {
      const rows = db[table].filter(row => state.filters.every(f => f(row)));
      if (state.op === 'update') rows.forEach(row => Object.assign(row, state.patch));
      return { data: rows.map(r => ({ ...r })), error: null };
    };
    const chain = {
      select() { return chain; },
      update(patch) { state.op = 'update'; state.patch = patch; return chain; },
      insert(row) { db[table].push({ created_at: NOW.toISOString(), ...row }); return Promise.resolve({ error: null }); },
      eq(col, val) { state.filters.push(row => row[col] === val); return chain; },
      in(col, vals) { state.filters.push(row => vals.includes(row[col])); return chain; },
      or() { state.filters.push(row => row.identity_verified !== true); return chain; },
      maybeSingle() { const out = run(); return Promise.resolve({ data: out.data[0] || null, error: null }); },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return chain;
  };
  return { from, db };
}

const fakeStripe = { identity: { verificationSessions: { retrieve: async (id) => ({ id, status: 'verified', created: Math.floor(Date.parse('2026-12-20T01:28:00Z') / 1000), verified_outputs: { ...ID_OUTPUTS } }) } } };

function listEntry(profile, records) {
  const verdict = profile.identity_verified === true ? null : identityFollowupVerdict({
    profile,
    stage: 'held_for_review',
    holdReason: 'name_mismatch',
    followups: { count: 0, lastSentMs: null, reminders: [] },
    nowMs: NOW.getTime(),
  });
  return {
    ...profile,
    ...(verdict ? { identityStep: verdict } : {}),
    identityRecord: identityRecordVerdict(profile, records.get(profile.id) || null),
  };
}

async function openRecord(page, { profiles, records, onUpdate }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install({ time: NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (url.pathname === '/api/owner/live-ops') return json(route, { businessDate: '2026-12-23', summary: {}, alerts: [] });
    if (url.pathname === '/api/assembler/list') {
      const recordMap = await records();
      const list = profiles().map(p => listEntry(p, recordMap));
      return json(route, { assemblers: list, stats: { pending: list.filter(p => p.status === 'pending').length, idStepWaiting: list.filter(p => p.identityStep).map(p => p.id) }, services: [] });
    }
    if (url.pathname === '/api/assembler/update' && onUpdate) {
      const out = await onUpdate(JSON.parse(route.request().postData() || '{}'));
      return json(route, out.body, out.status);
    }
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.locator('a[data-view="assemblers"]').first().click();
}

function shot(page, name) {
  if (!SHOTS) return null;
  mkdirSync(SHOTS, { recursive: true });
  return page.screenshot({ path: join(SHOTS, name) });
}

test('Use the name on the ID: the exact legal name is shown first, set on confirm, and the record says the check verified it', async ({ page }) => {
  const { from, db } = memoryDb(applicant());
  const sb = { from };
  const requests = [];
  await openRecord(page, {
    profiles: () => db.profiles,
    // The record is read back from the rows the action wrote, as list.js does.
    records: () => loadIdentityRecords(sb, [HELD_ID]),
    onUpdate: async (body) => {
      requests.push(body);
      return useIdNameAction(sb, { rawProfile: { ...db.profiles[0] }, assemblerId: body.assemblerId, expectedName: body.expectedName ?? null }, {
        stripe: fakeStripe,
        restrictedStripe: null,
        now: () => NOW,
      });
    },
  });

  await page.click('#asm-tabs [data-tier="pending"]');
  await page.click(`[data-view-asm="${HELD_ID}"]`);
  const modal = page.locator('#asm-detail-modal');
  await expect(modal).toHaveClass(/open/);
  // The instruction names the button that is there.
  await expect(modal).toContainText('press Use the name on the ID: the account name becomes the legal name on the ID and the check runs again.');
  const useName = modal.locator(`[data-use-id-name="${HELD_ID}"]`);
  await expect(useName).toHaveText('Use the name on the ID');
  await expect(modal.getByRole('button', { name: 'Mark ID Verified' })).toBeVisible();

  await useName.click();
  const confirmBox = modal.locator('[data-id-name-confirm]');
  await expect(confirmBox).toBeVisible();
  await expect(confirmBox.locator('[data-id-name]')).toHaveText('Daniel Andres Rojas Pena');
  await expect(confirmBox).toContainText('Set the account name to Daniel Andres Rojas Pena, the legal name on the ID?');
  await expect(confirmBox).toContainText('On the account now: Daniel Andres');
  await expect(confirmBox).toContainText('With this name the ID check passes: the ID is marked verified and the Easer is emailed that it is verified.');
  expect(requests).toEqual([{ assemblerId: HELD_ID, action: 'use_id_name' }]);
  expect(db.profiles[0].full_name, 'the preview changes nothing').toBe('Daniel Andres');
  await shot(page, 'owner-record.png');

  await confirmBox.locator('[data-id-name-confirm-btn]').click();
  await expect(page.locator('#toast')).toContainText('The account name is now Daniel Andres Rojas Pena, and the ID is verified. The ID verified email to the Easer did not send. Review the application to approve it.');
  expect(requests[1]).toEqual({ assemblerId: HELD_ID, action: 'use_id_name', expectedName: 'Daniel Andres Rojas Pena' });
  expect(db.profiles[0]).toMatchObject({ full_name: 'Daniel Andres Rojas Pena', identity_verified: true, id_verification_status: 'verified' });
  const audit = db.activity_logs.find(r => r.event_type === 'easer_identity_name_from_id');
  expect(audit).toMatchObject({ actor_type: 'owner', actor_id: HELD_ID });

  // The record reloads from the server: the owner's re-check verified it, and
  // the age is described as it is (plain notes, nothing to chase); no button.
  await expect(page.locator('#asm-detail-name')).toHaveText('Daniel Andres Rojas Pena');
  const notes = modal.locator('[data-identity-record-note]');
  await expect(notes).toHaveText([
    'Verified on Dec 23, 2026 after the owner pressed Use the name on the ID; the ID check had held it. Account name when verified: Daniel Andres Rojas Pena.',
    IDENTITY_AGE_STRIPE_NOTE,
  ]);
  await expect(modal.locator('[data-identity-record-line]')).toHaveCount(0);
  await expect(modal.locator('[data-identity-record]')).not.toContainText('Age not confirmed');
  await expect(modal.locator('[data-use-id-name]')).toHaveCount(0);
  await expect(modal.getByRole('button', { name: 'Mark ID Verified' })).toHaveCount(0);
  await modal.locator('[data-identity-record]').scrollIntoViewIfNeeded();
  await shot(page, 'owner-record-verified.png');
});

test('A name the ID no longer reads is refused and shown again; nothing changes', async ({ page }) => {
  const profile = applicant();
  await openRecord(page, {
    profiles: () => [profile],
    records: () => new Map(),
    onUpdate: async (body) => (body.expectedName
      ? { status: 409, body: { error: 'The name on the ID reads Daniel Andres Rojas, not the name you confirmed. Nothing was changed. Confirm that name to use it.', code: 'ID_NAME_CHANGED', idName: 'Daniel Andres Rojas', currentName: 'Daniel Andres' } }
      : { status: 200, body: { ok: true, preview: true, idName: 'Daniel Andres Rojas Pena', currentName: 'Daniel Andres', nameChanges: true, confirmSentence: 'With this name the ID check passes: the ID is marked verified and the Easer is emailed that it is verified.', buttonLabel: 'Use the name on the ID' } }),
  });
  await page.click('#asm-tabs [data-tier="pending"]');
  await page.click(`[data-view-asm="${HELD_ID}"]`);
  const modal = page.locator('#asm-detail-modal');
  await modal.locator('[data-use-id-name]').click();
  await modal.locator('[data-id-name-confirm-btn]').click();
  const confirmBox = modal.locator('[data-id-name-confirm]');
  await expect(confirmBox).toContainText('The name on the ID reads Daniel Andres Rojas, not the name you confirmed. Nothing was changed.');
  await expect(confirmBox.locator('[data-id-name]')).toHaveText('Daniel Andres Rojas');
});

test('Mark ID Verified: the record says the owner marked it, not the ID check', async ({ page }) => {
  const marked = applicant({ id: MARKED_ID, full_name: 'Lee Stone', identity_verified: true, id_verification_status: 'verified', status: 'pending' });
  await openRecord(page, {
    profiles: () => [marked],
    records: () => new Map([[MARKED_ID, { held: { reason: 'name_mismatch' }, verification: { kind: 'owner', at: '2026-12-23T19:00:00Z', ageConfirmed: false, heldReason: 'name_mismatch' } }]]),
  });
  await page.click('#asm-tabs [data-tier="pending"]');
  await page.click(`[data-view-asm="${MARKED_ID}"]`);
  const lines = page.locator('#asm-detail-modal [data-identity-record-line]');
  await expect(lines).toHaveText([
    `Marked verified by the owner on Dec 23, 2026 (Mark ID Verified), not by the ID check. ${IDENTITY_OVERRIDE_SKIPS}`,
    'The ID check had held it. The name on the ID does not match the account name.',
  ]);
  await expect(page.locator('#asm-detail-modal [data-identity-record]')).not.toContainText('age was not confirmed');
});
