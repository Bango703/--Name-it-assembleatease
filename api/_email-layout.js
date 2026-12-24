/**
 * The professional email layout (approved design:
 * docs/decisions/2026-12-22-engagement-email-program.md, "Email design system";
 * reference implementation docs/mockups/engagement-emails/email-layout-prototype.mjs).
 *
 * PR A scope: only the owner-sent Easer notices (api/_easer-notices.js) use
 * this frame. Every existing transactional email keeps ensureEmailShell() in
 * api/_email.js until PR B moves them here, one reviewed change at a time.
 *
 * What this file holds, and nothing else does:
 *   - the email colour tokens (warm paper, ink-navy text, sky #00BFFF used as a
 *     FILL with ink text on it, never as text on white)
 *   - DM Serif Display headings and DM Sans body, loaded by @font-face, each
 *     with a client-safe fallback (Georgia, Helvetica/Arial)
 *   - a 600px column held in Outlook by a ghost table, fluid below 620px
 *   - one bulletproof button (VML for Outlook), at least 48px tall
 *   - links in ink, underlined (owner decision 2026-12-22: no new link hex)
 *   - a dark-mode palette and a logo on its own white tile, so it reads on both
 *   - every layout table is role="presentation"; nothing below 12px; body 16px
 *   - every value placed in the document goes through esc()
 *
 * The sign-off is NOT written here. The document carries EMAIL_SIGN_OFF_SLOT and
 * sendEmail() puts the one shared sign-off in it (api/_email.js,
 * scripts/test-email-signoff.mjs). The .sign-off rules below dress it in this
 * layout's type and dark-mode colours.
 */
import { EMAIL_SIGN_OFF_SLOT } from './_email.js';
import { businessPostalAddress } from './_broadcast.js';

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
  warnBg: '#FFF4E0',
  warnEdge: '#E8A33D',
  warnInk: '#7A4B00',
  failBg: '#FDECEC',
  failInk: '#9B1C1C',
});

/** Dark-mode values, applied by class under prefers-color-scheme and Outlook's data-ogsc. */
export const DARK = Object.freeze({
  paper: '#0B1620',
  card: '#111C27',
  ink: '#E8EDF2',
  body: '#C9D3DD',
  label: '#9FB0C2',
  line: '#22303D',
  tint: '#0F2A38',
  tintLine: '#1E3A4A',
});

export const SERIF = "'DM Serif Display', Georgia, 'Times New Roman', serif";
export const SANS = "'DM Sans', 'Helvetica Neue', Helvetica, Arial, sans-serif";

export const SITE = 'https://www.assembleatease.com';
export const LOGO_URL = `${SITE}/images/favicon-96.png`;
export const PHONE = '(979) 232-5139';
export const PHONE_HREF = 'tel:+19792325139';
export const SUPPORT_EMAIL = 'service@assembleatease.com';
export const LEGAL_NAME = 'AssembleAtEase LLC';

// The latin subsets Google Fonts serves for the weights used here (fonts.gstatic.com
// is already in the site's font-src). A client that ignores @font-face falls back.
const FONT_FACE = `@font-face{font-family:'DM Sans';font-style:normal;font-weight:400 600;font-display:swap;src:url(https://fonts.gstatic.com/s/dmsans/v17/rP2Yp2ywxg089UriI5-g4vlH9VoD8Cmcqbu0-K4.woff2) format('woff2')}
  @font-face{font-family:'DM Serif Display';font-style:normal;font-weight:400;font-display:swap;src:url(https://fonts.gstatic.com/s/dmserifdisplay/v17/-nFnOHM81r4j6k0gjAW3mujVU2B2G_Bx0g.woff2) format('woff2')}`;

const T = TOKENS;
const pres = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';

/** Escapes text and attribute values (both quote kinds). */
export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** $1,234.50 / -$5.00. Amounts are cents, as every money value on the platform is. */
export function money(cents) {
  const n = Math.round(Number(cents) || 0);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  const dollars = Math.floor(abs / 100).toLocaleString('en-US');
  return `${sign}$${dollars}.${String(abs % 100).padStart(2, '0')}`;
}

/** The mailing address printed in every footer, without a repeated company name. */
export function footerPostalAddress() {
  return businessPostalAddress().replace(/^\s*assembleatease\s+llc\s*,?\s*/i, '').trim();
}

/* ---------- text components ----------
 * Functions that take `text` escape it. Functions that take `html` place it as
 * written: the caller builds that html from these components, link() and
 * strong(), which escape their own values. */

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

export function strong(text) {
  return `<strong class="c-ink" style="font-weight:600;color:${T.ink}">${esc(text)}</strong>`;
}

