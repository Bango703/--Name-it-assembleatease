// The owner's Communications screen (owner, 2026-12-24: "create engagement to
// keep customer who already got service done, should not be silent").
//
// Every /api/owner/engagement answer here comes from the real handler over the
// in-memory database in tests/e2e/fixtures/engagement-db.mjs. So the page
// renders the server's verdicts: the programs and their modes, the run figures
// and the rows they count, the preview decision and the exact email, the copy
// check's sentence, and the migration instruction.
// Invented people only. No request leaves this machine; no email is sent.
import { test, expect } from '@playwright/test';
import { engagementServer, shadowRun, ENGAGEMENT_NOW } from './fixtures/engagement-db.mjs';

async function openPanel(page, srv, viewport = { width: 1440, height: 900 }) {
  await page.setViewportSize(viewport);
  await page.clock.install({ time: ENGAGEMENT_NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  const posts = [];
  await page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const reply = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/api/owner/session') return reply({ token: 'e2e-session' });
    if (url.pathname === '/api/owner/engagement') {
      const body = req.method() === 'POST' ? JSON.parse(req.postData() || '{}') : undefined;
      if (body) posts.push(body);
      const out = await srv.answer(req.method(), body, Object.fromEntries(url.searchParams));
      return reply(out.body, out.status);
    }
    if (url.pathname === '/api/booking/list') return reply({ bookings: [], count: 0 });
    return reply({});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.click('.sidebar-nav [data-view="communications"]');
  await expect(page.locator('.topbar-title')).toHaveText('Communications');
  return posts;
}

const view = page => page.locator('#communications-view');
const program = (page, key) => page.locator(`#communications-view [data-program="${key}"]`);

test('Programs: every program with its mode, the switch state, and last-run figures that open the rows they count', async ({ page }) => {
  const srv = engagementServer({ modes: { customer_seasonal: 'shadow' }, tables: { engagement_runs: [shadowRun()] } });
  await openPanel(page, srv);
  // The master switch is off: the server's sentence, once.
  await expect(view(page).locator('[data-master-switch]')).toContainText('ENGAGEMENT_EMAILS_ENABLED');
  await expect(view(page).locator('[data-comms-migration]')).toHaveCount(0);
  await expect(view(page).locator('.comms-program')).toHaveCount(4);
  const seasonal = program(page, 'customer_seasonal');
  await expect(seasonal.locator('[data-mode-pill]')).toHaveText('Shadow');
  await expect(seasonal.locator('[data-comms-mode="shadow"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(seasonal.locator('[data-next-send]')).toContainText('Nothing runs while ENGAGEMENT_EMAILS_ENABLED is not true');
  await expect(seasonal.locator('[data-run-info]')).toContainText('Spring outdoor projects');
  // Each figure is the length of its list, and opens exactly those rows.
  for (const [key, n] of [['eligible', 2], ['wouldSend', 2], ['skip:recent_job', 1]]) {
    const count = seasonal.locator(`[data-count="${key}"]`);
    await expect(count).toHaveText(String(n));
    await seasonal.locator(`[data-list="${key}"]`).click();
    const open = seasonal.locator(`[data-open-list="${key}"]`);
    await expect(open.locator('tr[data-row]')).toHaveCount(n);
  }
  await expect(seasonal.locator('[data-open-list="skip:recent_job"]')).toContainText('Dana Whitfield');
  await expect(seasonal.locator('[data-skipped]')).toContainText('1 Job completed in the last 7 days');
  // The caps come from the server, in one sentence.
  await expect(view(page).locator('[data-caps]')).toContainText('at most one per 14 days');
  // The summary cards are lists too: Not built yet opens the rows it counts.
  const notBuilt = view(page).locator('[data-kpi="notbuilt"] .kpi-value');
  const n = Number(await notBuilt.textContent());
  expect(n).toBeGreaterThan(0);
  await view(page).locator('[data-kpi="notbuilt"]').click();
  await expect(view(page).locator('#comms-kpi-list tr[data-row]')).toHaveCount(n);
  // Nothing went out.
  expect(srv.sent).toHaveLength(0);
});

test('Live asks first; the server saves the mode and says what happens next', async ({ page }) => {
  const srv = engagementServer();
  const posts = await openPanel(page, srv);
  const seasonal = program(page, 'customer_seasonal');
  await expect(seasonal.locator('[data-mode-pill]')).toHaveText('Off');
  await seasonal.locator('[data-comms-mode="live"]').click();
  const confirm = seasonal.locator('[data-confirm]');
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('Switch "Seasonal notes" to Live? Real customers get it at the daily run.');
  expect(posts.filter(p => p.action === 'set_mode')).toHaveLength(0);
  // Cancel leaves it off.
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(seasonal.locator('[data-confirm]')).toHaveCount(0);
  expect(srv.db.db.engagement_programs.find(p => p.key === 'customer_seasonal').mode).toBe('off');
  // Confirm: saved, and the message is the server's.
  await seasonal.locator('[data-comms-mode="live"]').click();
  await seasonal.locator('[data-comms-mode-confirm]').click();
  await expect(seasonal.locator('[data-message]')).toHaveText('Saved as Live. Nothing sends until ENGAGEMENT_EMAILS_ENABLED is true.');
  await expect(seasonal.locator('[data-mode-pill]')).toHaveText('Live');
  expect(srv.db.db.engagement_programs.find(p => p.key === 'customer_seasonal').mode).toBe('live');
  expect(posts.filter(p => p.action === 'set_mode')).toEqual([{ action: 'set_mode', program: 'customer_seasonal', mode: 'live' }]);
  // Shadow sends nothing, so it needs no confirmation.
  const care = program(page, 'customer_care_check_in');
  await care.locator('[data-comms-mode="shadow"]').click();
  await expect(care.locator('[data-message]')).toHaveText('Saved as Shadow. The next run lists who would get it and sends nothing.');
  // Pause and resume.
  await seasonal.locator('[data-comms-pause]').click();
  await expect(seasonal.locator('[data-paused-pill]')).toHaveText('Paused');
  expect(srv.db.db.engagement_programs.find(p => p.key === 'customer_seasonal').settings.paused).toBe(true);
  expect(srv.sent).toHaveLength(0);
});

test('Calendar: the next 90 days of customer notes; skip one year and put it back', async ({ page }) => {
  const srv = engagementServer();
  await openPanel(page, srv);
  await view(page).locator('[data-comms-tab="calendar"]').click();
  const notes = view(page).locator('[data-cal-notes] > li');
  const count = await view(page).locator('[data-kpi="notes"] .kpi-value').textContent();
  await expect(notes).toHaveCount(Number(count));
  const spring = view(page).locator('[data-cal="note:spring_outdoor|2027"]');
  await expect(spring).toContainText('Spring outdoor projects');
  await expect(spring).toContainText('First Tuesday of March.');
  await spring.getByRole('button', { name: 'Skip in 2027' }).click();
  await expect(spring.locator('[data-skipped-pill]')).toHaveText('Skipped in 2027');
  await expect(spring.locator('[data-cal-message]')).toHaveText('Skipped for 2027.');
  expect(srv.db.db.engagement_calendar_overrides).toHaveLength(1);
  await spring.getByRole('button', { name: 'Send as planned' }).click();
  await expect(spring.locator('[data-skipped-pill]')).toHaveCount(0);
  expect(srv.db.db.engagement_calendar_overrides).toHaveLength(0);
  // A move outside the allowed window is refused with the server's reason.
  const move = view(page).locator('[data-cal="note:move_in_season|2027"]');
  await move.getByRole('button', { name: 'Move date' }).click();
  await move.locator('input[name="date"]').evaluate(input => { input.removeAttribute('max'); input.value = '2027-08-30'; });
  await move.getByRole('button', { name: 'Save date' }).click();
  await expect(move.locator('[data-cal-message]')).toContainText('Choose a date within 45 days of 2027-05-04.');
});

test('Preview: a real past customer from the server list, the exact email in a sandboxed frame, or the reason they are skipped; the test copy goes to the owner only', async ({ page }) => {
  const srv = engagementServer();
  const posts = await openPanel(page, srv);
  await view(page).locator('[data-comms-tab="preview"]').click();
  await page.selectOption('#comms-pv-program', 'customer_seasonal');
  // The list is the server's: past customers, newest job first.
  await expect(view(page).locator('[data-pv-count]')).toContainText('3 customers to choose from.');
  const options = await page.locator('#comms-pv-email option').allTextContents();
  expect(options[0]).toBe('First person it goes to today');
  expect(options.slice(1).map(o => o.split(' (')[0])).toEqual(['Dana Whitfield', 'Priya Natarajan', 'Elena Vasquez']);

  await page.selectOption('#comms-pv-email', 'priya.natarajan@inbox.test');
  await expect(view(page).locator('[data-decision="send"]')).toHaveText('Priya Natarajan would get this email today.');
  await expect(view(page).locator('[data-pv-subject]')).toHaveText('Backyard projects for spring');
  await expect(view(page).locator('[data-pv-note]')).toContainText('Links in this preview are switched off.');
  const frame = page.locator('#comms-preview-frame');
  await expect(frame).toHaveAttribute('sandbox', '');
  const email = page.frameLocator('#comms-preview-frame');
  await expect(email.locator('body')).toContainText('Hi Priya,');
  await expect(email.locator('body')).toContainText('The AssembleAtEase Team');
  const html = await frame.getAttribute('srcdoc') || await frame.evaluate(f => f.srcdoc);
  expect(html).toContain('t=preview');
  expect(html).not.toMatch(/t=[0-9a-f]{32}/);
  // Phone width.
  await view(page).locator('[data-frame-width="390"]').click();
  await expect(frame).toHaveAttribute('style', /width:\s*390px/);

  // A customer who would be skipped: the server's reason, and still the email.
  await page.selectOption('#comms-pv-email', 'dana.whitfield@inbox.test');
  await expect(view(page).locator('[data-decision="skip"]')).toHaveText('Dana Whitfield would not get it: Job completed in the last 7 days.');
  await expect(view(page).locator('[data-decision="skip"]')).toHaveAttribute('data-skip-reason', 'recent_job');

  // Another note, by the server's choices.
  await page.selectOption('#comms-pv-email', 'priya.natarajan@inbox.test');
  await page.selectOption('#comms-pv-choice', 'gift_assembly');
  await expect(view(page).locator('[data-pv-subject]')).toHaveText('Gifts assembled before the big day');
  await expect(view(page).locator('[data-decision="skip"]')).toContainText('Not due today');

  // The test copy: the owner's address only, [TEST], no send or run row.
  await view(page).getByRole('button', { name: 'Send test to me' }).click();
  await expect(view(page).locator('[data-pv-test-message]')).toHaveText("Test copy sent to service@assembleatease.com, with Priya Natarajan's details.");
  expect(srv.sent).toHaveLength(1);
  expect(srv.sent[0].to).toBe('service@assembleatease.com');
  expect(srv.sent[0].subject).toBe('[TEST] Gifts assembled before the big day');
  expect(srv.sent[0].meta.notificationType).toBe('customer_engagement_test');
  expect(srv.db.db.engagement_sends).toHaveLength(0);
  expect(srv.db.db.engagement_runs).toHaveLength(0);
  expect(posts.find(p => p.action === 'test')).toEqual({ action: 'test', program: 'customer_seasonal', email: 'priya.natarajan@inbox.test', noteKey: 'gift_assembly' });
});

test('A failed test copy shows the server reason', async ({ page }) => {
  const srv = engagementServer({ sendReply: () => ({ ok: false, error: 'Email provider is not configured.' }) });
  await openPanel(page, srv);
  await view(page).locator('[data-comms-tab="preview"]').click();
  await expect(view(page).locator('[data-pv-subject]')).not.toBeEmpty();
  await view(page).getByRole('button', { name: 'Send test to me' }).click();
  await expect(view(page).locator('[data-pv-test-message]')).toHaveText('The test copy was not sent: Email provider is not configured.');
});

test('Edit text: the live check shows the email or the exact refusal; a refused save keeps nothing; a good save is a new version that can be undone', async ({ page }) => {
  const srv = engagementServer();
  const posts = await openPanel(page, srv);
  await view(page).locator('[data-comms-tab="text"]').click();
  await page.selectOption('#comms-tx-program', 'customer_win_back');
  await expect(page.locator('#comms-tx-block')).toHaveValue('intro:90');
  // The current text, built for an invented sample, before any typing.
  await expect(view(page).locator('[data-tx-ok]')).toHaveText('The copy checks pass.');
  await expect(view(page).locator('[data-tx-source]')).toContainText('Default text.');
  await expect(page.frameLocator('#comms-text-frame').locator('body')).toContainText('Hi Alex,');

  // A sentence that explains the rule: the live check refuses it, word for word.
  await page.fill('#comms-tx-body', 'We check in so that you remember us. Book any time.');
  const sentence = 'Say the fact without the reason. Remove "so that" from: "We check in so that you remember us."';
  await expect(view(page).locator('[data-tx-problems] li[data-problem-rule="explains_rule"]')).toHaveText(sentence);
  // Saving anyway: the server's 422 sentence, nothing stored.
  await view(page).locator('[data-tx-save]').click();
  await expect(view(page).locator('[data-tx-message]')).toContainText(sentence);
  expect(srv.db.db.engagement_content_blocks).toHaveLength(0);
  expect(posts.filter(p => p.action === 'preview_block').length).toBeGreaterThan(0);

  // A good change: saved as version 1, used by the preview, and undone.
  await page.fill('#comms-tx-body', 'It has been a while since your last service. Here are a few projects for this season, at set prices.');
  await expect(view(page).locator('[data-tx-ok]')).toBeVisible();
  await expect(page.frameLocator('#comms-text-frame').locator('body')).toContainText('It has been a while since your last service.');
  await view(page).locator('[data-tx-save]').click();
  await expect(view(page).locator('[data-tx-message]')).toHaveText('Saved as version 1. The next email uses it.');
  expect(srv.db.db.engagement_content_blocks).toHaveLength(1);
  await expect(view(page).locator('[data-tx-source]')).toContainText('Saved version 1.');
  await expect(view(page).locator('#comms-tx-versions tr[data-version="1"]')).toContainText('In use');
  const save = posts.find(p => p.action === 'save_block');
  expect(save.baseVersion).toBe(0);
  await view(page).locator('[data-tx-undo]').click();
  await expect(view(page).locator('[data-tx-message]')).toHaveText('Version 1 retired. The email now uses the text before it.');
  await expect(view(page).locator('[data-tx-source]')).toContainText('Default text.');
  await expect(view(page).locator('#comms-tx-versions tr[data-version="1"]')).toContainText('Retired');
  expect(srv.sent).toHaveLength(0);
});

test('Without migration 147: the instruction once, writes refused before they are tried, preview still works', async ({ page }) => {
  const srv = engagementServer({ migrated: false });
  const posts = await openPanel(page, srv);
  const instruction = view(page).locator('#comms-notes [data-comms-migration]');
  await expect(instruction).toHaveText(/need database migration 147\. Run api\/migrations\/147_engagement_email_program\.sql/);
  const seasonal = program(page, 'customer_seasonal');
  await expect(seasonal.locator('[data-comms-mode="live"]')).toBeDisabled();
  await expect(seasonal.locator('[data-refusal]')).toContainText('migration 147');
  await expect(seasonal.locator('[data-no-run]')).toHaveText('Runs are recorded after migration 147.');
  await expect(view(page).locator('[data-kpi="optouts"] .kpi-value')).toHaveText('–');
  // History says the same.
  await view(page).locator('[data-comms-tab="history"]').click();
  await expect(view(page).locator('.comms-hs [data-comms-migration]')).toContainText('migration 147');
  // Calendar writes are refused with the reason shown.
  await view(page).locator('[data-comms-tab="calendar"]').click();
  await expect(view(page).locator('[data-cal="note:spring_outdoor|2027"] [data-cal-skip]')).toBeDisabled();
  // The editor previews but cannot save, and says why.
  await view(page).locator('[data-comms-tab="text"]').click();
  await page.selectOption('#comms-tx-program', 'customer_seasonal');
  await expect(view(page).locator('[data-tx-save]')).toBeDisabled();
  await expect(view(page).locator('.comms-tx [data-refusal]')).toContainText('migration 147');
  await expect(view(page).locator('[data-tx-ok]')).toBeVisible();
  // Preview works with the default text.
  await view(page).locator('[data-comms-tab="preview"]').click();
  await page.selectOption('#comms-pv-program', 'customer_seasonal');
  await page.selectOption('#comms-pv-email', 'priya.natarajan@inbox.test');
  await expect(view(page).locator('[data-pv-note]')).toContainText('Migration 147 is not applied: this uses the default text.');
  await expect(page.frameLocator('#comms-preview-frame').locator('body')).toContainText('Hi Priya,');
  expect(posts.filter(p => ['set_mode', 'pause', 'save_block', 'calendar_override', 'calendar_clear'].includes(p.action))).toHaveLength(0);
});

test('History: each result is the list it counts; a run opens into its rows', async ({ page }) => {
  const now = ENGAGEMENT_NOW;
  const ago = d => new Date(now.getTime() - d * 86400000).toISOString();
  const rebook = { id: '00000000-0000-4000-8000-000000009999', ref: 'AAE-E2EREBOOK', status: 'confirmed', payment_status: 'authorized', customer_email: 'priya.natarajan@inbox.test',
    customer_name: 'Priya Natarajan', created_at: ago(0.5), completed_at: null, is_test_booking: false };
  const srv = engagementServer({
    tables: {
      engagement_runs: [{ ...shadowRun(), mode: 'live', detail: { ...shadowRun().detail, sent: shadowRun().detail.wouldSend, wouldSend: [] }, sent: 2 }],
      engagement_sends: [
        { id: 's1', program_key: 'customer_seasonal', period_key: 'spring_outdoor:2027', email: 'priya.natarajan@inbox.test', status: 'sent', category: 'customer_updates', sent_at: ago(1) },
        { id: 's2', program_key: 'customer_seasonal', period_key: 'spring_outdoor:2027', email: 'elena.vasquez@inbox.test', status: 'sent', category: 'customer_updates', sent_at: ago(1) },
      ],
      notification_log: [
        { id: 'n1', channel: 'email', notification_type: 'customer_seasonal', recipient_email: 'priya.natarajan@inbox.test', status: 'delivered', sent_at: ago(1), clicked_at: ago(1) },
        { id: 'n2', channel: 'email', notification_type: 'customer_seasonal', recipient_email: 'elena.vasquez@inbox.test', status: 'bounced', sent_at: ago(1) },
      ],
    },
  });
  srv.db.db.bookings.push(rebook);
  await openPanel(page, srv);
  await view(page).locator('[data-comms-tab="history"]').click();
  await page.selectOption('#comms-hs-program', 'customer_seasonal');
  const figures = view(page).locator('[data-hs-figures]');
  for (const [key, n] of [['sent', 2], ['delivered', 1], ['bounced', 1], ['clicked', 1], ['bookingsWithin14Days', 1]]) {
    await expect(figures.locator(`[data-count="${key}"]`)).toHaveText(String(n));
    await figures.locator(`[data-list="${key}"]`).click();
    await expect(view(page).locator(`.comms-hs [data-open-list="${key}"] tr[data-row]`)).toHaveCount(n);
  }
  await expect(view(page).locator('.comms-hs [data-open-list="bookingsWithin14Days"]')).toContainText('AAE-E2EREBOOK');
  await expect(view(page).locator('[data-hs-basis]')).toContainText('A match, not proof the email caused the booking.');
  // The run opens into the rows behind its figures.
  await view(page).locator('[data-hs-run="2027-03-01|live"]').click();
  const run = view(page).locator('[data-run-open]');
  await expect(run.locator('[data-count="sent"]')).toHaveText('2');
  await run.locator('[data-list="sent"]').click();
  await expect(run.locator('[data-open-list="sent"] tr[data-row]')).toHaveCount(2);
  await expect(view(page).locator('.comms-hs table').last().locator('tbody tr')).toHaveCount(2);
});

test('Fits a 1280 window and a narrow one without sideways scroll', async ({ page }) => {
  const srv = engagementServer({ modes: { customer_seasonal: 'shadow' }, tables: { engagement_runs: [shadowRun()] } });
  await openPanel(page, srv, { width: 1280, height: 800 });
  for (const tab of ['programs', 'calendar', 'preview', 'text', 'history']) {
    await view(page).locator(`[data-comms-tab="${tab}"]`).click();
    await page.waitForTimeout(150);
    const overflow = await page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
    expect(overflow, `${tab} at 1280`).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await view(page).locator('[data-comms-tab="programs"]').click();
  const narrow = await page.evaluate(() => document.scrollingElement.scrollWidth - window.innerWidth);
  expect(narrow).toBeLessThanOrEqual(1);
});
