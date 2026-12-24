// Move to a New Time on a website booking whose payment is held (owner, Klarna
// date window review, 2026-12-18).
//
// The Edit dialog refuses a date or time change on a held payment and names
// Move to a New Time (api/owner/_schedule-edit-lock.js). That button used to be
// drawn only for owner-created bookings, so a held website booking (or an
// owner-created job held through our Stripe) named a button that was not on
// the screen and could not have its date changed from the dashboard at all. The server now sends
// owner_can_move with every booking (api/booking/list.js) and the record draws
// the button from that field alone, for every kind of booking.
//
// The /api/booking/list stand-in decides both fields with the real server
// functions, exactly as list.js does. No request leaves this machine.
import { test, expect } from '@playwright/test';
import { ownerCanMoveAppointment, ownerCanUpdateReturnVisit, ownerScheduleEditLock } from '../../api/owner/_schedule-edit-lock.js';
import { usesOwnerCreatedStripePayment } from '../../api/_owner-easer.js';

const NOW = new Date('2026-12-18T16:00:00Z'); // 10:00 AM in Austin

const base = {
  service: 'TV Mounting', service_city: 'Austin', service_zip: '78701', address: '100 Congress Ave, Austin, TX 78701',
  customer_email: 'sam@example.test', customer_phone: '5125550100', total_price: 18900, tax_amount: 1300,
  created_at: '2026-12-17T20:00:00Z', is_test_booking: false, assembler_id: null, needs_manual_dispatch: false,
  dispatch_paused: false, time: '10:00 AM - 12:00 PM',
};
const HELD_WEBSITE = {
  ...base, id: 'b-held', ref: 'AAE-HELD-E2E', customer_name: 'Sam Held', source: 'online', status: 'confirmed',
  payment_status: 'authorized', payment_method_type: 'klarna', stripe_payment_intent_id: 'pi_held', date: '2026-12-22',
  payment_authorized_at: '2026-12-17T20:05:00Z',
};
const UNPAID_WEBSITE = {
  ...base, id: 'b-unpaid', ref: 'AAE-UNPAID-E2E', customer_name: 'Pat Unpaid', source: 'online', status: 'pending',
  payment_status: 'pending', payment_method_type: 'card', stripe_payment_intent_id: 'pi_unpaid', date: '2026-12-19',
  _stage: 'payment_unfinished', _stage_label: 'Payment not finished', _stage_kind: 'warn', _decline_allowed: false,
};
const OWNER_MANUAL = {
  ...base, id: 'b-manual', ref: 'AAE-MANUAL-E2E', customer_name: 'Lee Manual', source: 'owner_manual', status: 'confirmed',
  payment_status: 'offline_recorded', payment_method: 'cash', stripe_payment_intent_id: null, date: '2026-12-21',
};
// A held job put back to confirmed with its return visit still open (an
// owner reassignment, api/owner/assign.js): a website booking, and an
// owner-created job whose card hold went through our Stripe.
const REASSIGNED_RETURN = {
  ...HELD_WEBSITE, id: 'b-return', ref: 'AAE-RETURN-E2E', customer_name: 'Ana Return', payment_method_type: 'card',
  payment_method: 'card', assembler_id: 'easer-2', assembler_name: 'Easer Two', assembler_accepted_at: null,
  return_visit_required: true, return_visit_date: '2026-12-24', return_visit_time: '8:00 AM - 10:00 AM',
  return_visit_remaining_scope: 'Mount the second shelf',
};
const OWNER_CARD_RETURN = {
  ...REASSIGNED_RETURN, id: 'b-owner-return', ref: 'AAE-OWNERRETURN-E2E', customer_name: 'Tia Owner',
  source: 'owner_manual', stripe_payment_intent_id: 'pi_owner_return',
};
// A refund still being finished on a held website booking.
const PAYMENT_ACTION_OPEN = {
  ...HELD_WEBSITE, id: 'b-locked', ref: 'AAE-LOCKED-E2E', customer_name: 'Lou Locked', payment_method_type: 'card',
  financial_operation_type: 'refund_owner', financial_operation_key: 'refund:owner:b-locked:1',
  financial_operation_started_at: '2026-12-18T15:50:00Z',
};
const ON_THE_WAY = {
  ...HELD_WEBSITE, id: 'b-enroute', ref: 'AAE-ENROUTE-E2E', customer_name: 'Kim Enroute', status: 'en_route',
  assembler_id: 'easer-1', assembler_name: 'Easer One',
};

