import { getSupabase } from './_supabase.js';
import { normalizeEmail, verifyScopedToken, EMAIL_PREFERENCES_SCOPE } from './_broadcast.js';
import {
  CUSTOMER_PREFERENCE_CATEGORIES, PREFERENCE_CATEGORIES, readPreferenceState, setCategoryPreference,
  unsubscribeAll, resubscribeAll,
} from './_email-preferences.js';
import { preferencesFormPage, messagePage, PAGE_COPY } from './_email-preferences-page.js';

/**
 * GET  /api/email-preferences?e=&t=   the preference page for one address
 * POST /api/email-preferences         the page's form (e, t, keep_<category>, stop_all, resume_all)
 *
 * Signed: t is the address's preference token (api/_broadcast.js
 * emailPreferencesUrl), so a link opens only its own address's page. The rules
 * live in api/_email-preferences.js; booking, payment and receipt email is
 * never affected by anything here.
 */
export function createEmailPreferencesHandler({ getSb = getSupabase } = {}) {
  return async function handler(req, res) {
    if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const form = formFields(req);
    const email = normalizeEmail(req.query?.e || form.e || '');
    const token = String(req.query?.t || form.t || '');
    if (!email || !verifyScopedToken(email, EMAIL_PREFERENCES_SCOPE, token)) {
      return res.status(400).send(messagePage(PAGE_COPY.invalidTitle, PAGE_COPY.invalidBody));
    }
    const sb = getSb();
    try {
      const categories = await categoriesFor(sb, email);
      let state = await readPreferenceState(sb, email);
      if (!state.ok) return res.status(503).send(messagePage(PAGE_COPY.errorTitle, PAGE_COPY.errorBody));
      if (req.method === 'GET' || form.form !== '1') {
        return res.status(200).send(preferencesFormPage({ email, token, state, categories }));
      }

      let message = null;
      if (form.stop_all === '1' && !state.suppressed) {
        const all = await unsubscribeAll(sb, email, { source: 'preference_center', reason: 'unsubscribe' });
        if (!all.ok) return res.status(503).send(messagePage(PAGE_COPY.errorTitle, PAGE_COPY.errorBody));
      } else if (state.suppressed) {
        // While all marketing email is stopped the boxes are locked; only "receive again" counts.
        if (form.resume_all === '1') {
          const resumed = await resubscribeAll(sb, email);
          if (!resumed.ok && resumed.complaint) message = PAGE_COPY.prefsComplaint;
          else if (!resumed.ok) return res.status(503).send(messagePage(PAGE_COPY.errorTitle, PAGE_COPY.errorBody));
        }
      } else {
        for (const key of categories) {
          const current = state.categories[key] || { optedOut: false, source: null };
          if (current.optedOut && current.source === 'complaint') continue;
          const wantOff = form[`keep_${key}`] !== '1';
          if (wantOff === current.optedOut) continue;
          const result = await setCategoryPreference(sb, email, key, wantOff, { source: 'preference_center' });
          if (!result.ok && result.complaint) { message = PAGE_COPY.prefsComplaint; continue; }
          if (!result.ok) return res.status(503).send(messagePage(PAGE_COPY.errorTitle, PAGE_COPY.errorBody));
          if (result.fallback === 'all') { message = PAGE_COPY.allDoneBody; break; }
        }
      }
      state = await readPreferenceState(sb, email);
      if (!state.ok) return res.status(503).send(messagePage(PAGE_COPY.errorTitle, PAGE_COPY.errorBody));
      return res.status(200).send(preferencesFormPage({ email, token, state, categories, saved: !message, message }));
    } catch (error) {
      console.error('[email-preferences] failed:', error?.message || error);
      return res.status(500).send(messagePage(PAGE_COPY.errorTitle, PAGE_COPY.errorBody));
    }
  };
}

/** The form body, parsed or not (Vercel parses url-encoded bodies; a test may pass a string). */
function formFields(req) {
  if (req.method !== 'POST') return {};
  const body = req.body;
  if (body && typeof body === 'object') return Object.fromEntries(Object.entries(body).map(([k, v]) => [k, Array.isArray(v) ? String(v[0]) : String(v ?? '')]));
  if (typeof body === 'string') return Object.fromEntries(new URLSearchParams(body));
  return {};
}

/** Customer categories for everyone; Easer categories too for an Easer's address. */
async function categoriesFor(sb, email) {
  const keys = [...CUSTOMER_PREFERENCE_CATEGORIES];
  try {
    const { data, error } = await sb.from('profiles').select('id').eq('role', 'assembler').eq('email', email).limit(1);
    if (!error && data?.length) {
      keys.push(...Object.values(PREFERENCE_CATEGORIES).filter(c => c.audience === 'easer').map(c => c.key));
    }
  } catch (error) {
    console.error('[email-preferences] Easer lookup failed:', error?.message || error);
  }
  return keys;
}

export default createEmailPreferencesHandler();
