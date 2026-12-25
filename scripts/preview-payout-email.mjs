// Local files only. Uses the production builder and send-time shell.
// No credentials, emails, Stripe calls, or database access.
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { buildPayoutEmail } from '../api/booking/payout.js';
import { ensureEmailShell } from '../api/_email.js';

const out = new URL('../_local_artifacts/payout-email/', import.meta.url);
await mkdir(out, { recursive: true });
const base = { firstName: 'Alex', ref: 'AAE-PREVIEW', service: 'Furniture assembly', date: '2026-11-14', payoutDisplay: '$486.71' };
const cases = {
  connect: { ...base, viaStripeConnect: true, method: 'stripe', arrivalAt: '2026-11-20T12:00:00Z' },
  manual: { ...base, method: 'Zelle', notes: 'PAY-PREVIEW-01' },
  cancellation: { ...base, isCancellation: true, method: 'Zelle', payoutDisplay: '$24.00' },
  unknown: { ...base, viaStripeConnect: true, service: 'your job', date: '', arrivalAt: null },
  long: { ...base, firstName: 'Alexandria', service: 'Office furniture assembly: six adjustable desks, storage cabinets and conference furniture', ref: 'AAE-LONG-REFERENCE-PREVIEW', viaStripeConnect: true, notes: 'An example payment reference that wraps without extending beyond the email.', arrivalAt: '2026-11-20T12:00:00Z' },
};
for (const [name, args] of Object.entries(cases)) {
  await writeFile(new URL(`${name}.html`, out), ensureEmailShell(buildPayoutEmail(args), 'easer'));
}
console.log(`Rendered ${Object.keys(cases).length} payout email previews in ${out.pathname}`);
if (process.argv.includes('--serve')) {
  createServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    const name = path === '/' ? 'connect' : path.replace(/^\//, '').replace(/\.html$/, '');
    if (!Object.hasOwn(cases, name)) { res.writeHead(404); res.end('Preview not found'); return; }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(await readFile(new URL(`${name}.html`, out)));
  }).listen(4198, '127.0.0.1', () => console.log('Payout email preview: http://127.0.0.1:4198'));
}
