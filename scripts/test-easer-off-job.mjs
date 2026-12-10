#!/usr/bin/env node
// An Easer who was told a job was theirs hears it when the owner takes it away.
//
// AAE-JMVJPSQXFJ, 2026-12-10: Chester was assigned the job (email, text, push),
// emailed that a $97.50 bonus was added, then the owner reassigned it to Luis
// and Chester heard nothing. Owner Cancel, Reassign and Release all took a job
// off an Easer in silence. This holds all three shut.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tellEaserOffJob, easerOffJobWords } from '../api/booking/_easer-off-job.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) console.log(`PASS ${name}`);
  else { failures += 1; console.log(`FAIL ${name}${detail ? ' :: ' + detail : ''}`); }
}

function fakeSb(profile) {
  return {
    from(table) {
      const q = {
        select() { return q; },
        eq() { return q; },
        async maybeSingle() { return { data: table === 'profiles' ? profile : null, error: null }; },
      };
      return q;
    },
  };
}

const booking = { id: 'b1', ref: 'AAE-TEST0001', service: 'Fitness Equipment', date: '2026-12-11' };

// 1. Reassign / release: email and push say the job is no longer theirs.
{
  const emails = []; const pushes = []; const texts = [];
  const r = await tellEaserOffJob(booking, 'easer-1', 'reassigned', {
    sb: fakeSb({ email: 'chester@example.com', full_name: 'Chester Moses', phone: '+15125550100', sms_consent_at: '2026-11-01T00:00:00Z' }),
    sendSms: async (m) => { texts.push(m); return { ok: true }; },
    sendEmail: async (m) => { emails.push(m); return { ok: true }; },
    sendPushToUser: async (id, p, meta) => { pushes.push({ id, p, meta }); return { ok: true, sent: 1 }; },
  });
  check('reassign: told by email and push', r.told && r.emailed && r.pushed, JSON.stringify(r));
  check('reassign: one email to the removed Easer', emails.length === 1 && emails[0].to === 'chester@example.com');
  check('reassign: subject names the change and the ref', /no longer assigned to you/i.test(emails[0]?.subject) && emails[0]?.subject.includes('AAE-TEST0001'));
  check('reassign: email says nothing is needed', /You do not need to do anything\./.test(emails[0]?.html || ''));
  check('reassign: never says "cancelled" (the job still exists)', !/cancel/i.test(emails[0]?.subject + emails[0]?.html + pushes[0]?.p.body));
  check('reassign: never names the other Easer', !/Luis/i.test(emails[0]?.html || ''));
  check('reassign: logged as easer_job_removed, not deduped away', emails[0]?.meta?.notificationType === 'easer_job_removed' && emails[0]?.meta?.disableDedupe === true && emails[0]?.meta?.recipientUserId === 'easer-1');
  check('reassign: push goes to the removed Easer about this job', pushes.length === 1 && pushes[0].id === 'easer-1' && pushes[0].p.jobId === 'b1' && pushes[0].meta.notificationType === 'easer_job_removed');
  check('reassign: texted, because the assignment was texted', r.texted && texts.length === 1 && texts[0].recipient.phone === '+15125550100');
  check('reassign: text names the job and asks nothing', /no longer assigned to you\. You do not need to do anything\.$/.test(texts[0]?.body || '') && texts[0].body.includes('Ref AAE-TEST0001') && texts[0].body.length <= 160, texts[0]?.body);
  check('reassign: text logged as easer_job_removed', texts[0]?.meta?.notificationType === 'easer_job_removed' && texts[0]?.meta?.recipientUserId === 'easer-1');
  check('released reads the same as reassigned', easerOffJobWords('released') === easerOffJobWords('reassigned'));
}

// 2. Owner cancel: says cancelled, and states a cancellation payment owed.
{
  const emails = [];
  const r = await tellEaserOffJob(booking, 'easer-1', 'cancelled', {
    sb: fakeSb({ email: 'e@example.com', full_name: 'E' }),
    tripPayCents: 4830,
    sendSms: async () => { throw new Error('no phone, so never called'); },
    sendEmail: async (m) => { emails.push(m); return { ok: true }; },
    sendPushToUser: async () => ({ ok: false, sent: 0 }),
  });
  check('cancel: told by email when push has no device', r.told && r.emailed && !r.pushed, JSON.stringify(r));
  check('cancel: no phone on file, no text attempted', r.texted === false);
  check('cancel: subject says cancelled', /^Job cancelled/.test(emails[0]?.subject || ''));
  check('cancel: states the payment owed', (emails[0]?.html || '').includes('$48.30') && /next payout/.test(emails[0]?.html || ''));
}
{
  const emails = [];
  await tellEaserOffJob(booking, 'easer-1', 'cancelled', {
    sb: fakeSb({ email: 'e@example.com', full_name: 'E' }),
    sendEmail: async (m) => { emails.push(m); return { ok: true }; },
    sendPushToUser: async () => ({ ok: true, sent: 1 }),
  });
  check('cancel: no payment line when nothing is owed', !/payout/.test(emails[0]?.html || ''));
}

// 3. A failure never throws into the change that caused it.
{
  let threw = false; let r;
  try {
    r = await tellEaserOffJob(booking, 'easer-1', 'released', {
      sb: { from() { throw new Error('db down'); } },
      sendEmail: async () => { throw new Error('should not be reached'); },
      sendPushToUser: async () => { throw new Error('push down'); },
      sendSms: async () => { throw new Error('sms down'); },
    });
  } catch { threw = true; }
  check('failures are swallowed and reported as not told', !threw && r && r.told === false);
  const none = await tellEaserOffJob(booking, null, 'released', {});
  check('no Easer: nothing sent', none.told === false);
}

// 4. Every owner path that takes a job away calls it.
const cancel = read('api/booking/cancel.js');
const assign = read('api/booking/assign.js');
const release = read('api/booking/release-assignment.js');
check('owner cancel tells the assigned Easer, with any pay owed',
  /tellEaserOffJob\(booking, booking\.assembler_id, 'cancelled', \{ sb, tripPayCents: proTripCutCents \}\)/.test(cancel)
  && /const easerTold = booking\.assembler_id/.test(cancel));
check('reassign tells the previous Easer only when the Easer changed',
  /const previousEaserTold = didReassign\s*\?\s*await tellEaserOffJob\(booking, prevEaserId, 'reassigned'/.test(assign));
check('release tells the released Easer',
  /tellEaserOffJob\(booking, previousEaserId, 'released'/.test(release));
check('release no longer documents silence as the design',
  !/NO notification is sent/.test(release));
check('responses report whether the Easer was told',
  /easerNotified: easerTold/.test(cancel) && /previousEaserNotified: previousEaserTold/.test(assign) && /previousEaserNotified: previousEaserTold\.told/.test(release));

// 5. The type is registered so the bell and the inventory know it.
const inventory = read('docs/platform/12-NOTIFICATION-TYPE-INVENTORY.txt').split('\n').map(s => s.trim());
check('easer_job_removed is in the notification inventory', inventory.includes('easer_job_removed'));
const { NOTIFICATION_COPY } = await import('../api/assembler/notifications.js');
const bell = NOTIFICATION_COPY.easer_job_removed;
check('bell copy exists and asks nothing of the Easer', !!bell && /off your schedule/.test(bell.detail) && /You do not need to do anything\./.test(bell.detail));

if (failures) { console.log(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nAll easer-off-job checks passed');
