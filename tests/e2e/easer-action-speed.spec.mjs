// The Easer's job page answers a tap as soon as the server has saved it
// (owner, 2026-12-18). On a phone, in a real browser, the real
// /assembler/my-assignments page:
//   - On my way closes the job window and says "On the way. Saved." while the
//     job list is still reloading; the card catches up when the list returns;
//   - a status the server refuses keeps the window open with the server's own
//     reason, never "Connection problem";
//   - Enter pressed twice sends one message, and the box clears with the sent
//     line before the conversation finishes reloading;
//   - the customer's photos load once when the job opens, not again per send.
// Sign-in is a local stand-in for Supabase and /api/* is answered here, with
// the contracts of api/booking/my-assignments.js, api/booking/easer-status.js,
// api/booking/message.js and api/booking/customer-photos.js.
import { test, expect, devices } from '@playwright/test';

const { defaultBrowserType, ...iphone } = devices['iPhone 13'];
test.use(iphone);
const EASER_ID = 'e0000000-0000-4000-8000-000000000001';
const BOOKING_ID = 'b0000000-0000-4000-8000-0000000000a1';
const CUSTOMER_THREAD_SENT = 'Sent to the customer. Their reply comes back here.';

// Stand-in for the Supabase browser client: a signed-in Easer.
const SUPABASE_STUB = `
window.supabase = { createClient: function () {
  var session = { access_token: 'e2e-token', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: '${EASER_ID}' } };
  var profile = { id: '${EASER_ID}', role: 'assembler', full_name: 'Alex Example', status: 'active', tier: 'starter', identity_verified: true };
  function query() { var q = { select: function () { return q; }, eq: function () { return q; }, single: async function () { return { data: profile, error: null }; }, maybeSingle: async function () { return { data: profile, error: null }; } }; return q; }
  return {
    auth: {
      getSession: async function () { return { data: { session: session }, error: null }; },
      refreshSession: async function () { return { data: { session: session }, error: null }; },
      onAuthStateChange: function () { return { data: { subscription: { unsubscribe: function () {} } } }; },
      signOut: async function () { return { error: null }; },
    },
    from: function () { return query(); },
  };
} };`;

// The appointment gate the server sends per stage (my-assignments.js): open.
const OPEN_GATE = { allowed: true, code: null, earliestAt: null, earlyWindowMinutes: 120 };

// A confirmed job this Easer accepted, before they have left for it.
function acceptedJob(over = {}) {
  return {
    id: BOOKING_ID, ref: 'AAE-SPEED-E2E', service: 'Furniture Assembly',
    customer_name: 'Dana R.', customer_phone: null, customer_email: null,
    date: '2026-12-19', time: '10:00 AM - 12:00 PM',
    address: '1100 Congress Ave, Austin, TX 78701',
    details: 'Boxes are in the garage.',
    status: 'confirmed', assembler_id: EASER_ID, assembler_name: 'Alex Example',
    assigned_at: '2026-12-17T15:40:00Z', assembler_accepted_at: '2026-12-17T16:00:00Z',
    en_route_at: null, checked_in_at: null, job_started_at: null, completed_at: null,
    return_visit_required: false, assignment_token: null,
    assembler_due: 8400, _pay_estimate_lo: 8400, _pay_estimate_hi: 8400,
    _booking_items: [{ label: 'Furniture Assembly', items: [{ name: 'Dresser', quantity: 1, isAddOn: false, addOnName: null, subgroup: null }] }],
    _completion_photo_count_known: false,
    _contact_release: { released: true, code: 'released', releasesAt: '2026-12-18T16:00:00Z', leadHours: 24 },
    _private_call: true,
    _can_self_drop: true,
    _stage_availability: { en_route: OPEN_GATE, arrived: OPEN_GATE, in_progress: OPEN_GATE },
    ...over,
  };
}

