/**
 * Email design system prototype for AssembleAtEase engagement email.
 *
 * This is the reference implementation of the layout described in
 * docs/decisions/2026-12-22-engagement-email-program.md ("Email design system").
 * It is deliberately self-contained (no imports from api/) so the mockups can be
 * rendered without touching any sending code. The build step promotes it to
 * api/_email-layout.js and makes ensureEmailShell() in api/_email.js call it, so
 * there is one frame for every email the platform sends.
 *
 * Rules this file holds:
 *   - tokens come from the /book page (warm paper, ink, sky as a FILL with ink text)
 *   - DM Serif Display headings / DM Sans body, each with a client-safe fallback
 *   - 600px column held in Outlook by a ghost table, fluid below 620px
 *   - one bulletproof button (VML for Outlook), at least 48px tall
 *   - money is a real data table, amounts right-aligned with tabular figures
 *   - every layout table is role="presentation"
 *   - nothing below 12px; body copy never below 16px
 */

export const TOKENS = Object.freeze({
  paper: '#F7F6F2',
  card: '#FFFFFF',
  line: '#E3E1DA',
  ink: '#0D1117',
  body: '#334155',
  label: '#526277',
  sky: '#00BFFF',
  onSky: '#002B3A',
  skyDark: '#0099CC',
  tint: '#E8F7FE',
  tintLine: '#CDEBF8',
  link: '#006E94',
  warnBg: '#FFF4E0',
  warnInk: '#7A4B00',
  failBg: '#FDECEC',
  failInk: '#9B1C1C',
});

export const DARK = Object.freeze({
  paper: '#0B1620',
  card: '#111C27',
  ink: '#E8EDF2',
  body: '#C9D3DD',
  label: '#9FB0C2',
  line: '#22303D',
  link: '#7FDBFF',
  tint: '#0F2A38',
});

export const SERIF = "'DM Serif Display', Georgia, 'Times New Roman', serif";
export const SANS = "'DM Sans', 'Helvetica Neue', Helvetica, Arial, sans-serif";

export const SITE = 'https://www.assembleatease.com';
export const LOGO_URL = `${SITE}/images/favicon-96.png`;

/** The same default api/_broadcast.js businessPostalAddress() returns (matches terms.html). */
export const POSTAL_ADDRESS = '9169 W State St #3847, Garden City, ID 83714';
export const PHONE = '(979) 232-5139';
export const SUPPORT_EMAIL = 'service@assembleatease.com';

const T = TOKENS;

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** $1,234.50 / -$5.00. Amounts are cents, as every money value on the platform is. */
export function money(cents) {
  const n = Math.round(Number(cents) || 0);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
}

const pres = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';

/* ---------- text components ---------- */

export function eyebrow(text) {
  return `<p class="c-label" style="margin:0 0 10px;font-family:${SANS};font-size:12px;line-height:16px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:${T.label}">${esc(text)}</p>`;
}

export function h1(text) {
  return `<h1 class="c-ink h1" style="margin:0 0 14px;font-family:${SERIF};font-size:30px;line-height:36px;font-weight:400;color:${T.ink}">${esc(text)}</h1>`;
}

export function h2(text, { top = 32 } = {}) {
  return `<h2 class="c-ink" style="margin:${top}px 0 12px;font-family:${SERIF};font-size:22px;line-height:28px;font-weight:400;color:${T.ink}">${esc(text)}</h2>`;
}

export function lead(html) {
  return `<p class="c-body" style="margin:0 0 20px;font-family:${SANS};font-size:17px;line-height:27px;color:${T.body}">${html}</p>`;
}

export function p(html, { bottom = 16 } = {}) {
  return `<p class="c-body" style="margin:0 0 ${bottom}px;font-family:${SANS};font-size:16px;line-height:26px;color:${T.body}">${html}</p>`;
}

export function small(html, { bottom = 0 } = {}) {
  return `<p class="c-label" style="margin:0 0 ${bottom}px;font-family:${SANS};font-size:14px;line-height:22px;color:${T.label}">${html}</p>`;
}