/** Links are ink and underlined: the underline, not a colour, says "link". */
export function link(label, href) {
  return `<a class="c-link" href="${esc(href)}" style="color:${T.ink};text-decoration:underline">${esc(label)}</a>`;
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
 * rows: [{ label, note?, amount (cents) | text, status?, statusTone?, emphasis? }]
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
  const cap = caption ? `<caption class="c-label" style="text-align:left;padding:0 0 8px;font-family:${SANS};font-size:12px;line-height:16px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:${T.label}">${esc(caption)}</caption>` : '';
  return `<table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;margin:8px 0 ${footnote ? 8 : 20}px">${cap}<tbody>${body}${totalRow}</tbody></table>${footnote ? small(esc(footnote), { bottom: 20 }) : ''}`;
}

/** One callout per email. tone: info | warn | fail. body is html. */
export function callout({ title, body, tone = 'info' }) {
  const bg = tone === 'warn' ? T.warnBg : tone === 'fail' ? T.failBg : T.tint;
  const edge = tone === 'warn' ? T.warnEdge : tone === 'fail' ? T.failInk : T.sky;
  const titleInk = tone === 'warn' ? T.warnInk : tone === 'fail' ? T.failInk : T.ink;
  return `<table ${pres} width="100%" style="margin:8px 0 24px"><tr><td class="${tone === 'info' ? 'bg-tint' : ''}" style="background:${bg};border-left:4px solid ${edge};border-radius:6px;padding:16px 20px">
    ${title ? `<p class="${tone === 'info' ? 'c-ink' : ''}" style="margin:0 0 4px;font-family:${SANS};font-size:15px;line-height:22px;font-weight:600;color:${titleInk}">${esc(title)}</p>` : ''}
    <p class="${tone === 'info' ? 'c-body' : ''}" style="margin:0;font-family:${SANS};font-size:15px;line-height:24px;color:${T.body}">${body}</p>
  </td></tr></table>`;
}

/** Bulletproof button: VML roundrect for Outlook, a padded link everywhere else.
 * Sky is the fill; the label is ink on it (8.9:1), never white (2.1:1).
 * Centred in the column in every client: a full-width cell with align="center"
 * holds the button table (Outlook desktop and clients that drop <style>), and
 * the button table carries align="center" and margin auto for the rest. Under
 * 620px the .btn-table / .btn-a rules make it full width, as designed. */
export function button(label, href, { width = 280, top = 8, bottom = 8 } = {}) {
  const safeHref = esc(href);
  return `<table ${pres} width="100%" style="margin:${top}px 0 ${bottom}px"><tr><td align="center" style="text-align:center">
<table ${pres} align="center" class="btn-table" style="margin:0 auto"><tr><td align="center" bgcolor="${T.sky}" style="border-radius:6px;background:${T.sky}">
<!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${safeHref}" style="height:48px;v-text-anchor:middle;width:${Number(width) || 280}px;" arcsize="13%" stroke="f" fillcolor="${T.sky}"><w:anchorlock/><center style="color:${T.onSky};font-family:Arial,sans-serif;font-size:16px;font-weight:bold;">${esc(label)}</center></v:roundrect><![endif]-->
<!--[if !mso]><!--><a href="${safeHref}" class="btn-a" style="display:inline-block;padding:14px 28px;font-family:${SANS};font-size:16px;line-height:20px;font-weight:600;color:${T.onSky};text-decoration:none;border-radius:6px;background:${T.sky};mso-hide:all">${esc(label)}</a><!--<![endif]-->
</td></tr></table>
</td></tr></table>`;
}

/** Numbered steps: a 28px tint circle with the number, then title + body (html). */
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

/** Bullets as a small sky-blue square. Each item is html. */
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

/** A copyable personal link (referral). */
export function linkBox(url) {
  return `<table ${pres} width="100%" style="margin:4px 0 16px"><tr><td class="bd-line" style="border:1px dashed ${T.skyDark};border-radius:6px;padding:14px 16px;font-family:${SANS};font-size:16px;line-height:22px;font-weight:600;color:${T.ink};word-break:break-all" align="center"><span class="c-ink">${esc(url)}</span></td></tr></table>`;
}

export function divider({ top = 8, bottom = 24 } = {}) {
  return `<table ${pres} width="100%" style="margin:${top}px 0 ${bottom}px"><tr><td class="bd-line" style="border-top:1px solid ${T.line};font-size:0;line-height:0">&nbsp;</td></tr></table>`;
}

/* ---------- frame ---------- */