function customerMessage() {
  return {
    id: 'm1', booking_id: BOOKING_ID, sender: 'customer', recipient_type: 'assembler',
    sender_user_id: null, recipient_user_id: EASER_ID, body: 'Gate code is 4412.',
    created_at: '2026-12-18T14:00:00Z', read_at: null, thread: 'customer',
  };
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

// Answers every request the page makes. Knobs:
//   statusReply      { status, body } for POST /api/booking/easer-status
//   holdListReload   ms to hold each job-list GET that follows a status tap
//   holdMessagePost  POST /api/booking/message waits for state.releaseMessagePost()
//   holdThreadReload ms to hold each conversation GET after the first
async function openJobsPage(page, knobs = {}) {
  const state = {
    job: acceptedJob(),
    messages: [customerMessage()],
    assignmentGets: 0,
    statusTapped: false,
    listReloadRequested: false,
    listReloadReturned: false,
    statusPosts: [],
    messagePosts: [],
    threadGets: 0,
    threadReloadReturned: false,
    photoGets: [],
  };
  const messagePostReleased = new Promise(resolve => { state.releaseMessagePost = resolve; });
  await page.addInitScript(SUPABASE_STUB);
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (path === '/api/assembler/readiness') return json({ readiness: { agreementCurrent: true, codeOfConductAccepted: true } });
    if (path === '/api/assembler/earnings') return json({ earnings: [], tips: null });
    if (path === '/api/assembler/reliability') return json({ strikes: 0, paused: false, windowDays: 30, pauseAtStrikes: 3 });
    if (path === '/api/assembler/price-requests') return json({ enabled: true, requests: [] });
    if (path === '/api/assembler/required-actions') return json({ actions: [] });
    if (path === '/api/assembler/notifications') return json({ notifications: [], unreadCount: 0 });

    if (path === '/api/booking/my-assignments') {
      state.assignmentGets += 1;
      const afterTap = state.statusTapped;
      if (afterTap) {
        state.listReloadRequested = true;
        if (knobs.holdListReload) await delay(knobs.holdListReload);
        state.listReloadReturned = true;
      }
      return json({
        bookings: [state.job],
        app: { iphoneBrowser: false, offersInApp: false },
        access: { agreementCurrent: true, newOffersAllowed: true },
      });
    }

    if (path === '/api/booking/easer-status' && req.method() === 'POST') {
      expect(req.headers().authorization).toBe('Bearer e2e-token');
      const body = JSON.parse(req.postData() || '{}');
      state.statusPosts.push(body);
      const reply = knobs.statusReply || { status: 200, body: { ok: true, stage: 'en_route', label: 'On the way' } };
      if (reply.status === 200) {
        state.job = { ...state.job, status: 'en_route', en_route_at: '2026-12-19T15:05:00Z' };
        state.statusTapped = true;
      }
      return json(reply.body, reply.status);
    }

    if (path === '/api/booking/message' && req.method() === 'GET') {
      expect(url.searchParams.get('bookingId')).toBe(BOOKING_ID);
      state.threadGets += 1;
      const reload = state.threadGets > 1;
      if (reload) {
        if (knobs.holdThreadReload) await delay(knobs.holdThreadReload);
        state.threadReloadReturned = true;
      }
      return json({ messages: state.messages, markedRead: 0, unreadRemaining: 0, readError: null });
    }

    if (path === '/api/booking/message' && req.method() === 'POST') {
      expect(req.headers().authorization).toBe('Bearer e2e-token');
      const body = JSON.parse(req.postData() || '{}');
      state.messagePosts.push(body);
      if (knobs.holdMessagePost) await messagePostReleased;
      const id = 'm' + (state.messages.length + 1);
      state.messages = [...state.messages, {
        id, booking_id: BOOKING_ID, sender: 'assembler', recipient_type: 'customer',
        sender_user_id: EASER_ID, recipient_user_id: null, body: body.body,
        created_at: '2026-12-18T14:05:00Z', read_at: null, thread: 'customer',
      }];
      return json({ success: true, message: { id, sender: 'assembler', recipientType: 'customer' } });
    }

    if (path === '/api/booking/customer-photos' && req.method() === 'GET') {
      state.photoGets.push(url.searchParams.get('bookingId'));
      return json({ photos: [{ id: 'p1', mime_type: 'image/webp', file_size_bytes: 48210, created_at: '2026-12-17T15:30:00Z', signed_url: '/images/hero-real-tv-console-m672.webp' }] });
    }

    return json({});
  });

  await page.goto('/assembler/my-assignments');
  const card = page.getByRole('button', { name: /^Open Furniture Assembly/ });
  await expect(card).toContainText('Accepted');
  expect(state.assignmentGets).toBe(1);
  return { state, card };
}