export function link(label, href) {
  return `<a class="c-link" href="${esc(href)}" style="color:${T.link};text-decoration:underline">${esc(label)}</a>`;
}

export function greeting(name) {
  return p(`Hi ${esc(name)},`);
}

/* ---------- structural components ---------- */

/** Two or three figures on the light tint. Stacks to one column under 620px. */
export function statRow(stats) {
  const width = Math.floor(100 / stats.length);
  const cells = stats.map((s, i) => {
    const sep = i === 0 ? '' : `border-left:1px solid ${T.tintLine};`;
    return `<td class="stack stat-cell${i === 0 ? '' : ' stack-sep bd-tint'}" width="${width}%" valign="top" style="${sep}padding:18px 16px 16px;">
      <p class="c-label" style="margin:0 0 6px;font-family:${SANS};font-size:12px;line-height:16px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:${T.label}">${esc(s.label)}</p>
      <p class="c-ink stat-value" style="margin:0;font-family:${SERIF};font-size:30px;line-height:34px;color:${T.ink};font-variant-numeric:tabular-nums">${esc(s.value)}</p>
      ${s.note ? `<p class="c-label" style="margin:6px 0 0;font-family:${SANS};font-size:13px;line-height:18px;color:${T.label}">${esc(s.note)}</p>` : ''}
    </td>`;
  }).join('');
  return `<table ${pres} width="100%" class="bg-tint" style="background:${T.tint};border-radius:6px;margin:4px 0 8px;"><tr>${cells}</tr></table>`;
}

/**
 * The money table. A real data table: label left, amount right, never wrapping.
 * rows: [{ label, note?, amount (cents) | text, status? }]
 * total: { label, amount }
 */
export function moneyTable({ caption, rows, total, footnote }) {
  const body = rows.map((r) => {
    const amount = r.text != null ? esc(r.text) : money(r.amount);
    const status = r.status ? `<br><span class="${r.statusTone === 'warn' ? '' : 'c-label'}" style="font-size:13px;line-height:18px;font-weight:500;color:${r.statusTone === 'warn' ? T.warnInk : T.label}">${esc(r.status)}</span>` : '';
    return `<tr>
      <th scope="row" align="left" class="c-body bd-line" style="padding:12px 12px 12px 0;border-top:1px solid ${T.line};font-family:${SANS};font-size:15px;line-height:22px;font-weight:${r.emphasis ? 600 : 400};color:${r.emphasis ? T.ink : T.body};text-align:left">${esc(r.label)}${r.note ? `<br><span class="c-label" style="font-size:13px;line-height:18px;color:${T.label}">${esc(r.note)}</span>` : ''}</th>
      <td align="right" class="c-ink bd-line" style="padding:12px 0;border-top:1px solid ${T.line};font-family:${SANS};font-size:15px;line-height:22px;font-weight:600;color:${T.ink};text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;vertical-align:top">${amount}${status}</td>
    </tr>`;
  }).join('');
  const totalRow = total ? `<tr>
      <th scope="row" align="left" class="c-ink bd-ink" style="padding:14px 12px 4px 0;border-top:2px solid ${T.ink};font-family:${SANS};font-size:17px;line-height:24px;font-weight:600;color:${T.ink};text-align:left">${esc(total.label)}</th>
      <td align="right" class="c-ink bd-ink" style="padding:14px 0 4px;border-top:2px solid ${T.ink};font-family:${SANS};font-size:17px;line-height:24px;font-weight:600;color:${T.ink};text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums">${money(total.amount)}</td>
    </tr>` : '';
  const cap = caption ? `<caption style="text-align:left;padding:0 0 8px;font-family:${SANS};font-size:12px;line-height:16px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:${T.label}" class="c-label">${esc(caption)}</caption>` : '';
  return `<table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;margin:8px 0 ${footnote ? 8 : 20}px">${cap}<tbody>${body}${totalRow}</tbody></table>${footnote ? small(footnote, { bottom: 20 }) : ''}`;
}

