/**
 * Builds the engagement email mockups from email-layout-prototype.mjs.
 *
 *   node docs/mockups/engagement-emails/build-mockups.mjs
 *
 * Every figure below is SAMPLE data (first name + last initial, no real contact
 * details). Prices are catalog prices from assets/js/booking-source-of-truth.js.
 * Easer figures follow the platform split: final earnings and estimated earnings
 * are shown, the customer's total never is.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SITE, renderEmail, eyebrow, h1, h2, lead, p, small, link, greeting, statRow,
  moneyTable, callout, button, steps, bullets, scheduleRows, quote, photo,
  priceList, linkBox,
} from './email-layout-prototype.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const img = (name) => `${SITE}/images/${name}`;
const EASER_APP = `${SITE}/assembler/my-assignments.html`;
const utm = (campaign, content) => `utm_source=email&utm_medium=lifecycle&utm_campaign=${campaign}&utm_content=${content}`;

export const MOCKUPS = [
  /* (a) Easer weekly statement */
  {
    slug: 'easer-weekly-statement',
    audience: 'easer',
    category: 'account',
    who: 'Easers with a completed job, money in flight, or an upcoming job. Mondays, covering the previous Monday to Sunday. Skipped when there is nothing to report.',
    subject: 'Your week: 4 jobs, $457.60 earned',
    preheader: 'Earnings, payouts on the way, your next two jobs and a new 5-star review.',
    body: [
      eyebrow('Your week · Dec 14 to Dec 20'),
      h1('4 jobs completed, $457.60 earned'),
      greeting('Marcus'),
      p('Here is your week at a glance. Every amount below is your pay; tips are yours in full.'),
      statRow([
        { label: 'Jobs completed', value: '4' },
        { label: 'Final earnings', value: '$412.60' },
        { label: 'Tips', value: '$45.00', note: 'Yours in full' },
      ]),
      h2('Earnings and payouts'),
      moneyTable({
        caption: 'Earned this week',
        rows: [
          { label: 'Final earnings', note: '4 completed jobs', amount: 41260 },
          { label: 'Tips', note: '2 customers', amount: 4500 },
        ],
        total: { label: 'Total earned', amount: 45760 },
      }),
      moneyTable({
        caption: 'Payout status',
        rows: [
          { label: 'Sent to your bank Fri, Dec 18', note: 'Arrived Mon, Dec 21', amount: 26810, status: 'Paid' },
          { label: 'Sent to your bank Mon, Dec 21', note: 'Expected Wed, Dec 23', amount: 18950, status: 'Processing' },
        ],
        footnote: 'Each payout and its expected arrival date is listed on your Payouts page.',
      }),
      h2('Your next jobs'),
      scheduleRows([
        { month: 'Dec', day: '22', title: 'Bed frame and dresser assembly', detail: 'Tue, 10:00 AM · Round Rock 78664', figure: '$159.60', figureNote: 'Estimated' },
        { month: 'Dec', day: '28', title: 'TV mounting, 65 in.', detail: 'Mon, 1:00 PM · Cedar Park 78613', figure: '$104.30', figureNote: 'Estimated' },
      ]),
      h2('A new review'),
      quote({
        rating: '5 out of 5 · Wardrobe assembly',
        text: 'Marcus was on time, laid down a drop cloth, and took every box with him. The wardrobe is perfect.',
        by: 'Dana R., Dec 17',
      }),
      h2('Looking ahead'),
      p('Treadmills, exercise bikes and standing desks usually book more often in the first two weeks of January. If you would like more offers on those days, you can turn on availability for them in your profile.'),
      callout({
        title: 'Tip of the week',
        body: 'Customers often mention a quick walkthrough at the end of a job: what was assembled, where the spare parts are, and how the anchor kit is fitted. It takes two minutes and shows up in reviews.',
      }),
      button('Open your dashboard', EASER_APP),
    ].join(''),
  },

  /* (b) Easer holiday note */
  {
    slug: 'easer-holiday-schedule',
    audience: 'easer',
    category: 'easer_updates',
    who: 'All active Easers, the Tuesday before Christmas (Tue, Dec 22 this year). Other bank holidays get a short payout-dates note, sent only to Easers with a payout due.',
    subject: 'Holiday payout dates and the week after Christmas',
    preheader: 'Here is when payouts arrive over Christmas and New Year.',
    body: [
      eyebrow('Easer Update · Holiday schedule'),
      h1('Holiday payout dates'),
      greeting('Marcus'),
      p('We send payouts as usual through the holidays. Banks are closed on Friday, December 25 and Friday, January 1. Payouts due on those days arrive the following Monday.'),
      scheduleRows([
        { month: 'Dec', day: '25', title: 'Christmas Day: banks closed', detail: 'Payouts due Dec 25 to Dec 27 arrive Mon, Dec 28' },
        { month: 'Jan', day: '1', title: "New Year's Day: banks closed", detail: 'Payouts due Jan 1 to Jan 3 arrive Mon, Jan 4' },
      ]),
      small('Your Payouts page shows the expected arrival date for every payout, including these.', { bottom: 8 }),
      h2('The week after Christmas'),
      p('Furniture, fitness equipment and TV mounting usually book more often from December 26 to January 3, as new gifts and deliveries arrive.'),
      bullets([
        'If you would like offers on those days, turn on availability for them in your profile.',
        'If you are taking time off, mark those days unavailable and you will not receive offers for them.',
      ]),
      p('Thank you for the care you brought to customers&rsquo; homes this year. We wish you a restful holiday.'),
      button('Set your availability', `${SITE}/assembler/profile.html#availability`),
    ].join(''),
  },

  /* (c) Easer standards: working in customers' homes */
  {
    slug: 'easer-in-customers-homes',
    audience: 'easer',
    category: 'easer_updates',
    who: 'New Easers on approval day + 3 (before a first job), and all Easers once a year in the week-12 slot of the topic library.',
    subject: 'Working in customers’ homes: your agreement and what customers notice',
    preheader: 'The conduct terms you agreed to, and what customers mention in 5-star reviews.',
    body: [
      eyebrow('Easer Update · In customers’ homes'),
      h1('What customers notice in their homes'),
      greeting('Marcus'),
      p('Here are the conduct terms in your Easer agreement, with the section numbers, followed by what customers mention most often in their reviews.'),
      h2('From your Easer agreement', { top: 24 }),
      steps([
        { title: 'Arrive on time (7.1a)', body: 'If a delay is unavoidable, tell the customer through the app as soon as you know.' },
        { title: 'Respect the home and family (7.1b)', body: 'Treat customers, their family members, their property and their homes with respect, care and courtesy.' },
        { title: 'Leave the space clean (7.1d)', body: 'Clean up debris, packaging and materials when the job is complete.' },
        { title: 'Keep it on the platform (7.1j, 7.2)', body: 'Use app messaging for the job, and take payment only through the platform.' },
        { title: 'Photos with permission (7.1k, 3.10)', body: 'Take the completion photo of your work in the app. Other photos of the home need the customer&rsquo;s permission.' },
      ]),
      callout({
        title: 'If something is damaged (7.5)',
        body: 'Report it to the customer and to us through the app right away, then send photos when we ask.',
      }),
      h2('What customers mention in reviews', { top: 8 }),
      small('Optional. These come from customer reviews, not from the agreement.', { bottom: 12 }),
      bullets([
        'A drop cloth or moving blanket under the work area.',
        'A quick check of the item list before starting.',
        'A walkthrough at the end: what was built, where the spare parts are.',
        'Following the manufacturer&rsquo;s instructions for anchor kits on tall furniture.',
      ]),
      button('Read your agreement', `${SITE}/assembler/contractor-agreement.html#s7`),
    ].join(''),
  },

  /* (d) Easer payments explainer */
  {
    slug: 'easer-how-you-are-paid',
    audience: 'easer',
    category: 'account',
    who: 'New Easers on approval day + 1; also linked from the Payouts page. Figures come from the live fee and payout rules.',
    subject: 'How and when you are paid',
    preheader: 'From completed job to your bank, with an example and the optional instant payout fee.',
    body: [
      eyebrow('Your pay'),
      h1('How and when you are paid'),
      greeting('Marcus'),
      p('Here is how a job turns into money in your bank account.'),
      steps([
        { title: 'Complete the job and upload the completion photo', body: 'Your earnings for the job show as final once the job is marked complete.' },
        { title: 'The customer is charged', body: 'Customers pay after the work is done. A tip, when a customer adds one, is charged by us and passed to you in full.' },
        { title: 'Your payout is sent', body: 'Payouts are typically sent within 2 to 4 business days after the job, and no later than 7 business days (agreement 3.7). Standard payouts are free.' },
        { title: 'Track every payout', body: 'Your Payouts page lists each payout with its status: Pending, Processing, Paid or On Hold.' },
      ]),
      h2('An example job'),
      moneyTable({
        caption: 'Example: a $200.00 job',
        rows: [
          { label: 'Service amount, before sales tax', amount: 20000 },
          { label: 'Platform fee (30%)', amount: -6000 },
          { label: 'Your earnings', amount: 14000, emphasis: true },
          { label: 'Tip from the customer', note: 'Yours in full, no fee', amount: 2000 },
        ],
        total: { label: 'You receive', amount: 16000 },
        footnote: 'Sales tax is paid by the customer and is not part of your earnings or the fee.',
      }),
      h2('Optional instant payout'),
      p('When instant payout is available on your Payouts page, you can choose to receive an available balance within about 30 minutes, including weekends and holidays. It is optional (agreement 3.14).'),
      moneyTable({
        caption: 'Example: instant payout of $140.00',
        rows: [
          { label: 'Available balance', amount: 14000 },
          { label: 'Instant payout fee (1.5%, $1.00 minimum)', amount: -210 },
        ],
        total: { label: 'You receive', amount: 13790 },
      }),
      callout({
        title: 'Taxes',
        body: 'We do not withhold taxes. If we pay you $2,000 or more in a calendar year, we send you a Form 1099-NEC for that year by the IRS deadline, usually January 31 (agreement 4.3). For tax questions, a tax professional or irs.gov is the right place to ask.',
      }),
      button('View your payouts', `${SITE}/assembler/payouts.html`),
    ].join(''),
  },

  /* (e) Easer milestone */
  {
    slug: 'easer-milestone-10-jobs',
    audience: 'easer',
    category: 'easer_updates',
    who: 'An Easer whose 10th completed, paid job closes (also first job, 25, 50, 100 and one year). Sent the morning after.',
    subject: '10 jobs completed. Thank you, Marcus.',
    preheader: 'Your first 10 jobs at a glance, and what customers said.',
    body: [
      eyebrow('Milestone'),
      h1('10 jobs completed'),
      greeting('Marcus'),
      p('You completed your 10th job on Saturday. Thank you for the care you bring to every home you work in.'),
      statRow([
        { label: 'Jobs completed', value: '10' },
        { label: 'Average rating', value: '4.9', note: '8 reviews' },
        { label: 'Final earnings', value: '$1,184.30', note: 'Plus $95.00 in tips' },
      ]),
      h2('What customers said'),
      quote({
        rating: '5 out of 5 · TV mounting',
        text: 'Careful with our wall, explained everything, and the cables are hidden perfectly. We will book again.',
        by: 'Kevin L., Dec 19',
      }),
      p('Your next milestone is 25 jobs. Your profile shows your ratings, reviews and earnings history.'),
      button('View your profile', `${SITE}/assembler/profile.html`),
    ].join(''),
  },

  /* (f) Easer re-activation */
  {
    slug: 'easer-reactivation',
    audience: 'easer',
    category: 'easer_updates',
    who: 'Approved Easers with no accepted job in 30 days. At most once per 30 days, and never more than twice without a response.',
    subject: 'What customers are booking in your area',
    preheader: 'Recent bookings within your travel distance, and how to start receiving offers.',
    body: [
      eyebrow('Easer Update'),
      h1('Customers are booking in your area'),
      greeting('Marcus'),
      p('It has been a while since your last job. Here is what customers booked within your travel distance over the last 14 days.'),
      moneyTable({
        caption: 'Bookings within 50 miles, last 14 days',
        rows: [
          { label: 'Furniture assembly', text: '14' },
          { label: 'TV mounting', text: '9' },
          { label: 'Fitness equipment', text: '6' },
          { label: 'Office furniture', text: '3' },
        ],
      }),
      callout({
        title: 'Your availability is off',
        body: 'You will not receive offers until availability is turned on. You choose the days and the services.',
      }),
      p('If something about offers is not working for you, such as the services, the distance or the timing, reply to this email and tell us.'),
      button('Turn on availability', `${SITE}/assembler/profile.html#availability`),
    ].join(''),
  },

  /* (g) Customer care check-in */
  {
    slug: 'customer-care-check-in',
    audience: 'customer',
    category: 'transactional',
    who: 'Customers 5 days after a completed job, while the 7-day workmanship window is open. Skipped if a case is already open.',
    subject: 'How is your new bed frame and dresser holding up?',
    preheader: 'A few care tips, and how to reach us by Thursday, Dec 17 if anything needs attention.',
    body: [
      eyebrow('Your service · AAE-K7Q2M9'),
      h1('How is everything holding up?'),
      greeting('Dana'),
      p('Marcus T. assembled your queen bed frame and 6-drawer dresser on Thursday, December 10. Here are a few care tips for the weeks ahead.'),
      bullets([
        'After the first week of use, check that bolts and cam locks are still snug.',
        'Keep the dresser&rsquo;s anchor kit attached to the wall, especially with children in the home.',
        'Lift furniture to move it, rather than sliding it across the floor.',
      ]),
      callout({
        title: 'If anything needs attention',
        body: 'Report it by Thursday, December 17, within 7 days of your service, and we will review it under our Workmanship Guarantee.',
      }),
      p('If everything looks right, there is nothing you need to do.'),
      button('Report an issue', `${SITE}/track?ref=AAE-K7Q2M9#report`),
    ].join(''),
  },

  /* (h) Customer seasonal setup idea */
  {
    slug: 'customer-seasonal-new-year',
    audience: 'customer',
    category: 'customer_updates',
    who: 'Past customers, first Tuesday of January. Respects the 14-day marketing gap and skips anyone with an open booking.',
    subject: 'A home gym and home office, ready for January',
    preheader: 'Treadmills, bikes and standing desks assembled at a set price.',
    body: [
      eyebrow('New Year setup'),
      h1('Ready for the new year'),
      greeting('Dana'),
      p('If a treadmill, exercise bike or standing desk arrived over the holidays, we can assemble it and set it up where you want it.'),
      photo(img('real-fitness-home-gym.jpg'), 'A home gym with an elliptical, an exercise bike and a cable machine, set up by an AssembleAtEase pro.'),
      priceList([
        { label: 'Treadmill assembly', price: '$219' },
        { label: 'Exercise bike', price: '$179' },
        { label: 'Standing desk, electric', price: '$199' },
        { label: 'Monitor arm, added to a desk', price: '$39' },
      ]),
      small('Prices are set before you book, plus sales tax. Your pro brings the tools; have the item and all its parts on site.', { bottom: 20 }),
      button('Book a setup', `${SITE}/book?service=fitness&${utm('seasonal_new_year', '2027-01')}`),
    ].join(''),
  },

  /* (i) Customer AssembleCash reminder */
  {
    slug: 'customer-assemblecash-expiring',
    audience: 'customer',
    category: 'account',
    who: 'Customers with at least $1 of AssembleCash, 30 days and again 7 days before it expires.',
    subject: '$18.40 of AssembleCash expires on January 21',
    preheader: 'Use it on your next booking, up to $20 per booking.',
    body: [
      eyebrow('AssembleCash'),
      h1('$18.40 of AssembleCash expires on January 21'),
      greeting('Priya'),
      p('You earned AssembleCash on your TV mounting service in July. Here is your balance.'),
      moneyTable({
        rows: [
          { label: 'Available AssembleCash', amount: 1840 },
          { label: 'Expires', text: 'Thu, Jan 21, 2027' },
          { label: 'Use per booking', text: 'Up to $20.00' },
        ],
      }),
      steps([
        { title: 'Book any service', body: 'Choose your service and time as usual.' },
        { title: 'Use your credit at checkout', body: 'Enter the email you booked with and we send you a one-time code. Your credit comes off the total.' },
      ]),
      small('AssembleCash is booking credit. It has no cash value and cannot be withdrawn.', { bottom: 20 }),
      button('Book and use your credit', `${SITE}/book?${utm('assemblecash_expiring', '30d')}`),
    ].join(''),
  },

  /* (j) Customer referral */
  {
    slug: 'customer-referral',
    audience: 'customer',
    category: 'customer_updates',
    who: 'Customers 21 to 30 days after a completed job they rated 4 or 5, or left unrated with no case. Replaces the current 3-week follow-up. Reward amount is a placeholder until the owner sets it.',
    subject: 'Give a friend $20 off their first booking',
    preheader: 'When their job is complete, you get $20 in AssembleCash.',
    body: [
      eyebrow('Refer a friend'),
      h1('Know someone setting up a new room?'),
      greeting('Dana'),
      p('If a friend has furniture to assemble, a TV to mount or a new home to set up, share your personal link with them.'),
      steps([
        { title: 'Share your link', body: 'Send it by text or email, or post it wherever you like.' },
        { title: 'Your friend books', body: 'Their $20 comes off at checkout on their first booking.' },
        { title: 'You get $20 in AssembleCash', body: 'It is added to your balance when their job is complete, and we email you when it is.' },
      ]),
      linkBox('assembleatease.com/r/DANA-R7K2'),
      button('Share your link', `${SITE}/refer?code=DANA-R7K2&${utm('referral', 'day21')}`, { bottom: 18 }),
      small(`One reward per friend. AssembleCash expires 180 days after it is added. ${link('Referral terms', `${SITE}/terms#referrals`)}`),
    ].join(''),
  },

  /* (k) Customer win-back */
  {
    slug: 'customer-win-back',
    audience: 'customer',
    category: 'customer_updates',
    who: 'Past customers 90 days after their last completed job, with nothing booked. A second note at 180 days is the last before seasonal mail stops.',
    subject: 'Spring projects, assembled in an afternoon',
    preheader: 'Playsets, trampolines and patio storage, plus $12.75 of AssembleCash on your account.',
    body: [
      eyebrow('Spring setup'),
      h1('Spring projects, assembled in an afternoon'),
      greeting('Dana'),
      p('It has been a few months since your last service. If your spring plans include the backyard, here are three projects at set prices.'),
      photo(img('real-outdoor-covered-patio.jpg'), 'A covered patio with outdoor furniture assembled by an AssembleAtEase pro.'),
      priceList([
        { label: 'Swing set or backyard playset', price: '$349' },
        { label: 'Trampoline, up to 10 ft', price: '$319' },
        { label: 'Deck box or outdoor storage bench', price: '$109' },
      ]),
      callout({
        title: 'You have $12.75 of AssembleCash',
        body: 'It comes off your next booking at checkout, and it expires on May 3, 2027.',
      }),
      button('See outdoor services', `${SITE}/book?service=outdoor&${utm('win_back', '90d')}`),
    ].join(''),
  },
];