async function openTheJob(page, card) {
  await card.click();
  const jobWindow = page.getByRole('dialog', { name: 'Furniture Assembly', exact: true });
  await expect(jobWindow).toBeVisible();
  return jobWindow;
}

// The customer conversation, addressed from the job window's Message button.
async function openCustomerConversation(state, jobWindow) {
  // The conversation the job opened with has arrived before the Easer types.
  await expect.poll(() => state.threadGets).toBe(1);
  await expect(jobWindow.locator('#asgn-msg-thread')).toContainText('Gate code is 4412.');
  await jobWindow.getByRole('button', { name: 'Message', exact: true }).click();
  const box = jobWindow.getByPlaceholder('Ask the customer about access, parking, or the job');
  await expect(box).toBeVisible();
  await expect(jobWindow.getByText('Gate code is 4412.')).toBeVisible();
  return box;
}

test('On my way closes the job and says Saved before the job list finishes reloading', async ({ page }) => {
  const { state, card } = await openJobsPage(page, { holdListReload: 5000 });
  const jobWindow = await openTheJob(page, card);
  const onMyWay = jobWindow.getByRole('button', { name: 'On My Way' });
  await expect(onMyWay).toBeEnabled();

  const tappedAt = Date.now();
  await onMyWay.click();

  // The server's label, at once; the window is gone.
  const pageAlert = page.locator('#page-alert');
  await expect(pageAlert).toHaveText('On the way. Saved.', { timeout: 1500 });
  await expect(pageAlert).toBeVisible();
  await expect(jobWindow).toBeHidden({ timeout: 1500 });
  await expect(page.locator('#asgn-modal')).not.toHaveClass(/\bopen\b/);
  expect(Date.now() - tappedAt).toBeLessThan(1500);
  expect(state.statusPosts).toEqual([{ bookingId: BOOKING_ID, stage: 'en_route' }]);

  // The list reload was started behind the confirmation and has not come back.
  await expect.poll(() => state.listReloadRequested, { timeout: 1000 }).toBe(true);
  expect(state.listReloadReturned).toBe(false);
  await expect(card).toContainText('Accepted');

  // When it does, the card moves to the new stage.
  await expect(card).toContainText('On the Way', { timeout: 8000 });
  expect(state.listReloadReturned).toBe(true);
  await expect(page.locator('.e-section-header', { hasText: 'In Progress' })).toBeVisible();
  // The reload never replaces the confirmation. The page's own timer clears
  // it 6 seconds after the tap; under a loaded test run the held reload can
  // return after that, so a cleared alert passes only once 6 seconds have gone.
  const alertAfterReload = await pageAlert.evaluate((el) => ({
    text: el.textContent.trim(),
    hidden: el.classList.contains('hidden'),
  }));
  if (alertAfterReload.hidden) {
    expect(alertAfterReload.text).toBe('');
    expect(Date.now() - tappedAt).toBeGreaterThanOrEqual(6000);
  } else {
    expect(alertAfterReload.text).toBe('On the way. Saved.');
  }
});