/** One callout per email. tone: info | warn | fail */
export function callout({ title, body, tone = 'info' }) {
  const bg = tone === 'warn' ? T.warnBg : tone === 'fail' ? T.failBg : T.tint;
  const edge = tone === 'warn' ? '#E8A33D' : tone === 'fail' ? T.failInk : T.sky;
  const titleInk = tone === 'warn' ? T.warnInk : tone === 'fail' ? T.failInk : T.ink;
  return `<table ${pres} width="100%" style="margin:8px 0 24px"><tr><td class="${tone === 'info' ? 'bg-tint' : ''}" style="background:${bg};border-left:4px solid ${edge};border-radius:6px;padding:16px 20px">
    ${title ? `<p class="c-ink" style="margin:0 0 4px;font-family:${SANS};font-size:15px;line-height:22px;font-weight:600;color:${titleInk}">${esc(title)}</p>` : ''}
    <p class="c-body" style="margin:0;font-family:${SANS};font-size:15px;line-height:24px;color:${T.body}">${body}</p>
  </td></tr></table>`;
}

/** Bulletproof button: VML roundrect for Outlook, padded link everywhere else. Centred (api/_email-layout.js). */
export function button(label, href, { width = 280, top = 8, bottom = 8 } = {}) {
  const safeHref = esc(href);
  return `<table ${pres} width="100%" style="margin:${top}px 0 ${bottom}px"><tr><td align="center" style="text-align:center">
<table ${pres} align="center" class="btn-table" style="margin:0 auto"><tr><td align="center" bgcolor="${T.sky}" style="border-radius:6px;background:${T.sky}">
<!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${safeHref}" style="height:48px;v-text-anchor:middle;width:${width}px;" arcsize="13%" stroke="f" fillcolor="${T.sky}"><w:anchorlock/><center style="color:${T.onSky};font-family:Arial,sans-serif;font-size:16px;font-weight:bold;">${esc(label)}</center></v:roundrect><![endif]-->
<!--[if !mso]><!--><a href="${safeHref}" class="btn-a" style="display:inline-block;padding:14px 28px;font-family:${SANS};font-size:16px;line-height:20px;font-weight:600;color:${T.onSky};text-decoration:none;border-radius:6px;background:${T.sky};mso-hide:all">${esc(label)}</a><!--<![endif]-->
</td></tr></table>
</td></tr></table>`;
}

/** Numbered steps: a 28px tint circle with the number, then title + body. */
export function steps(items) {
  const rows = items.map((it, i) => `<tr>
    <td valign="top" width="40" style="padding:0 12px 18px 0">
      <table ${pres}><tr><td class="bg-tint c-ink" width="28" height="28" align="center" style="width:28px;height:28px;border-radius:14px;background:${T.tint};font-family:${SANS};font-size:14px;line-height:28px;font-weight:600;color:${T.ink}">${i + 1}</td></tr></table>
    </td>
    <td valign="top" style="padding:2px 0 18px">
      ${it.title ? `<p class="c-ink" style="margin:0 0 2px;font-family:${SANS};font-size:16px;line-height:24px;font-weight:600;color:${T.ink}">${esc(it.title)}</p>` : ''}
      <p class="c-body" style="margin:0;font-family:${SANS};font-size:15px;line-height:24px;color:${T.body}">${it.body}</p>
    </td>
  </tr>`).join('');
  return `<table ${pres} width="100%" style="margin:4px 0 8px">${rows}</table>`;
}

/** Bullets as a small sky-blue square. */
export function bullets(items) {
  const rows = items.map((html) => `<tr>
    <td valign="top" width="22" style="padding:9px 0 10px"><table ${pres}><tr><td width="7" height="7" style="width:7px;height:7px;background:${T.sky};font-size:0;line-height:0">&nbsp;</td></tr></table></td>
    <td valign="top" class="c-body" style="padding:0 0 10px;font-family:${SANS};font-size:16px;line-height:26px;color:${T.body}">${html}</td>
  </tr>`).join('');
  return `<table ${pres} width="100%" style="margin:0 0 16px">${rows}</table>`;
}

/**
 * Schedule rows (upcoming jobs, holiday dates): a date block on the left,
 * details in the middle, an optional right-aligned figure.
 */