// What api/booking/list.js adds to every row.
const decided = (booking) => ({
  ...booking,
  owner_can_move: ownerCanMoveAppointment(booking),
  owner_can_update_return_visit: ownerCanUpdateReturnVisit(booking),
  schedule_edit_lock: ownerScheduleEditLock(booking),
  owner_created_stripe_payment: usesOwnerCreatedStripePayment(booking),
});

function json(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function openConsole(page, bookings) {
  const calls = [];
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.clock.install({ time: NOW });
  await page.route(/^(?!http:\/\/127\.0\.0\.1)/, route => route.abort());
  await page.route('**/api/**', route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    calls.push({ method: request.method(), path, search: url.search, body: request.postData() ? JSON.parse(request.postData()) : null });
    if (path === '/api/owner/session') return json(route, { token: 'e2e-session' });
    if (path === '/api/booking/list') return json(route, { bookings, count: bookings.length });
    if (path === '/api/owner/live-ops') return json(route, { businessDate: '2026-12-18', summary: {}, alerts: [] });
    if (path === '/api/booking/reschedule' && request.method() === 'GET') {
      return json(route, { slots: ['8:00 AM - 10:00 AM', '10:00 AM - 12:00 PM'], minDate: '2026-12-18', maxDate: '2027-01-12', canMove: true, reason: null });
    }
    if (path === '/api/booking/reschedule' && request.method() === 'POST') return json(route, { success: true });
    return json(route, {});
  });
  await page.goto('/owner/index.html');
  await page.fill('#login-pw', 'local-e2e-only');
  await page.click('#login-btn');
  await expect(page.locator('#login-btn')).toBeHidden();
  await page.locator('a[data-view="bookings"]').first().click();
  await page.click('#tabs .tab[data-status="all"]');
  return calls;
}

async function openRecord(page, booking) {
  await page.locator(`#bookings-list .bk-row[data-id="${booking.id}"]`).click();
  await expect(page.locator('#detail-actions')).toBeVisible();
}

const moveButton = (page) => page.locator('#detail-actions [data-action="move-appointment"]');
const returnVisitButton = (page) => page.locator('#detail-actions [data-action="schedule-return-visit"]');

test('a held website booking: the Edit lock names Move to a New Time, and the button is on its record', async ({ page }) => {
  const held = decided(HELD_WEBSITE);
  expect(held.owner_can_move).toBe(true);
  expect(held.schedule_edit_lock.code).toBe('PAID_BOOKING_USE_MOVE');
  await openConsole(page, [held]);
  await openRecord(page, held);

  await expect(moveButton(page)).toHaveCount(1);
  await expect(moveButton(page)).toHaveText('Move to a New Time');

  await page.locator('#detail-actions [data-action="edit"]').click();
  await expect(page.locator('#edit-booking-modal')).toHaveClass(/open/);
  await expect(page.locator('#eb-date')).toBeDisabled();
  await expect(page.locator('#eb-time')).toBeDisabled();
  await expect(page.locator('#eb-schedule-note')).toHaveText(held.schedule_edit_lock.message);
  await expect(page.locator('#eb-schedule-note')).toContainText('Move to a New Time');
});

test('a held website booking moves through Move to a New Time', async ({ page }) => {
  const held = decided(HELD_WEBSITE);
  const calls = await openConsole(page, [held]);
  await openRecord(page, held);
  await moveButton(page).click();
  await expect(page.locator('#reason-modal')).toHaveClass(/open/);
  await expect(page.locator('#reason-modal-title')).toHaveText('Move to a new time');
  await expect(page.locator('#move-appointment-status')).toHaveText('Allowed dates: 2026-12-18 to 2027-01-12.');
  await page.locator('#move-appointment-date').fill('2026-12-23');
  await page.locator('#move-appointment-time').selectOption('8:00 AM - 10:00 AM');
  await page.click('#reason-confirm');
  await expect(page.locator('#toast')).toContainText('Moved to 2026-12-23, 8:00 AM - 10:00 AM.');
  const optionsCall = calls.find(c => c.method === 'GET' && c.path === '/api/booking/reschedule');
  expect(optionsCall.search).toBe('?ref=AAE-HELD-E2E');
  const moveCall = calls.find(c => c.method === 'POST' && c.path === '/api/booking/reschedule');
  expect(moveCall.body).toEqual({ ref: 'AAE-HELD-E2E', date: '2026-12-23', time: '8:00 AM - 10:00 AM' });
});

