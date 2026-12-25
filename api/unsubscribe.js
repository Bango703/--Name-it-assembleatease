import { getSupabase } from './_supabase.js';
import {
  normalizeEmail, verifyUnsubToken, verifyScopedToken, categoryUnsubscribeScope, makeUnsubToken, emailPreferencesUrl,
} from './_broadcast.js';
import { isPreferenceCategory, setCategoryPreference, unsubscribeAll } from './_email-preferences.js';
import { categoryUnsubscribedPage, messagePage, allUnsubscribedPage, PAGE_COPY } from './_email-preferences-page.js';

// Public one-click unsubscribe. Both GET (link click) and POST (List-Unsubscribe-Post
// one-click from Gmail/Yahoo) are honored. Token-gated so only a valid link from
// an email we sent can suppress an address. On success the address is added to
// email_suppressions (unsubscribeAll, the one writer: a spam complaint is never
// overwritten) and removed from marketing opt-ins, and every future marketing
// email is refused for it in sendEmail.
//
// With c=<category> (a link from an engagement email, signed for that one
// category), only that category is turned off (email_preferences, migration
// 147); a customer who turns off Customer Updates gets no marketing email from
// any sender. The page offers "stop all marketing email" and the preference
// page. Before migration 147 a category link stops all marketing email
// instead, so an unsubscribe always works.
export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');

  const email = normalizeEmail(req.query?.e || req.body?.e || '');
  const token = String(req.query?.t || req.body?.t || '');
  const category = String(req.query?.c || req.body?.c || '');

  if (category) return unsubscribeCategory(res, email, token, category);

  if (!email || !verifyUnsubToken(email, token)) {
    // Never confirm or deny whether the address exists; just fail closed.
    return res.status(400).send(messagePage(PAGE_COPY.invalidTitle, PAGE_COPY.invalidBody));
  }

  try {
    // Idempotent: re-clicking the link is fine.
    const result = await unsubscribeAll(getSupabase(), email, { source: 'one_click', reason: 'unsubscribe' });
    if (!result.ok) {
      console.error('unsubscribe suppression write failed:', result.error);
      return res.status(500).send(messagePage(PAGE_COPY.errorTitle, PAGE_COPY.errorBody));
    }
    return res.status(200).send(allUnsubscribedPage());
  } catch (err) {
    console.error('unsubscribe handler error:', err?.message || err);
    return res.status(500).send(messagePage(PAGE_COPY.errorTitle, PAGE_COPY.errorBody));
  }
}

async function unsubscribeCategory(res, email, token, category) {
  if (!email || !isPreferenceCategory(category) || !verifyScopedToken(email, categoryUnsubscribeScope(category), token)) {
    return res.status(400).send(messagePage(PAGE_COPY.invalidTitle, PAGE_COPY.invalidBody));
  }
  try {
    const result = await setCategoryPreference(getSupabase(), email, category, true, { source: 'one_click' });
    if (!result.ok) {
      console.error('unsubscribe category write failed:', result.error);
      return res.status(500).send(messagePage(PAGE_COPY.errorTitle, PAGE_COPY.errorBody));
    }
    return res.status(200).send(categoryUnsubscribedPage({
      category, email, allToken: makeUnsubToken(email), preferencesUrl: emailPreferencesUrl(email),
      fallbackAll: result.fallback === 'all',
    }));
  } catch (err) {
    console.error('unsubscribe category handler error:', err?.message || err);
    return res.status(500).send(messagePage(PAGE_COPY.errorTitle, PAGE_COPY.errorBody));
  }
}