export function scheduleRows(items) {
  const rows = items.map((it, i) => `<tr>
    <td valign="top" width="64" class="bd-line" style="padding:14px 14px 14px 0;${i ? `border-top:1px solid ${T.line};` : ''}">
      <table ${pres}><tr><td class="bg-tint" align="center" width="52" style="width:52px;background:${T.tint};border-radius:6px;padding:6px 0 7px">
        <p class="c-label" style="margin:0;font-family:${SANS};font-size:12px;line-height:14px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:${T.label}">${esc(it.month)}</p>
        <p class="c-ink" style="margin:0;font-family:${SERIF};font-size:24px;line-height:28px;color:${T.ink}">${esc(it.day)}</p>
      </td></tr></table>
    </td>
    <td valign="top" class="bd-line" style="padding:14px 12px 14px 0;${i ? `border-top:1px solid ${T.line};` : ''}">
      <p class="c-ink" style="margin:0 0 2px;font-family:${SANS};font-size:16px;line-height:24px;font-weight:600;color:${T.ink}">${esc(it.title)}</p>
      <p class="c-label" style="margin:0;font-family:${SANS};font-size:14px;line-height:21px;color:${T.label}">${esc(it.detail)}</p>
    </td>
    ${it.figure != null ? `<td valign="top" align="right" class="bd-line" style="padding:14px 0;${i ? `border-top:1px solid ${T.line};` : ''}white-space:nowrap">
      <p class="c-ink" style="margin:0 0 2px;font-family:${SANS};font-size:16px;line-height:24px;font-weight:600;color:${T.ink};font-variant-numeric:tabular-nums">${esc(it.figure)}</p>
      ${it.figureNote ? `<p class="c-label" style="margin:0;font-family:${SANS};font-size:13px;line-height:18px;color:${T.label}">${esc(it.figureNote)}</p>` : ''}
    </td>` : ''}
  </tr>`).join('');
  return `<table ${pres} width="100%" style="margin:0 0 16px">${rows}</table>`;
}

/** A customer quote (review). Serif, with the attribution as a label. */
export function quote({ text, by, rating }) {
  return `<table ${pres} width="100%" style="margin:4px 0 24px"><tr><td class="bd-line" style="border:1px solid ${T.line};border-radius:6px;padding:20px 22px">
    ${rating ? `<p class="c-label" style="margin:0 0 8px;font-family:${SANS};font-size:12px;line-height:16px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:${T.label}">${esc(rating)}</p>` : ''}
    <p class="c-ink" style="margin:0 0 10px;font-family:${SERIF};font-size:20px;line-height:28px;color:${T.ink}">&ldquo;${esc(text)}&rdquo;</p>
    <p class="c-label" style="margin:0;font-family:${SANS};font-size:14px;line-height:20px;color:${T.label}">${esc(by)}</p>
  </td></tr></table>`;
}

/** A real job photo. Fluid, rounded, with alt text; never text inside the image. */
export function photo(src, alt) {
  return `<table ${pres} width="100%" style="margin:0 0 24px"><tr><td>
    <img src="${esc(src)}" alt="${esc(alt)}" width="520" class="fluid" style="display:block;width:100%;max-width:520px;height:auto;border:0;border-radius:6px;outline:none;text-decoration:none">
  </td></tr></table>`;
}

/** A row of two or three priced items (catalog prices only). */
export function priceList(items) {
  return moneyTable({ rows: items.map((it) => ({ label: it.label, note: it.note, text: it.price })) });
}

/** A copyable personal link (referral). */
export function linkBox(url) {
  return `<table ${pres} width="100%" style="margin:4px 0 16px"><tr><td class="bd-line" style="border:1px dashed ${T.skyDark};border-radius:6px;padding:14px 16px;font-family:${SANS};font-size:16px;line-height:22px;font-weight:600;color:${T.ink};word-break:break-all" align="center"><span class="c-ink">${esc(url)}</span></td></tr></table>`;
}

