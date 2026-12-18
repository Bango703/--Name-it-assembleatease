// Blocking a sender from the owner console (owner, 2026-12-17: "i need to block
// this email from sending any case or recieving any information"). In a real
// browser:
//   - a case with a customer email offers Block sender; the choices are the
//     server's (the domain choice only when the server offers it), the confirm
//     is inline, and the post carries exactly the chosen target and the case;
//   - the result shows the server's closed cases and warnings;
//   - Blocked senders lists the server's rows, says when the list could not be
//     read instead of showing it empty, and unblocks with an inline confirm;
//   - no browser dialog is ever opened, and the page does not scroll.
import { test, expect } from '@playwright/test';

const CASE_ID = 'c0000000-0000-4000-8000-000000000001';
const GMAIL_CASE_ID = 'c0000000-0000-4000-8000-000000000002';
const BLOCK_ID = 'b0000000-0000-4000-8000-000000000001';
const caseRow = (id, email, ref) => ({
  id, ref, case_ref: ref, status: 'open', statusLabel: 'Open', severity: 'normal', type: 'support', typeLabel: 'Support Request',
  subject: 'AI phone answering', description: 'Never miss a call again.', source: 'contact_form', updatedAt: '2026-12-17T15:00:00Z',
  customer: { name: 'Joseph Barnes', email }, booking: null, availableActions: [{ action: 'close', label: 'Close', requiresConfirmation: true }],
});
const CASES = [caseRow(CASE_ID, 'joseph@automaxrevenue.com', 'AAE-CS-MXDYHBZO-CA41BAC7'), caseRow(GMAIL_CASE_ID, 'someone@gmail.com', 'AAE-CS-GMAIL')];

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openCases(page, server) {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.clock.install({ time: new Date('2026-12-17T16:00:00Z') });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (url.pathname === '/api/owner/cases') {
      const caseId = url.searchParams.get('caseId');
      if (caseId) return json(route, { case: CASES.find(c => c.id === caseId), events: [] });
      return json(route, { summary: {}, views: {}, resolution: null, hiddenTestCases: 0, cases: CASES });
    }
    if (url.pathname === '/api/owner/contact-blocks') return server(route, url);
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.locator('a[data-view="cases"]').first().click();
  await expect(page.locator('.topbar-title')).toHaveText('Cases');
}

test('block a sender from the case: server choices, inline confirm, the server result', async ({ page }) => {
  let dialogs = 0;
  page.on('dialog', d => { dialogs += 1; d.dismiss(); });
  const posts = [];
  await openCases(page, async (route, url) => {
    const method = route.request().method();
    if (method === 'GET') {
      const target = url.searchParams.get('target');
      if (target === 'someone@gmail.com') {
        return json(route, { blocks: [], attemptsKnown: true, target: { email: target, blockedBy: null,
          options: { email: { kind: 'email', value: target }, domain: null, refusal: null, domainRefusal: 'gmail.com is a shared email provider. Block the single address instead.' }, impact: { email: [] } } });
      }
      return json(route, { blocks: [], attemptsKnown: true, target: { email: target, blockedBy: null,
        options: { email: { kind: 'email', value: target }, domain: { kind: 'domain', value: 'automaxrevenue.com' }, refusal: null, domainRefusal: null },
        impact: { email: ['This address has 2 bookings; booking emails to it will stop.'], domain: ['This domain has 3 bookings; booking emails to it will stop.'] } } });
    }
    if (method === 'POST') {
      posts.push(route.request().postDataJSON());
      return json(route, { ok: true, block: { id: BLOCK_ID, kind: 'domain', value: 'automaxrevenue.com' },
        closedCases: ['AAE-CS-MXDYHBZO-CA41BAC7'], warnings: [] });
    }
    return json(route, {});
  });

  await page.locator(`#cases-list [data-case-id="${CASE_ID}"]`).click();
  const section = page.locator('#cases-block-sender');
  await section.locator('[data-block-sender-open]').click();
  await expect(section.locator('#cases-block-sentence')).toHaveText('No new cases or email from joseph@automaxrevenue.com. Their open contact-form cases close.');
  // The booking impact is stated BEFORE Block is clicked, and follows the choice.
  await expect(section.locator('#cases-block-impact')).toHaveText('This address has 2 bookings; booking emails to it will stop.');
  expect(posts).toEqual([]);
  await expect(section.getByLabel('Just this address')).toBeChecked();
  await section.getByLabel('The whole domain automaxrevenue.com').check();
  await expect(section.locator('#cases-block-sentence')).toHaveText('No new cases or email from anyone at automaxrevenue.com. Their open contact-form cases close.');
  await expect(section.locator('#cases-block-impact')).toHaveText('This domain has 3 bookings; booking emails to it will stop.');
  await section.locator('#cases-block-reason').fill('AI phone pitch, six times');
  await section.locator('[data-block-confirm]').click();
  await expect(page.locator('#cases-block-status')).toHaveText('Blocked automaxrevenue.com. Closed AAE-CS-MXDYHBZO-CA41BAC7.');
  expect(posts).toEqual([{ target: 'automaxrevenue.com', reason: 'AI phone pitch, six times', caseId: CASE_ID }]);

  // A shared provider: the server offers no domain choice, and says why.
  await page.locator(`#cases-list [data-case-id="${GMAIL_CASE_ID}"]`).click();
  await page.locator('#cases-block-sender [data-block-sender-open]').click();
  await expect(page.locator('#cases-block-sender').getByLabel('Just this address')).toBeVisible();
  await expect(page.locator('#cases-block-sender').getByText('The whole domain')).toHaveCount(0);
  await expect(page.locator('#cases-block-sender')).toContainText('gmail.com is a shared email provider.');
  await page.locator('#cases-block-sender [data-block-cancel]').click();
  await expect(page.locator('#cases-block-sender [data-block-sender-open]')).toBeVisible();

  const sizes = await page.evaluate(() => ({ h: document.scrollingElement.scrollHeight, vh: innerHeight }));
  expect(sizes.h).toBeLessThanOrEqual(sizes.vh + 1);
  expect(dialogs).toBe(0);
});

