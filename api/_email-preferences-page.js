/**
 * The pages a person sees after an email link: the preference page
 * (api/email-preferences.js) and the category unsubscribe page
 * (api/unsubscribe.js with c=). Customer-facing words: they follow
 * api/_customer-language.js and the copy rules (fact and action, no reasons).
 *
 * Brand: warm paper, ink text, sky blue only as a button fill with an ink
 * label (the email layout's tokens).
 */
import { TOKENS, esc, SITE, SUPPORT_EMAIL, LEGAL_NAME, footerPostalAddress } from './_email-layout.js';
import { PREFERENCE_CATEGORIES } from './_email-preferences.js';

export const PAGE_COPY = Object.freeze({
  invalidTitle: 'This link does not work',
  invalidBody: `Open the link in a more recent email from us, or email ${SUPPORT_EMAIL} and we will update your preferences.`,
  errorTitle: 'Something went wrong',
  errorBody: 'Your change was not saved. Try again in a few minutes.',
  categoryDoneTitle: 'You are unsubscribed',
  allDoneTitle: 'You are unsubscribed from marketing email',
  allDoneBody: 'You will no longer receive marketing email from AssembleAtEase.',
  bookingMailNote: 'Emails about your bookings, payments and receipts still arrive.',
  stopAllLabel: 'Stop all marketing email',
  managePreferences: 'Manage email preferences',
  prefsTitle: 'Email preferences',
  prefsIntro: 'Choose the emails you want from AssembleAtEase.',
  prefsSave: 'Save preferences',
  prefsSaved: 'Your preferences are saved.',
  prefsAllOff: 'You have stopped all marketing email.',
  prefsAllOffCategories: 'All of these are off:',
  prefsAllOn: 'Receive marketing email again',
  prefsComplaint: 'To receive these emails again, reply to any email from us.',
  prefsAllLabel: 'Stop all marketing email from AssembleAtEase',
});

const STYLE = `body{margin:0;background:${TOKENS.paper};color:${TOKENS.ink};font-family:'DM Sans','Helvetica Neue',Helvetica,Arial,sans-serif}
.card{max-width:540px;margin:48px auto;background:${TOKENS.card};border:1px solid ${TOKENS.line};border-radius:14px;padding:32px}
h1{font-size:22px;line-height:1.3;margin:0 0 12px;color:${TOKENS.ink}}
p{color:${TOKENS.body};line-height:1.6;font-size:15px;margin:0 0 12px}
.note{font-size:13px;color:${TOKENS.label}}
.row{display:flex;gap:12px;align-items:flex-start;padding:14px 0;border-top:1px solid ${TOKENS.line}}
.row input{margin-top:4px;width:18px;height:18px}
.row strong{display:block;color:${TOKENS.ink};font-size:15px}
.row span{display:block;color:${TOKENS.body};font-size:14px;line-height:1.5}
.btn{display:inline-block;background:${TOKENS.sky};color:${TOKENS.onSky};font-weight:700;font-size:15px;border:0;border-radius:10px;padding:12px 22px;cursor:pointer;text-decoration:none}
.quiet{display:inline-block;background:transparent;color:${TOKENS.ink};font-size:14px;border:1px solid ${TOKENS.line};border-radius:10px;padding:10px 18px;cursor:pointer;text-decoration:none}
.status{background:${TOKENS.tint};border:1px solid ${TOKENS.tintLine};border-radius:10px;padding:12px 14px;margin:0 0 16px;color:${TOKENS.ink};font-size:14px}
a{color:${TOKENS.ink}}
footer{max-width:540px;margin:0 auto 40px;padding:0 32px;font-size:12px;line-height:1.6;color:${TOKENS.label}}`;