export function divider({ top = 8, bottom = 24 } = {}) {
  return `<table ${pres} width="100%" style="margin:${top}px 0 ${bottom}px"><tr><td class="bd-line" style="border-top:1px solid ${T.line};font-size:0;line-height:0">&nbsp;</td></tr></table>`;
}

/* ---------- frame ---------- */

function signOff() {
  return `<p class="c-body" style="margin:28px 0 0;font-family:${SANS};font-size:16px;line-height:26px;color:${T.body}">Best regards,<br><span class="c-ink" style="font-weight:600;color:${T.ink}">The AssembleAtEase Team</span></p>`;
}

/**
 * audience: 'easer' | 'customer'
 * category: 'transactional' | 'account' | 'easer_updates' | 'customer_updates'
 *   transactional  no unsubscribe (receipts, payouts, job notices)
 *   account        a preference link only (weekly statement, credit balance)
 *   *_updates      commercial: Email preferences + Unsubscribe + List-Unsubscribe headers
 */
function footer({ audience, category, unsubscribeUrl, preferencesUrl }) {
  const reason = audience === 'easer'
    ? (category === 'easer_updates'
      ? 'You are receiving this Easer Update as an AssembleAtEase Easer. Unsubscribing does not stop job offers, payout notices or tax forms.'
      : 'You are receiving this as an AssembleAtEase Easer.')
    : (category === 'customer_updates'
      ? 'You are receiving this as an AssembleAtEase customer.'
      : 'You are receiving this about your bookings with AssembleAtEase.');
  const fl = (label, href) => `<a class="c-label" href="${esc(href)}" style="color:${T.label};text-decoration:underline">${esc(label)}</a>`;
  const links = [];
  if (category !== 'transactional') links.push(fl('Email preferences', preferencesUrl));
  if (category === 'easer_updates' || category === 'customer_updates') {
    links.push(fl(audience === 'easer' ? 'Unsubscribe from Easer Updates' : 'Unsubscribe', unsubscribeUrl));
  }
  const fs = `margin:0 0 8px;font-family:${SANS};font-size:12px;line-height:18px;color:${T.label}`;
  return `<tr><td align="center" class="footer-pad" style="padding:28px 40px 40px">
    <p class="c-ink" style="margin:0 0 10px;font-family:${SERIF};font-size:16px;line-height:20px;color:${T.ink}">AssembleAtEase</p>
    <p class="c-label" style="${fs}">AssembleAtEase LLC &middot; ${esc(POSTAL_ADDRESS)}</p>
    <p class="c-label" style="${fs}"><a class="c-label" href="tel:+19792325139" style="color:${T.label};text-decoration:none">${PHONE}</a> &middot; <a class="c-label" href="mailto:${SUPPORT_EMAIL}" style="color:${T.label};text-decoration:none">${SUPPORT_EMAIL}</a> &middot; <a class="c-label" href="${SITE}" style="color:${T.label};text-decoration:none">assembleatease.com</a></p>
    <p class="c-label" style="${fs};margin-top:14px">${reason}</p>
    ${links.length ? `<p class="c-label" style="${fs};margin-bottom:0">${links.join(' &middot; ')}</p>` : ''}
  </td></tr>`;
}

function header() {
  return `<tr><td class="card-pad" style="padding:28px 40px 0">
    <table ${pres}><tr>
      <td valign="middle" width="60" style="padding-right:12px"><table ${pres}><tr><td width="48" height="48" align="center" valign="middle" bgcolor="#FFFFFF" style="width:48px;height:48px;background:#FFFFFF;border-radius:12px"><img src="${LOGO_URL}" width="44" height="44" alt="AssembleAtEase" style="display:block;width:44px;height:44px;border:0;outline:none"></td></tr></table></td>
      <td valign="middle"><span class="c-ink" style="font-family:${SERIF};font-size:21px;line-height:24px;color:${T.ink}">AssembleAtEase</span></td>
    </tr></table>
  </td></tr>
  <tr><td class="card-pad" style="padding:20px 40px 0"><table ${pres} width="100%"><tr><td class="bd-line" style="border-top:1px solid ${T.line};font-size:0;line-height:0">&nbsp;</td></tr></table></td></tr>`;
}