export function buildAll(outDir = HERE) {
  const written = [];
  for (const m of MOCKUPS) {
    const html = renderEmail({ title: m.subject, preheader: m.preheader, body: m.body, audience: m.audience, category: m.category });
    const file = path.join(outDir, `${m.slug}.html`);
    fs.writeFileSync(file, html, 'utf8');
    written.push({ ...m, file, bytes: Buffer.byteLength(html) });
  }
  return written;
}

const escAttr = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * A gallery of every mockup. mode 'src' links each iframe to the HTML file next to
 * the gallery; mode 'srcdoc' embeds the HTML so the page works on its own anywhere.
 */
export function writeGallery(outFile, { mode = 'src', built = buildAll() } = {}) {
  const groups = [['Easers', built.filter((m) => m.audience === 'easer')], ['Customers', built.filter((m) => m.audience === 'customer')]];
  const card = (m) => {
    const frame = mode === 'srcdoc'
      ? `<iframe title="${escAttr(m.subject)}" srcdoc="${escAttr(fs.readFileSync(m.file, 'utf8'))}" loading="lazy"></iframe>`
      : `<iframe title="${escAttr(m.subject)}" src="${escAttr(path.basename(m.file))}" loading="lazy"></iframe>`;
    return `<figure>
      <figcaption>
        <p class="who">${escAttr(m.who)}</p>
        <p class="meta"><strong>Subject:</strong> ${escAttr(m.subject)}<br><strong>Preview text:</strong> ${escAttr(m.preheader)}</p>
      </figcaption>
      ${frame}
    </figure>`;
  };
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AssembleAtEase engagement email mockups</title>
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600&family=DM+Serif+Display&display=swap" rel="stylesheet">
<style>
  body{margin:0;background:#F7F6F2;color:#334155;font-family:'DM Sans','Helvetica Neue',Arial,sans-serif}
  header{max-width:1240px;margin:0 auto;padding:48px 24px 8px}
  h1{font-family:'DM Serif Display',Georgia,serif;font-weight:400;color:#0D1117;font-size:36px;margin:0 0 8px}
  h2{font-family:'DM Serif Display',Georgia,serif;font-weight:400;color:#0D1117;font-size:26px;margin:40px 0 16px}
  header p{margin:0;max-width:760px;line-height:1.6}
  main{max-width:1240px;margin:0 auto;padding:0 24px 64px}
  .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:28px}
  figure{margin:0;background:#fff;border:1px solid #E3E1DA;border-radius:10px;overflow:hidden;border-top:4px solid #00BFFF}
  figcaption{padding:16px 18px 12px;border-bottom:1px solid #E3E1DA}
  .who{margin:0 0 8px;color:#0D1117;font-weight:600;line-height:1.5}
  .meta{margin:0;font-size:14px;line-height:1.55;color:#526277}
  iframe{display:block;width:100%;height:760px;border:0;background:#F7F6F2}
</style>
</head>
<body>
<header>
  <h1>Engagement email mockups</h1>
  <p>Eleven emails in the new AssembleAtEase email design. Sample people and catalog prices. Each caption says who receives it and when. Program: docs/decisions/2026-12-22-engagement-email-program.md.</p>
</header>
<main>
${groups.map(([name, list]) => `<h2>${name}</h2><div class="grid">${list.map(card).join('')}</div>`).join('')}
</main>
</body>
</html>
`;
  fs.writeFileSync(outFile, html, 'utf8');
  return outFile;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const built = buildAll();
  for (const w of built) {
    console.log(`${w.slug}.html  ${(w.bytes / 1024).toFixed(1)} KB`);
  }
  console.log(writeGallery(path.join(HERE, 'index.html'), { built }));
}