/** A complete page. body is html built here (values escaped by the caller). */
export function preferencePage(title, bodyHtml) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)} · AssembleAtEase</title>
<style>${STYLE}</style></head>
<body><main class="card"><h1>${esc(title)}</h1>${bodyHtml}</main>
<footer>${esc(LEGAL_NAME)} · ${esc(footerPostalAddress())} · <a href="${SITE}">assembleatease.com</a></footer></body></html>`;
}

export function messagePage(title, message) {
  return preferencePage(title, `<p>${esc(message)}</p><p><a class="quiet" href="${SITE}">Return to AssembleAtEase</a></p>`);
}

/** After "stop all marketing email" (a link without c=, or the category page's button). */
export function allUnsubscribedPage() {
  return preferencePage(PAGE_COPY.allDoneTitle, `<p>${esc(PAGE_COPY.allDoneBody)}</p><p class="note">${esc(PAGE_COPY.bookingMailNote)}</p><p><a class="quiet" href="${SITE}">Return to AssembleAtEase</a></p>`);
}

const hidden = (name, value) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;

/**
 * After a one-click category link: what stopped, and two next steps (stop all
 * marketing email, or open the preference page).
 */
export function categoryUnsubscribedPage({ category, email, allToken, preferencesUrl, fallbackAll = false }) {
  if (fallbackAll) return allUnsubscribedPage();
  const label = PREFERENCE_CATEGORIES[category]?.label || 'these emails';
  const body = [
    `<p>You will no longer receive ${esc(/^(?:AssembleCash|Easer)\b/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1))} from AssembleAtEase.</p>`,
    `<p class="note">${esc(PAGE_COPY.bookingMailNote)}</p>`,
    `<form method="post" action="/api/unsubscribe" style="margin:20px 0 12px">${hidden('e', email)}${hidden('t', allToken)}<button class="quiet" type="submit">${esc(PAGE_COPY.stopAllLabel)}</button></form>`,
    `<p><a class="btn" href="${esc(preferencesUrl)}">${esc(PAGE_COPY.managePreferences)}</a></p>`,
  ].join('');
  return preferencePage(PAGE_COPY.categoryDoneTitle, body);
}

/**
 * The preference page. state: readPreferenceState(); categories: the keys
 * shown; saved: show the saved line.
 */
export function preferencesFormPage({ email, token, state, categories, saved = false, message = null }) {
  // While all marketing email is stopped, every category is off: the page
  // says so in one line and shows no boxes that read as still on.
  const rows = state.suppressed
    ? `<div class="row"><div><strong>${esc(PAGE_COPY.prefsAllOffCategories)}</strong><span>${esc(categories.map(key => PREFERENCE_CATEGORIES[key]?.label).filter(Boolean).join(', '))}.</span></div></div>`
    : categories.map(key => {
      const c = PREFERENCE_CATEGORIES[key];
      const on = !state.categories?.[key]?.optedOut;
      const locked = state.categories?.[key]?.source === 'complaint' && !on;
      return `<label class="row"><input type="checkbox" name="keep_${esc(key)}" value="1"${on ? ' checked' : ''}${locked ? ' disabled' : ''}><div><strong>${esc(c.label)}</strong><span>${esc(c.description)}</span></div></label>`;
    }).join('');
  const status = [
    saved ? `<div class="status">${esc(PAGE_COPY.prefsSaved)}</div>` : '',
    message ? `<div class="status">${esc(message)}</div>` : '',
    state.suppressed ? `<div class="status">${esc(PAGE_COPY.prefsAllOff)}${state.suppressedReason === 'complaint' ? ` ${esc(PAGE_COPY.prefsComplaint)}` : ''}</div>` : '',
  ].join('');
  const allControl = state.suppressed
    ? (state.suppressedReason === 'complaint' ? '' : `<label class="row"><input type="checkbox" name="resume_all" value="1"><div><strong>${esc(PAGE_COPY.prefsAllOn)}</strong></div></label>`)
    : `<label class="row"><input type="checkbox" name="stop_all" value="1"><div><strong>${esc(PAGE_COPY.prefsAllLabel)}</strong><span>${esc(PAGE_COPY.bookingMailNote)}</span></div></label>`;
  const body = [
    status,
    state.suppressed ? `<p class="note">${esc(PAGE_COPY.bookingMailNote)}</p>` : `<p>${esc(PAGE_COPY.prefsIntro)}</p>`,
    `<p class="note">${esc(email)}</p>`,
    `<form method="post" action="/api/email-preferences">${hidden('e', email)}${hidden('t', token)}${hidden('form', '1')}`,
    rows,
    allControl,
    `<p style="margin-top:20px"><button class="btn" type="submit">${esc(PAGE_COPY.prefsSave)}</button></p></form>`,
  ].join('');
  return preferencePage(PAGE_COPY.prefsTitle, body);
}