const PREHEADER_FILL = '&#8199;&#65279;&#847; '.repeat(60);

/**
 * The whole document. body is the HTML between header and sign-off.
 */
export function renderEmail({ title, preheader, body, audience, category, signOff: withSignOff = true }) {
  const unsubscribeUrl = `${SITE}/api/unsubscribe?c=${audience === 'easer' ? 'easer_updates' : 'customer_updates'}&e=sample&t=signed-token`;
  const preferencesUrl = `${SITE}/email-preferences?e=sample&t=signed-token`;
  return `<!DOCTYPE html>
<html lang="en" dir="ltr" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${esc(title)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:AllowPNG/><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript>
<style>table,td,th,p,a,span{font-family:Arial,Helvetica,sans-serif !important}h1,h2{font-family:Georgia,serif !important}</style><![endif]-->
<!--[if !mso]><!--><link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600&amp;family=DM+Serif+Display&amp;display=swap" rel="stylesheet"><!--<![endif]-->
<style>
  :root{color-scheme:light dark;supported-color-schemes:light dark}
  body{margin:0;padding:0;width:100% !important;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}
  table{border-collapse:collapse;mso-table-lspace:0;mso-table-rspace:0}
  img{-ms-interpolation-mode:bicubic}
  a[x-apple-data-detectors]{color:inherit !important;text-decoration:none !important}
  @media screen and (max-width:620px){
    .card-pad{padding-left:24px !important;padding-right:24px !important}
    .content-pad{padding:28px 24px 32px !important}
    .footer-pad{padding:24px 24px 32px !important}
    .h1{font-size:26px !important;line-height:32px !important}
    .stack{display:block !important;width:100% !important;box-sizing:border-box}
    .stack-sep{border-left:0 !important;border-top:1px solid ${T.tintLine} !important}
    .stat-cell{padding:12px 16px !important}
    .stat-value{font-size:24px !important;line-height:28px !important}
    .btn-table{width:100% !important}
    .btn-a{display:block !important;text-align:center}
    .outer-pad{padding:16px 10px !important}
  }
  @media (prefers-color-scheme:dark){
    .bg-paper{background:${DARK.paper} !important}
    .bg-card{background:${DARK.card} !important}
    .bg-tint{background:${DARK.tint} !important}
    .c-ink{color:${DARK.ink} !important}
    .c-body{color:${DARK.body} !important}
    .c-label{color:${DARK.label} !important}
    .c-link{color:${DARK.link} !important}
    .bd-line{border-color:${DARK.line} !important}
    .bd-tint{border-color:#1E3A4A !important}
    .bd-ink{border-color:${DARK.ink} !important}
  }
  [data-ogsc] .c-ink{color:${DARK.ink} !important}
  [data-ogsc] .c-body{color:${DARK.body} !important}
  [data-ogsc] .c-label{color:${DARK.label} !important}
  [data-ogsc] .c-link{color:${DARK.link} !important}
  [data-ogsb] .bg-paper{background:${DARK.paper} !important}
  [data-ogsb] .bg-card{background:${DARK.card} !important}
  [data-ogsb] .bg-tint{background:${DARK.tint} !important}
</style>
</head>
<body class="bg-paper" style="margin:0;padding:0;background:${T.paper}">
<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;color:${T.paper}">${esc(preheader)}${PREHEADER_FILL}</div>
<table ${pres} width="100%" class="bg-paper" style="background:${T.paper}"><tr><td align="center" class="outer-pad" style="padding:32px 16px">
<!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->
<div style="max-width:600px;margin:0 auto">
  <table ${pres} width="100%" class="bg-card" style="background:${T.card};border-radius:8px;border-top:4px solid ${T.sky}">
    ${header()}
    <tr><td class="content-pad" style="padding:32px 40px 40px;text-align:left">
      ${body}
      ${withSignOff ? signOff() : ''}
    </td></tr>
  </table>
  <table ${pres} width="100%">${footer({ audience, category, unsubscribeUrl, preferencesUrl })}</table>
</div>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body>
</html>
`;
}