test('the button follows the server field for every kind of booking, and only that field', async ({ page }) => {
  const unpaid = decided(UNPAID_WEBSITE);
  const manual = decided(OWNER_MANUAL);
  const enRoute = decided(ON_THE_WAY);
  // The server says no for a confirmed website booking: the record agrees and
  // does not work it out for itself from the status.
  const serverSaysNo = { ...decided({ ...HELD_WEBSITE, id: 'b-no', ref: 'AAE-NO-E2E', customer_name: 'Ray No' }), owner_can_move: false };
  expect([unpaid.owner_can_move, manual.owner_can_move, enRoute.owner_can_move]).toEqual([true, true, false]);
  await openConsole(page, [unpaid, manual, enRoute, serverSaysNo]);

  await openRecord(page, unpaid);
  await expect(moveButton(page), 'an unfinished website checkout').toHaveCount(1);
  await openRecord(page, manual);
  await expect(moveButton(page), 'an owner-created booking').toHaveCount(1);
  await openRecord(page, enRoute);
  await expect(moveButton(page), 'a job already under way').toHaveCount(0);
  await openRecord(page, serverSaysNo);
  await expect(moveButton(page), 'the server said no').toHaveCount(0);
});

test('a held job back at confirmed with its return visit open: Edit names Update Return Visit, and the button is on its record', async ({ page }) => {
  const website = decided(REASSIGNED_RETURN);
  const ownerCard = decided(OWNER_CARD_RETURN);
  for (const booking of [website, ownerCard]) {
    expect(booking.owner_can_move).toBe(false);
    expect(booking.owner_can_update_return_visit).toBe(true);
    expect(booking.schedule_edit_lock.code).toBe('PAID_BOOKING_USE_RETURN_VISIT');
  }
  await openConsole(page, [website, ownerCard]);
  for (const booking of [website, ownerCard]) {
    await openRecord(page, booking);
    await expect(moveButton(page), `${booking.ref}: no Move while the return visit is open`).toHaveCount(0);
    await expect(returnVisitButton(page), booking.ref).toHaveCount(1);
    await expect(returnVisitButton(page)).toHaveText('Update Return Visit');
    await expect(page.locator('#detail-actions')).toContainText('Open return visit:');
    await page.locator('#detail-actions [data-action="edit"]').click();
    await expect(page.locator('#edit-booking-modal')).toHaveClass(/open/);
    await expect(page.locator('#eb-date')).toBeDisabled();
    await expect(page.locator('#eb-schedule-note')).toHaveText(booking.schedule_edit_lock.message);
    await expect(page.locator('#eb-schedule-note')).toContainText('Update Return Visit');
    await page.click('#eb-cancel');
    await expect(page.locator('#edit-booking-modal')).not.toHaveClass(/open/);
  }
});

test('a payment action still being finished: no Move button under the Financial hold notice', async ({ page }) => {
  // Reviewer repro (2026-12-18): Move was drawn under the red Financial hold
  // notice, and reschedule.js then refused with "Refresh and try again".
  const locked = decided(PAYMENT_ACTION_OPEN);
  expect(locked.owner_can_move).toBe(false);
  expect(locked.owner_can_update_return_visit).toBe(false);
  // edit-booking.js refuses a date change with this (the record draws no Edit meanwhile).
  expect(locked.schedule_edit_lock).toEqual({ code: 'PAID_BOOKING_PAYMENT_ACTION_OPEN', message: 'This booking has a payment action open. Its date cannot be changed until that is resolved.' });
  await openConsole(page, [locked]);
  await openRecord(page, locked);
  await expect(page.locator('#detail-actions')).toContainText('Financial hold:');
  await expect(moveButton(page)).toHaveCount(0);
  await expect(returnVisitButton(page)).toHaveCount(0);
});