function header() {
  return `<tr><td class="card-pad" style="padding:28px 40px 0">
    <table ${pres}><tr>
      <td valign="middle" width="60" style="padding-right:12px"><table ${pres}><tr><td width="48" height="48" align="center" valign="middle" bgcolor="#FFFFFF" style="width:48px;height:48px;background:#FFFFFF;border-radius:12px"><img src="${LOGO_URL}" width="44" height="44" alt="AssembleAtEase" style="display:block;width:44px;height:44px;border:0;outline:none"></td></tr></table></td>
      <td valign="middle"><span class="c-ink" style="font-family:${SERIF};font-size:21px;line-height:24px;color:${T.ink}">AssembleAtEase</span></td>
    </tr></table>
  </td></tr>
  <tr><td class="card-pad" style="padding:20px 40px 0"><table ${pres} width="100%"><tr><td class="bd-line" style="border-top:1px solid ${T.line};font-size:0;line-height:0">&nbsp;</td></tr></table></td></tr>`;
}

/**
 * footerNote: why this reader is receiving this email (plain text).
 * footerLinks: [{ label, href }] for preference and unsubscribe links. None for
 * transactional and operational mail.
 */
function footer({ footerNote, footerLinks = [] }) {
  const fs = `margin:0 0 8px;font-family:${SANS};font-size:12px;line-height:18px;color:${T.label}`;
  const fl = ({ label, href }) => `<a class="c-label" href="${esc(href)}" style="color:${T.label};text-decoration:underline">${esc(label)}</a>`;
  const plain = (label, href) => `<a class="c-label" href="${esc(href)}" style="color:${T.label};text-decoration:none">${esc(label)}</a>`;
  return `<tr><td align="center" class="footer-pad" style="padding:28px 40px 40px">
    <p class="c-ink" style="margin:0 0 10px;font-family:${SERIF};font-size:16px;line-height:20px;color:${T.ink}">AssembleAtEase</p>
    <p class="c-label" style="${fs}">${esc(LEGAL_NAME)} · ${esc(footerPostalAddress())}</p>
    <p class="c-label" style="${fs}">${plain(PHONE, PHONE_HREF)} · ${plain(SUPPORT_EMAIL, `mailto:${SUPPORT_EMAIL}`)} · ${plain('assembleatease.com', SITE)}</p>
    ${footerNote ? `<p class="c-label" style="${fs};margin-top:14px">${esc(footerNote)}</p>` : ''}
    ${footerLinks.length ? `<p class="c-label" style="${fs};margin-bottom:0">${footerLinks.map(fl).join(' · ')}</p>` : ''}
  </td></tr>`;
}

// Hidden characters after the preheader stop the inbox preview from pulling in
// the header and body text that follow it.
const PREHEADER_FILL = '&#8199;&#65279;&#847; '.repeat(60);

/**
 * The whole document.
 *   title      the <title> (usually the subject)
 *   preheader  the inbox preview line
 *   body       html between the header and the sign-off, built from the components above
 *   footerNote why the reader receives it
 *   footerLinks preference / unsubscribe links (none for operational mail)
 *   signOff    false leaves the sign-off slot out (owner mail)
 */
export function renderEmailDocument({ title, preheader, body, footerNote = '', footerLinks = [], signOff = true }) {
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
<style>
  ${FONT_FACE}
  :root{color-scheme:light dark;supported-color-schemes:light dark}
  body{margin:0;padding:0;width:100% !important;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}
  table{border-collapse:collapse;mso-table-lspace:0;mso-table-rspace:0}
  img{-ms-interpolation-mode:bicubic}
  a[x-apple-data-detectors]{color:inherit !important;text-decoration:none !important}
  .sign-off p{margin:28px 0 0 !important;font-family:${SANS} !important;font-size:16px !important;line-height:26px !important;color:${T.body} !important}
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
    .c-link{color:${DARK.ink} !important}
    .sign-off p{color:${DARK.body} !important}
    .bd-line{border-color:${DARK.line} !important}
    .bd-tint{border-color:${DARK.tintLine} !important}
    .bd-ink{border-color:${DARK.ink} !important}
  }
  [data-ogsc] .c-ink{color:${DARK.ink} !important}
  [data-ogsc] .c-body{color:${DARK.body} !important}
  [data-ogsc] .c-label{color:${DARK.label} !important}
  [data-ogsc] .c-link{color:${DARK.ink} !important}
  [data-ogsc] .sign-off p{color:${DARK.body} !important}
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
    <tr><td class="content-pad" style="padding:32px 40px 40px;text-align:left;font-family:${SANS};color:${T.body}">
      ${body}
      ${signOff ? `<div class="sign-off c-body" style="font-family:${SANS};font-size:16px;line-height:26px;color:${T.body}">${EMAIL_SIGN_OFF_SLOT}</div>` : ''}
    </td></tr>
  </table>
  <table ${pres} width="100%">${footer({ footerNote, footerLinks })}</table>
</div>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table>
</body>
</html>
`;
}