test('a refused block shows the server reason and keeps the confirm open', async ({ page }) => {
  await openCases(page, async (route, url) => {
    if (route.request().method() === 'GET') {
      const target = url.searchParams.get('target');
      return json(route, { blocks: [], attemptsKnown: true, target: { email: target, blockedBy: null,
        options: { email: { kind: 'email', value: target }, domain: null, refusal: null, domainRefusal: null } } });
    }
    return json(route, { error: 'Run migration 140 in Supabase first.', setupNeeded: true }, 503);
  });
  await page.locator(`#cases-list [data-case-id="${CASE_ID}"]`).click();
  await page.locator('#cases-block-sender [data-block-sender-open]').click();
  await page.locator('#cases-block-sender [data-block-confirm]').click();
  await expect(page.locator('#cases-block-status')).toHaveText('Not blocked: Run migration 140 in Supabase first.');
  await expect(page.locator('#cases-block-sender [data-block-confirm]')).toBeEnabled();
});

test('Blocked senders: the server list, unknown never empty, inline unblock', async ({ page }) => {
  let dialogs = 0;
  page.on('dialog', d => { dialogs += 1; d.dismiss(); });
  let failList = true;
  const deletes = [];
  let rows = [{ id: BLOCK_ID, kind: 'email', value: 'joseph@automaxrevenue.com', reason: 'AI <b>pitch</b>', createdAt: '2026-12-17T15:00:00Z',
    sourceCaseRef: 'AAE-CS-MXDYHBZO-CA41BAC7', attempts: 3, lastAttemptAt: '2026-12-17T15:30:00Z' }];
  await openCases(page, async (route) => {
    const method = route.request().method();
    if (method === 'GET') {
      if (failList) return json(route, { error: 'The block list could not be read or saved just now. Nothing else was changed. Try again.' }, 500);
      return json(route, { blocks: rows, attemptsKnown: true });
    }
    if (method === 'DELETE') {
      deletes.push(route.request().postDataJSON());
      rows = [];
      return json(route, { ok: true, removed: { id: BLOCK_ID, kind: 'email', value: 'joseph@automaxrevenue.com' } });
    }
    return json(route, {});
  });

  await expect(page.locator('#cases-blocked-senders')).toBeEmpty();
  await page.getByRole('button', { name: 'Blocked senders' }).click();
  const host = page.locator('#cases-blocked-senders');
  await expect(host).toContainText('The block list could not be read');
  await expect(host).not.toContainText('No blocked senders');

  failList = false;
  await host.locator('[data-blocks-retry]').click();
  await expect(host.locator('.cases-blocks-head')).toContainText('Blocked senders (1)');
  const row = host.locator('tbody tr');
  await expect(row).toContainText('joseph@automaxrevenue.com');
  await expect(row).toContainText('From AAE-CS-MXDYHBZO-CA41BAC7');
  await expect(row).toContainText('AI <b>pitch</b>');
  await expect(row.locator('td').nth(3)).toHaveText('3');

  await row.locator('[data-unblock-ask]').click();
  await expect(host).toContainText('Unblock joseph@automaxrevenue.com? Their forms open cases and email reaches them again.');
  await host.locator(`[data-unblock-confirm="${BLOCK_ID}"]`).click();
  await expect(host).toContainText('Unblocked joseph@automaxrevenue.com.');
  await expect(host).toContainText('No blocked senders.');
  expect(deletes).toEqual([{ id: BLOCK_ID }]);

  await host.locator('[data-blocks-close]').click();
  await expect(host).toBeEmpty();
  const sizes = await page.evaluate(() => ({ h: document.scrollingElement.scrollHeight, vh: innerHeight }));
  expect(sizes.h).toBeLessThanOrEqual(sizes.vh + 1);
  expect(dialogs).toBe(0);
});
