import { callOutreachModel } from './_outreach-ai.js';
import { PARTNER_ANGLES } from './_outreach-facts.js';

/**
 * The research agent: reads a partner's own website and says who they are,
 * whether they fit, what is specific about them, and where to write.
 *
 * Nothing it says is taken on trust. An email must be one the pages (or the
 * lead record) actually show; every specific must quote the text it came from;
 * a contact name must appear on the page. Anything the model invents is dropped
 * here, so the writer can only ever cite what the business says about itself.
 */

const FETCH_TIMEOUT_MS = 8000;
const MAX_BYTES = 600_000;
const MAX_PAGE_TEXT = 12_000;
const USER_AGENT = 'Mozilla/5.0 (compatible; AssembleAtEase/1.0; +https://www.assembleatease.com)';
const SUBPAGE = /contact|about|team|staff|leasing|resident|our-company|who-we-are|agents?\b|management/i;

// Placeholder, platform and asset addresses a page carries that reach nobody.
const JUNK_EMAIL = /(example\.(com|org)|domain\.com|email\.com|yourname|yourdomain|sentry|wixpress|godaddy|squarespace|wordpress|\.png$|\.jpe?g$|\.gif$|\.webp$|\.svg$|@2x|noreply|no-reply|donotreply|privacy@|abuse@|dmca@)/i;
// Template addresses a site builder leaves in a footer.
const PLACEHOLDER_DOMAINS = new Set(['company.com', 'yourcompany.com', 'website.com', 'yourwebsite.com', 'mysite.com', 'test.com', 'mail.com', 'site.com']);
// Small businesses often use a personal mailbox; those are theirs too.
const PERSONAL_MAIL = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'aol.com', 'live.com', 'msn.com', 'me.com', 'att.net', 'sbcglobal.net', 'protonmail.com']);
const ROLE_LOCAL = /^(info|contact|hello|leasing|office|manager|management|admin|sales|team|support|inquiries|inquiry|frontdesk|team)$/i;