test('a status the server refuses keeps the job open with the server reason', async ({ page }) => {
  const serverReason = 'This job status could not be confirmed. Refresh and contact support if it continues.';
  const { state, card } = await openJobsPage(page, { statusReply: { status: 500, body: { error: serverReason } } });
  const jobWindow = await openTheJob(page, card);
  await jobWindow.getByRole('button', { name: 'On My Way' }).click();

  await expect(jobWindow.getByText('Could not update status')).toBeVisible();
  await expect(jobWindow.getByText(serverReason)).toBeVisible();
  await expect(jobWindow).not.toContainText('Connection problem');
  await expect(jobWindow).toBeVisible();
  await expect(page.locator('#asgn-modal')).toHaveClass(/\bopen\b/);
  await expect(jobWindow.getByRole('button', { name: 'On My Way' })).toBeEnabled();
  await expect(page.locator('#page-alert')).not.toContainText('Saved.');
  expect(state.statusPosts).toHaveLength(1);
  // Nothing was saved, so the list is not reloaded.
  expect(state.assignmentGets).toBe(1);
  await expect(card).toContainText('Accepted');
});

test('Enter pressed twice sends one message and the box clears before the conversation reloads', async ({ page }) => {
  const { state, card } = await openJobsPage(page, { holdMessagePost: true, holdThreadReload: 5000 });
  const jobWindow = await openTheJob(page, card);
  const box = await openCustomerConversation(state, jobWindow);
  const text = 'Is street parking fine out front?';
  await box.fill(text);
  await box.focus();

  const pressedAt = Date.now();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');

  // Two presses, one message. The first is still unanswered, so a second POST
  // from the second press would already be here.
  await expect.poll(() => state.messagePosts.length).toBe(1);
  await page.waitForTimeout(500);
  expect(state.messagePosts).toEqual([{ bookingId: BOOKING_ID, body: text, sender: 'assembler', target: 'customer' }]);

  // On its way: the box is locked and says so.
  await expect(jobWindow.getByText('Sending...')).toBeVisible();
  await expect(box).not.toBeEditable();
  await expect(box).toHaveValue(text);

  // The server answers about a second after the press.
  await page.waitForTimeout(Math.max(0, 1000 - (Date.now() - pressedAt)));
  state.releaseMessagePost();

  // Saved: the box clears and the sent line shows while the conversation is
  // still reloading.
  await expect(jobWindow.getByText(CUSTOMER_THREAD_SENT)).toBeVisible({ timeout: 2500 });
  await expect(box).toHaveValue('');
  await expect(box).toBeEditable();
  await expect.poll(() => state.threadGets, { timeout: 1000 }).toBe(2);
  expect(state.threadReloadReturned).toBe(false);
  expect(state.messagePosts).toEqual([{ bookingId: BOOKING_ID, body: text, sender: 'assembler', target: 'customer' }]);

  // The conversation catches up with the one message.
  await expect(jobWindow.locator('#asgn-msg-thread')).toContainText(text, { timeout: 8000 });
  expect(state.threadReloadReturned).toBe(true);
  expect(state.messagePosts).toHaveLength(1);
  await expect(jobWindow.getByText(CUSTOMER_THREAD_SENT)).toBeVisible();
});

test('customer photos load once when the job opens and not again after a send', async ({ page }) => {
  const { state, card } = await openJobsPage(page);
  const jobWindow = await openTheJob(page, card);
  await expect.poll(() => state.photoGets).toEqual([BOOKING_ID]);

  const box = await openCustomerConversation(state, jobWindow);
  await expect(jobWindow.getByText('Customer photos')).toBeVisible();
  await expect(jobWindow.getByRole('img', { name: 'Private customer photo' })).toHaveCount(1);

  const text = 'On my way at 9:30.';
  await box.fill(text);
  await jobWindow.getByRole('button', { name: 'Send message to the customer' }).click();
  await expect(jobWindow.getByText(CUSTOMER_THREAD_SENT)).toBeVisible();
  // The conversation reload behind the send has landed and drawn the message.
  await expect(jobWindow.locator('#asgn-msg-thread')).toContainText(text);
  expect(state.threadReloadReturned).toBe(true);
  // Anything that followed the reload has had time to ask for the photos.
  await page.waitForTimeout(1000);
  expect(state.photoGets).toEqual([BOOKING_ID]);
  expect(state.messagePosts).toHaveLength(1);
  await expect(jobWindow.getByRole('img', { name: 'Private customer photo' })).toHaveCount(1);
});