export function safePublicUrl(raw) {
  let url;
  try { url = new URL(/^https?:\/\//i.test(String(raw || '')) ? String(raw) : `https://${raw}`); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return null;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':')) return null; // bare IPs, IPv6
  return url;
}

function registrable(host) {
  const parts = String(host || '').toLowerCase().replace(/^www\./, '').split('.');
  return parts.slice(-2).join('.');
}

export function pageText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr|section)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&#39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

/** Contact addresses a page shows, junk removed, the business's own domain first. */
export function extractEmails(html, siteHost) {
  const source = String(html || '')
    .replace(/\s*(\[|\()\s*at\s*(\]|\))\s*/gi, '@')
    .replace(/\s*(\[|\()\s*dot\s*(\]|\))\s*/gi, '.');
  const found = new Set();
  for (const m of source.matchAll(/mailto:([^"'?>\s]+)/gi)) found.add(decodeURIComponent(m[1]));
  for (const m of source.matchAll(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi)) found.add(m[0]);
  const site = registrable(siteHost);
  const siteLabel = site.split('.')[0];
  // The business's own domain, a short form of it (twomen.com for
  // twomenandatruck.com), or a personal mailbox. An address at an unrelated
  // company's domain (a vendor, a template, a namesake) reaches the wrong people.
  const ours = domain => {
    const label = domain.split('.')[0];
    return domain === site || PERSONAL_MAIL.has(domain)
      || (label.length >= 5 && siteLabel.length >= 5 && (siteLabel.startsWith(label) || label.startsWith(siteLabel)));
  };
  return [...found]
    .map(e => e.trim().toLowerCase().replace(/[.,;:]+$/, ''))
    .filter(e => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(e) && e.length <= 80 && !JUNK_EMAIL.test(e))
    .filter(e => {
      const domain = registrable(e.split('@')[1]);
      return !PLACEHOLDER_DOMAINS.has(domain) && ours(domain);
    })
    .sort((a, b) => {
      const score = e => (registrable(e.split('@')[1]) === site ? 2 : 0) + (ROLE_LOCAL.test(e.split('@')[0]) ? 1 : 0);
      return score(b) - score(a);
    });
}

export function subpageLinks(html, base) {
  const out = [];
  for (const m of String(html || '').matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const [, href, label] = m;
    if (!SUBPAGE.test(href) && !SUBPAGE.test(pageText(label))) continue;
    let url;
    try { url = new URL(href, base); } catch { continue; }
    if (registrable(url.hostname) !== registrable(base.hostname) || !['http:', 'https:'].includes(url.protocol)) continue;
    url.hash = '';
    if (!out.includes(url.href) && url.href !== base.href) out.push(url.href);
  }
  return out.slice(0, 2);
}

async function fetchPage(url, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' }, redirect: 'follow', signal: controller.signal });
    if (!res.ok) return null;
    const finalUrl = safePublicUrl(res.url || url);
    if (!finalUrl) return null;
    const type = String(res.headers?.get?.('content-type') || 'text/html');
    if (!/html|text/i.test(type)) return null;
    const html = (await res.text()).slice(0, MAX_BYTES);
    return { url: finalUrl, html };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The website's home page and up to two contact or about pages. */
export async function readSite(website, fetchImpl = fetch) {
  const start = safePublicUrl(website);
  if (!start) return { pages: [], emails: [], text: '' };
  const home = await fetchPage(start.href, fetchImpl);
  if (!home) return { pages: [], emails: [], text: '' };
  const pages = [home];
  for (const link of subpageLinks(home.html, home.url)) {
    const page = await fetchPage(link, fetchImpl);
    if (page) pages.push(page);
  }
  const emails = [...new Set(pages.flatMap(p => extractEmails(p.html, home.url.hostname)))];
  const text = pages.map(p => `[${p.url.href}]\n${pageText(p.html)}`).join('\n\n').slice(0, MAX_PAGE_TEXT);
  return { pages: pages.map(p => p.url.href), emails, text };
}

const RESEARCH_SCHEMA = {
  type: 'object',
  properties: {
    fit: { type: 'boolean' },
    fit_reason: { type: 'string' },
    summary: { type: 'string' },
    specifics: {
      type: 'array',
      items: {
        type: 'object',
        properties: { fact: { type: 'string' }, evidence: { type: 'string' } },
        required: ['fact', 'evidence'],
        additionalProperties: false,
      },
    },
    contact_email: { type: 'string' },
    contact_name: { type: 'string' },
    angle: { type: 'string' },
  },
  required: ['fit', 'fit_reason', 'summary', 'specifics', 'contact_email', 'contact_name', 'angle'],
  additionalProperties: false,
};

const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

function leadFacts(partner) {
  return [
    `Business: ${partner.name}`,
    `Kind: ${partner.kind} (${PARTNER_ANGLES[partner.kind]?.who || partner.kind})`,
    partner.category ? `Listed category: ${partner.category}` : null,
    partner.city ? `City: ${partner.city}` : null,
    partner.address ? `Address: ${partner.address}` : null,
    partner.rating != null ? `Google rating: ${partner.rating} from ${partner.review_count ?? 'an unknown number of'} reviews` : null,
  ].filter(Boolean).join('\n');
}

/**
 * Research one partner. Returns the columns to save:
 * { outreach_state, email, email_source, contact_name, research, researched_at, outreach_error }.
 */
export async function researchPartner({ client, partner, fetchImpl = fetch, now = () => new Date() }) {
  const site = partner.website ? await readSite(partner.website, fetchImpl) : { pages: [], emails: [], text: '' };
  const listed = partner.email ? [String(partner.email).trim().toLowerCase()] : [];
  const candidates = [...new Set([...listed, ...site.emails])];
  const facts = leadFacts(partner);
  const userText = [
    'Research this business for a partnership email.',
    '',
    '<lead_record>', facts, '</lead_record>',
    '',
    `<email_addresses_found>${candidates.join(', ') || 'none'}</email_addresses_found>`,
    '',
    '<website_text>', site.text || '(no website text could be read)', '</website_text>',
    '',
    'Answer:',
    `- fit: is this really ${PARTNER_ANGLES[partner.kind]?.who || 'this kind of business'}, serving customers around its city in Texas, and still operating? fit_reason: one short line.`,
    '- summary: one sentence on what they do, in plain words.',
    '- specifics: up to 3 concrete things about this business a short email could mention (a neighborhood, a community name, a service they offer, who they serve). Each with evidence: the exact words from the lead record or website text it came from.',
    '- contact_email: the best address to reach whoever handles partnerships, copied exactly from the list found, or "" if none fits.',
    '- contact_name: a named person in a relevant role (owner, manager, broker, leasing manager), exactly as written on the page, or "".',
    '- angle: one or two sentences on what this specific business gains from sending its customers to us.',
  ].join('\n');

  const { output, model } = await callOutreachModel(client, { userText, schema: RESEARCH_SCHEMA, effort: 'low', maxTokens: 2000 });
  const sourceText = norm(`${facts}\n${site.text}`);
  const specifics = (Array.isArray(output.specifics) ? output.specifics : [])
    .filter(s => s && norm(s.evidence).length >= 4 && sourceText.includes(norm(s.evidence)))
    .slice(0, 3)
    .map(s => ({ fact: String(s.fact).slice(0, 200), evidence: String(s.evidence).slice(0, 200) }));
  const email = String(output.contact_email || '').trim().toLowerCase();
  const chosen = candidates.includes(email) ? email : (candidates[0] || null);
  const contactName = output.contact_name && norm(site.text).includes(norm(output.contact_name))
    ? String(output.contact_name).slice(0, 80) : null;

  const research = {
    fit: output.fit === true,
    fitReason: String(output.fit_reason || '').slice(0, 200),
    summary: String(output.summary || '').slice(0, 300),
    specifics,
    angle: String(output.angle || '').slice(0, 400),
    pages: site.pages,
    model,
  };
  const state = !research.fit ? 'not_a_fit' : !chosen ? 'no_email' : 'ready';
  return {
    outreach_state: state,
    email: chosen || partner.email || null,
    email_source: chosen ? (listed.includes(chosen) ? (partner.email_source || 'maps') : 'website') : (partner.email_source || null),
    contact_name: contactName,
    research,
    researched_at: now().toISOString(),
    outreach_error: null,
  };
}
