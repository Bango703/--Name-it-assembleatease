import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyPage, PAGE_TYPE_RULES } from './lib/page-governance.mjs';
import { searchIndexPolicyFor } from './lib/search-index-policy.mjs';
import { TITLE_MAX } from './lib/seo-title.mjs';

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)));
const BASE_URL = 'https://www.assembleatease.com';
const SERVICE_PREFIXES = [
  'furniture-assembly',
  'tv-mounting',
  'smart-home-installation',
  'fitness-equipment-assembly',
  'office-furniture-assembly',
  'playset-assembly',
];
const SERVICE_CONTENT_RULES = {
  // Check useful scope information without requiring a repeated SEO synonym list.
  'furniture-assembly': { heading: 'Furniture assembly planning', topics: [
    ['furniture item examples', /\b(?:beds?|dressers?|wardrobes?|desks?)\b/i],
    ['item identification', /\b(?:model|brand|product link)\b/i],
    ['item quantity', /\b(?:items?|quantity|count)\b/i],
    ['building access', /\b(?:access|parking|stairs|entry|loading)\b/i],
    ['assembly preparation', /\b(?:room|boxes|hardware|instructions)\b/i],
  ] },
  'tv-mounting': { heading: 'TV mounting planning', topics: [
    ['TV size', /\b(?:screen|TV) size\b/i],
    ['mount requirements', /\bmount\b/i],
    ['wall surface', /\b(?:wall material|wall surface|drywall|brick|stone|tile)\b/i],
    ['soundbar scope', /\bsoundbars?\b/i],
    ['cable scope', /\b(?:cable|cord)\b/i],
  ] },
  'smart-home-installation': { heading: 'Smart home installation planning', topics: [
    ['device identification', /\b(?:model|brand)\b/i],
    ['doorbells', /\bdoorbells?\b/i],
    ['thermostats', /\bthermostats?\b/i],
    ['cameras and locks', /\bcameras?\b[\s\S]*\blocks?\b|\blocks?\b[\s\S]*\bcameras?\b/i],
    ['power or compatibility', /\b(?:power|wiring|compatib\w*)\b/i],
    ['network or account preparation', /\b(?:Wi-Fi|accounts?|hubs?)\b/i],
  ] },
  'fitness-equipment-assembly': { heading: 'Fitness equipment assembly planning', terms: ['fitness equipment assembly service', 'gym equipment assembly', 'treadmill assembly', 'elliptical assembly', 'squat rack assembly', 'home gyms'] },
  'office-furniture-assembly': { heading: 'Office furniture assembly planning', terms: ['office furniture assembly service', 'installation', 'standing desk assembly', 'conference table assembly', 'workstation setups'] },
  'playset-assembly': { heading: 'Playset and outdoor assembly planning', topics: [
    ['kit identification', /\b(?:model|product|kit)\b/i],
    ['playsets and trampolines', /\bplaysets?\b[\s\S]*\btrampolines?\b|\btrampolines?\b[\s\S]*\bplaysets?\b/i],
    ['gazebos', /\bgazebos?\b/i],
    ['footprint or clearance', /\b(?:dimensions|footprint|clearance\w*)\b/i],
    ['surface or anchoring', /\b(?:surface|base|anchor\w*)\b/i],
    ['access or site preparation', /\b(?:access|gate|site|preparation)\b/i],
  ] },
};
const SERVICE_PAGE_RE = new RegExp(`^(${SERVICE_PREFIXES.join('|')})-([a-z-]+)-tx\\.html$`);
// mobile/ is the Easer app project (Capacitor); excluded from deploys by .vercelignore, not a public page.
const EXCLUDED_DIRS = new Set(['.git', '.vercel', '_local_artifacts', 'api', 'assets', 'business-artifacts', 'functions', 'images', 'mobile', 'node_modules', 'output', 'tmp']);
// These public utilities are deliberately absent from search, along with the
// private portals identified by the existing page-governance classification.
const NON_SEARCH_ROUTES = new Set(['/404', '/review', '/track']);
const RETIRED_ROUTES = ['/repairs', '/junk', '/blog/junk-removal-cost-austin', '/blog/home-repairs-diy-vs-hire-austin'];
const ENTITY_PROFILES = [
  'https://www.google.com/maps?cid=7847022131459448801',
  'https://www.facebook.com/people/Assembleatease/61572042722009/',
  'https://www.yelp.com/biz/assembleatease-austin',
  'https://local.yahoo.com/info-233982268-assembleatease-austin/',
  'https://www.bbb.org/us/tx/pflugerville/profile/handyman/assembleatease-0825-1000263161',
  'https://apps.apple.com/us/developer/assembleatease-llc/id6820654963',
];

function listHtmlFiles(dir = ROOT) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
        files.push(...listHtmlFiles(join(dir, entry.name)));
      }
      continue;
    }
    if (entry.name.endsWith('.html')) files.push(join(dir, entry.name));
  }
  return files;
}

function extractOne(html, pattern) {
  return html.match(pattern)?.[1]?.replace(/\s+/g, ' ').trim() || '';
}

function attributes(tag) {
  return Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)]
    .map((match) => [match[1].toLowerCase(), match[2] ?? match[3] ?? match[4]]));
}

function robotRulesForGooglebot(source) {
  const groups = [];
  let group = null;
  for (const line of source.split(/\r?\n/)) {
    const match = line.replace(/#.*/, '').trim().match(/^([\w-]+):\s*(.*)$/);
    if (!match) continue;
    const directive = match[1].toLowerCase();
    const value = match[2].trim();
    if (directive === 'user-agent') {
      if (!group || group.hasRules) {
        group = { agents: [], rules: [], hasRules: false };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase());
    } else if (group && ['allow', 'disallow'].includes(directive)) {
      group.hasRules = true;
      if (value) group.rules.push({ allow: directive === 'allow', pattern: value });
    }
  }
  const specific = groups.filter((entry) => entry.agents.includes('googlebot'));
  return (specific.length ? specific : groups.filter((entry) => entry.agents.includes('*')))
    .flatMap((entry) => entry.rules);
}

function blockedByRobots(pathname, rules) {
  const matches = rules.filter(({ pattern }) => {
    const end = pattern.endsWith('$') ? '$' : '';
    const body = end ? pattern.slice(0, -1) : pattern;
    const expression = body.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp(`^${expression}${end}`).test(pathname);
  }).sort((a, b) => b.pattern.length - a.pattern.length || Number(b.allow) - Number(a.allow));
  return matches.length > 0 && !matches[0].allow;
}

function visibleText(value) {
  return String(value || '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--([\s\S]*?)-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:nbsp|amp|ndash|mdash|rsquo|quot);/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function routeForFile(file) {
  const path = relative(ROOT, file).replaceAll('\\', '/');
  if (path === 'index.html') return '/';
  if (path.endsWith('/index.html')) return `/${path.slice(0, -'/index.html'.length)}`;
  return `/${path.slice(0, -'.html'.length)}`;
}

function routeTargetExists(pathname, routes) {
  if (routes.has(pathname)) return true;
  const withoutSlash = pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname;
  if (routes.has(withoutSlash)) return true;
  const filePath = join(ROOT, decodeURIComponent(pathname).replace(/^\/+/, ''));
  return existsSync(filePath);
}

function collectJsonLd(html, page, issues) {
  const blocks = [];
  for (const match of html.matchAll(/<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/gi)) {
    try {
      blocks.push(JSON.parse(match[1]));
    } catch (error) {
      issues.push(`${page}: invalid JSON-LD (${error.message})`);
    }
  }
  return blocks;
}

function jsonLdNodes(blocks) {
  return blocks.flatMap((block) => Array.isArray(block?.['@graph']) ? block['@graph'] : [block]);
}

function addDuplicateIssues(records, key, label, issues) {
  const values = new Map();
  for (const record of records) {
    const value = record[key];
    if (!value) continue;
    const pages = values.get(value) || [];
    pages.push(record.page);
    values.set(value, pages);
  }
  for (const [value, pages] of values) {
    if (pages.length > 1) issues.push(`Duplicate ${label} on ${pages.join(', ')}: ${value}`);
  }
}

const issues = [];
const htmlFiles = listHtmlFiles();
const routes = new Set(htmlFiles.map(routeForFile));
const serviceFiles = htmlFiles.filter((file) => SERVICE_PAGE_RE.test(relative(ROOT, file).replaceAll('\\', '/')));
const blogFiles = htmlFiles.filter((file) => /^blog\/[^/]+\.html$/.test(relative(ROOT, file).replaceAll('\\', '/')));
const serviceRoutes = new Set(serviceFiles.map(routeForFile));
const sitemap = readFileSync(join(ROOT, 'sitemap.xml'), 'utf8');
const robots = readFileSync(join(ROOT, 'robots.txt'), 'utf8');
const vercelConfig = JSON.parse(readFileSync(join(ROOT, 'vercel.json'), 'utf8'));
const sitemapUrls = [...sitemap.matchAll(/<loc>\s*([^<]*?)\s*<\/loc>/g)].map((match) => match[1].replaceAll('&amp;', '&'));
const sitemapSet = new Set(sitemapUrls);
const sitemapLastmods = new Map(
  [...sitemap.matchAll(/<url>\s*<loc>(https:\/\/www\.assembleatease\.com[^<]*)<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/g)]
    .map((match) => [match[1], match[2]]),
);
const inboundLinks = new Map([...serviceRoutes].map((route) => [route, new Set()]));
const records = [];
const cityServices = new Map();
const localContextsByService = new Map(SERVICE_PREFIXES.map((prefix) => [prefix, new Map()]));
const googlebotRules = robotRulesForGooglebot(robots);
const htmlByRoute = new Map(htmlFiles.map((file) => [routeForFile(file), file]));
let intentionalExclusions = 0;
let policyExclusions = 0;

if (sitemapUrls.length !== sitemapSet.size) issues.push('sitemap.xml contains duplicate URLs.');
if (!sitemap.trimEnd().endsWith('</urlset>')) issues.push('sitemap.xml does not end with </urlset>.');
if (!robots.split(/\r?\n/).some((line) => line.trim() === `Sitemap: ${BASE_URL}/sitemap.xml`)) issues.push('robots.txt is missing the canonical sitemap declaration.');
if (/^\s*Disallow:\s*\/auth\//im.test(robots)) issues.push('robots.txt blocks /auth/, preventing crawlers from observing auth-page noindex directives.');

// Audit the complete submitted inventory, including core, hiring and policy
// pages. A local pass establishes eligibility, never actual Google indexing.
for (const url of sitemapUrls) {
  let parsed;
  try { parsed = new URL(url); } catch { issues.push(`sitemap.xml contains an invalid URL: ${url}.`); continue; }
  if (parsed.origin !== BASE_URL || parsed.search || parsed.hash) issues.push(`sitemap.xml must contain canonical, query-free URLs on ${BASE_URL}: ${url}.`);
  if (!htmlByRoute.has(parsed.pathname)) issues.push(`sitemap.xml references missing HTML page ${url}.`);
  if (blockedByRobots(parsed.pathname, googlebotRules)) issues.push(`sitemap.xml contains a URL blocked for Googlebot by robots.txt: ${url}.`);
  if ((vercelConfig.redirects || []).some((redirect) => redirect.source === parsed.pathname)) issues.push(`sitemap.xml contains a redirect source: ${url}.`);
}

for (const file of htmlFiles) {
  const page = relative(ROOT, file).replaceAll('\\', '/');
  const route = routeForFile(file);
  const expectedUrl = `${BASE_URL}${route}`;
  const html = readFileSync(file, 'utf8').replace(/<!--([\s\S]*?)-->/g, '');
  const metaTags = [...html.matchAll(/<meta\b[^>]*>/gi)].map((match) => attributes(match[0]));
  const noindex = metaTags.some((tag) => ['robots', 'googlebot'].includes(tag.name?.toLowerCase()) && /\b(?:noindex|none)\b/i.test(tag.content || ''));
  const canonicalTags = [...html.matchAll(/<link\b[^>]*>/gi)].map((match) => attributes(match[0])).filter((tag) => tag.rel?.toLowerCase() === 'canonical');
  const visibility = PAGE_TYPE_RULES[classifyPage(page)]?.visibility || 'unknown';
  const excluded = visibility.startsWith('private_') || NON_SEARCH_ROUTES.has(route);
  if (excluded) {
    intentionalExclusions += 1;
    if (sitemapSet.has(expectedUrl)) issues.push(`${page}: private or utility page must stay out of sitemap.xml.`);
    if (!noindex) issues.push(`${page}: private or utility page is missing its intentional noindex directive.`);
    continue;
  }
  // City pages outside the search index policy stay live for customers but
  // are kept out of search (scripts/lib/texas-cities.mjs).
  if (searchIndexPolicyFor(page)?.indexed === false) {
    policyExclusions += 1;
    if (sitemapSet.has(expectedUrl)) issues.push(`${page}: city page outside the search index policy must stay out of sitemap.xml.`);
    if (!/<meta name="robots" content="noindex, follow"\/>/.test(html)) issues.push(`${page}: city page outside the search index policy must declare noindex, follow.`);
    if (canonicalTags.length !== 1 || canonicalTags[0]?.href !== expectedUrl) issues.push(`${page}: page must have exactly one self-referencing canonical.`);
    continue;
  }
  if (visibility === 'unknown') issues.push(`${page}: classify this page in page governance before choosing search visibility.`);
  if (!sitemapSet.has(expectedUrl)) issues.push(`${page}: public page is missing from sitemap.xml.`);
  if (noindex) issues.push(`${page}: public page is marked noindex.`);
  if (canonicalTags.length !== 1 || canonicalTags[0]?.href !== expectedUrl) issues.push(`${page}: public page must have exactly one self-referencing canonical.`);
}

for (const file of htmlFiles.filter((candidate) => relative(ROOT, candidate).replaceAll('\\', '/').startsWith('auth/'))) {
  if (!/<meta\s+name="robots"\s+content="noindex, nofollow"\s*\/?>/i.test(readFileSync(file, 'utf8'))) {
    issues.push(`${relative(ROOT, file)}: auth page must declare noindex, nofollow.`);
  }
}

for (const route of RETIRED_ROUTES) {
  if (routeTargetExists(route, routes)) issues.push(`${route}: retired service route still has a backing file.`);
  if ((vercelConfig.redirects || []).some((redirect) => redirect.source === route)) {
    issues.push(`${route}: retired service route must return 404 instead of redirecting to unrelated content.`);
  }
  if (sitemapSet.has(`${BASE_URL}${route}`)) issues.push(`${route}: retired service route remains in sitemap.xml.`);
}

for (const page of ['index.html', 'about.html']) {
  const jsonLd = collectJsonLd(readFileSync(join(ROOT, page), 'utf8'), page, issues);
  const organization = jsonLd.find((item) => item['@type'] === 'Organization');
  if (!organization) {
    issues.push(`${page}: missing Organization JSON-LD.`);
    continue;
  }
  if (ENTITY_PROFILES.some((profile) => !organization.sameAs?.includes(profile))) issues.push(`${page}: Organization schema is missing a verified entity profile.`);
  if (organization.areaServed?.name !== 'Texas') issues.push(`${page}: Organization schema is missing the Texas service area.`);
  if (organization.contactPoint?.hoursAvailable?.length !== 2) issues.push(`${page}: Organization schema is missing customer-service hours.`);
}

for (const file of htmlFiles) {
  const sourceRoute = routeForFile(file);
  const html = readFileSync(file, 'utf8');
  for (const match of html.matchAll(/href="([^"]+)"/gi)) {
    const href = match[1];
    if (!href.startsWith('/') || href.startsWith('//')) continue;
    const pathname = new URL(href.replaceAll('&amp;', '&'), BASE_URL).pathname;
    if (serviceRoutes.has(pathname) && pathname !== sourceRoute) inboundLinks.get(pathname).add(sourceRoute);
  }
}

for (const file of serviceFiles) {
  const page = relative(ROOT, file).replaceAll('\\', '/');
  const route = routeForFile(file);
  const match = page.match(SERVICE_PAGE_RE);
  const servicePrefix = match[1];
  const citySlug = match[2];
  const html = readFileSync(file, 'utf8');
  const expectedUrl = `${BASE_URL}${route}`;
  const title = extractOne(html, /<title>([\s\S]*?)<\/title>/i);
  const description = extractOne(html, /<meta[^>]+name="description"[^>]+content="([^"]*)"/i);
  const canonical = extractOne(html, /<link[^>]+rel="canonical"[^>]+href="([^"]*)"/i);
  const ogUrl = extractOne(html, /<meta[^>]+property="og:url"[^>]+content="([^"]*)"/i);
  const ogImage = extractOne(html, /<meta[^>]+property="og:image"[^>]+content="([^"]*)"/i);
  const twitterCard = extractOne(html, /<meta[^>]+name="twitter:card"[^>]+content="([^"]*)"/i);
  const h1Matches = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)];
  const h1 = visibleText(h1Matches[0]?.[1]);
  const body = visibleText(html);
  const wordCount = body.split(/\s+/).filter(Boolean).length;
  const jsonLd = collectJsonLd(html, page, issues);
  const schemasByType = (type) => jsonLd.filter((block) => block?.['@type'] === type);
  const serviceSchemas = schemasByType('Service');
  const breadcrumbSchemas = schemasByType('BreadcrumbList');
  const faqSchemas = schemasByType('FAQPage');
  const serviceSchema = serviceSchemas[0];
  const cityName = serviceSchema?.areaServed?.name || '';
  const planningContent = visibleText(extractOne(html, /<h2\b[^>]*>[^<]* planning in [^<]*<\/h2>([\s\S]*?)<\/div>/i));
  const legacyLocalContext = visibleText(extractOne(
    html,
    /<strong[^>]*>Planning your [^<]+ appointment:<\/strong>\s*([^<]+)<\/p>/i,
  ));
  const localContext = legacyLocalContext || planningContent;
  const normalizedLocalContext = localContext.toLowerCase().replaceAll(cityName.toLowerCase(), '{city}');
  const contextPages = localContextsByService.get(servicePrefix).get(normalizedLocalContext) || [];
  contextPages.push(page);
  localContextsByService.get(servicePrefix).set(normalizedLocalContext, contextPages);
  const citySet = cityServices.get(citySlug) || new Set();
  citySet.add(servicePrefix);
  cityServices.set(citySlug, citySet);

  records.push({ page, title, description, canonical, h1, body });

  if (!title) issues.push(`${page}: missing title.`);
  if (!description) issues.push(`${page}: missing meta description.`);
  if (title.length < 40 || title.length > TITLE_MAX) issues.push(`${page}: title length is ${title.length}; expected 40-${TITLE_MAX} characters.`);
  if (description.length < 110 || description.length > 165) issues.push(`${page}: meta description length is ${description.length}; expected 110-165 characters.`);
  if (canonical !== expectedUrl) issues.push(`${page}: canonical is not self-referencing (${canonical || 'missing'}).`);
  if (ogUrl !== expectedUrl) issues.push(`${page}: og:url does not match its canonical.`);
  if (!ogImage || /\/images\/logo\.(?:jpg|webp|png)$/i.test(ogImage)) issues.push(`${page}: social preview must use a service image, not the logo.`);
  if (twitterCard !== 'summary_large_image') issues.push(`${page}: twitter card must use summary_large_image.`);
  if (h1Matches.length !== 1 || !h1) issues.push(`${page}: expected exactly one non-empty H1.`);
  if (wordCount < 575) issues.push(`${page}: visible content is thin (${wordCount} words).`);
  if (searchIndexPolicyFor(page)?.indexed !== false) {
    if (/name="robots"[^>]+noindex/i.test(html)) issues.push(`${page}: service page is marked noindex.`);
    if (!sitemapSet.has(expectedUrl)) issues.push(`${page}: missing from sitemap.xml.`);
    const lastmod = sitemapLastmods.get(expectedUrl) || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(lastmod) || Number.isNaN(Date.parse(`${lastmod}T00:00:00Z`))) {
      issues.push(`${page}: sitemap entry has a missing or invalid lastmod date.`);
    }
  }
  if (serviceSchemas.length !== 1) issues.push(`${page}: expected exactly one Service JSON-LD block.`);
  if (breadcrumbSchemas.length !== 1) issues.push(`${page}: expected exactly one BreadcrumbList JSON-LD block.`);
  if (faqSchemas.length !== 1) issues.push(`${page}: expected exactly one FAQPage JSON-LD block.`);
  if (!serviceSchema) {
    issues.push(`${page}: missing Service JSON-LD.`);
  } else {
    if (serviceSchema.url !== expectedUrl) issues.push(`${page}: Service schema URL does not match canonical.`);
    if (!cityName || serviceSchema.areaServed?.containedInPlace?.name !== 'Texas') {
      issues.push(`${page}: Service schema has incomplete city/Texas areaServed data.`);
    }
  }
  const breadcrumbItems = breadcrumbSchemas[0]?.itemListElement || [];
  if (breadcrumbItems.length !== 3 || breadcrumbItems.at(-1)?.item !== expectedUrl) {
    issues.push(`${page}: breadcrumb schema must end at the canonical service page.`);
  }
  const faqEntities = faqSchemas[0]?.mainEntity || [];
  if (faqEntities.length < 4) issues.push(`${page}: FAQ schema must contain at least four visible questions.`);
  if (!faqEntities.some((entity) => /\bcost\b/i.test(entity?.name || '') && (entity?.name || '').includes(cityName))) {
    issues.push(`${page}: FAQ schema is missing its city-specific cost question.`);
  }
  if (!h1.includes(cityName)) issues.push(`${page}: H1 does not include schema city ${cityName || '(missing)'}.`);
  if (!title.includes(cityName)) issues.push(`${page}: title does not include schema city ${cityName || '(missing)'}.`);
  if (!description.includes(cityName)) issues.push(`${page}: description does not include schema city ${cityName || '(missing)'}.`);
  if (!planningContent) issues.push(`${page}: missing service appointment guidance.`);
  if (planningContent.split(/\s+/).filter(Boolean).length < 75) issues.push(`${page}: service planning guidance needs useful scope and preparation details.`);
  if (localContext.split(/\s+/).filter(Boolean).length < 25) issues.push(`${page}: city appointment context is too thin.`);
  const contentRule = SERVICE_CONTENT_RULES[servicePrefix];
  if (!body.includes(`${contentRule.heading} in ${cityName}`)) issues.push(`${page}: missing researched service planning heading.`);
  for (const term of contentRule.terms || []) {
    if (!body.toLowerCase().includes(term.toLowerCase())) issues.push(`${page}: missing researched service intent "${term}".`);
  }
  for (const [topic, pattern] of contentRule.topics || []) {
    if (!pattern.test(body)) issues.push(`${page}: missing practical service information about ${topic}.`);
  }
  if (citySlug !== 'austin' && new RegExp(`Done in ${cityName}`, 'i').test(html)) {
    issues.push(`${page}: claims the example project was completed in the target city.`);
  }

  const otherServiceLinks = SERVICE_PREFIXES
    .filter((prefix) => prefix !== servicePrefix)
    .filter((prefix) => html.includes(`href="/${prefix}-${citySlug}-tx"`));
  if (otherServiceLinks.length !== SERVICE_PREFIXES.length - 1) {
    issues.push(`${page}: same-city service cluster has ${otherServiceLinks.length}/5 cross-links.`);
  }

  for (const hrefMatch of html.matchAll(/href="([^"]+)"/gi)) {
    const href = hrefMatch[1];
    if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/api/')) continue;
    const pathname = new URL(href.replaceAll('&amp;', '&'), BASE_URL).pathname;
    if (!routeTargetExists(pathname, routes)) issues.push(`${page}: broken internal link ${href}.`);
  }
}

const blogRecords = [];
for (const file of blogFiles) {
  const page = relative(ROOT, file).replaceAll('\\', '/');
  const route = routeForFile(file);
  const expectedUrl = `${BASE_URL}${route}`;
  const html = readFileSync(file, 'utf8');
  const title = extractOne(html, /<title>([\s\S]*?)<\/title>/i);
  const description = extractOne(html, /<meta[^>]+name="description"[^>]+content="([^"]*)"/i);
  const canonical = extractOne(html, /<link[^>]+rel="canonical"[^>]+href="([^"]*)"/i);
  const ogUrl = extractOne(html, /<meta[^>]+property="og:url"[^>]+content="([^"]*)"/i);
  const twitterCard = extractOne(html, /<meta[^>]+name="twitter:card"[^>]+content="([^"]*)"/i);
  const h1Matches = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)];
  const article = extractOne(html, /(<article\b[\s\S]*?<\/article>)/i);
  const articleWords = visibleText(article).split(/\s+/).filter(Boolean).length;
  const h2Count = (article.match(/<h2\b/gi) || []).length;
  const jsonLd = jsonLdNodes(collectJsonLd(html, page, issues));
  const blogPosting = jsonLd.find((node) => node?.['@type'] === 'BlogPosting');
  const collectionPage = jsonLd.find((node) => node?.['@type'] === 'CollectionPage');
  const isIndex = page === 'blog/index.html';

  blogRecords.push({ page, title, description, canonical });
  if (!title) issues.push(`${page}: missing title.`);
  if (!description) issues.push(`${page}: missing meta description.`);
  if (title.length < 35 || title.length > 90) issues.push(`${page}: title length is ${title.length}; expected 35-90 characters.`);
  if (description.length < 110 || description.length > 165) issues.push(`${page}: meta description length is ${description.length}; expected 110-165 characters.`);
  if (canonical !== expectedUrl) issues.push(`${page}: canonical is not self-referencing (${canonical || 'missing'}).`);
  if (ogUrl !== expectedUrl) issues.push(`${page}: og:url does not match its canonical.`);
  if (twitterCard !== 'summary_large_image') issues.push(`${page}: twitter card must use summary_large_image.`);
  if (!/property="og:image:alt"/i.test(html)) issues.push(`${page}: missing Open Graph image alt text.`);
  if (!/name="twitter:image:alt"/i.test(html)) issues.push(`${page}: missing Twitter image alt text.`);
  if (!/name="robots"\s+content="index,follow,max-image-preview:large"/i.test(html)) issues.push(`${page}: missing indexable max-image-preview robots directive.`);
  if (h1Matches.length !== 1 || !visibleText(h1Matches[0]?.[1])) issues.push(`${page}: expected exactly one non-empty H1.`);
  if (!sitemapSet.has(expectedUrl)) issues.push(`${page}: missing from sitemap.xml.`);

  if (isIndex) {
    if (!collectionPage) issues.push(`${page}: missing CollectionPage JSON-LD.`);
    const listed = collectionPage?.mainEntity?.itemListElement || [];
    if (listed.length !== blogFiles.length - 1) issues.push(`${page}: ItemList contains ${listed.length} articles; expected ${blogFiles.length - 1}.`);
  } else {
    if (!blogPosting) issues.push(`${page}: missing BlogPosting JSON-LD.`);
    if (blogPosting?.url && blogPosting.url !== expectedUrl) issues.push(`${page}: BlogPosting URL does not match canonical.`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(blogPosting?.datePublished || '')) issues.push(`${page}: BlogPosting datePublished is missing or invalid.`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(blogPosting?.dateModified || '')) issues.push(`${page}: BlogPosting dateModified is missing or invalid.`);
    if (articleWords < 300) issues.push(`${page}: article does not fully answer its topic (${articleWords} words).`);
    if (h2Count < 3) issues.push(`${page}: article needs at least three descriptive H2 sections.`);
    if (!html.includes(`datetime="${blogPosting?.dateModified || ''}"`)) issues.push(`${page}: visible updated date does not match BlogPosting dateModified.`);
    const lastmod = sitemapLastmods.get(expectedUrl);
    if (lastmod !== blogPosting?.dateModified) issues.push(`${page}: sitemap lastmod does not match BlogPosting dateModified.`);
    if (/Same-Day Available|experience mounting TVs in apartments across Austin|guaranteed same-day/i.test(html)) issues.push(`${page}: contains an unsupported availability or experience claim.`);
  }

  for (const hrefMatch of html.matchAll(/href="([^"]+)"/gi)) {
    const href = hrefMatch[1];
    if (!href.startsWith('/') || href.startsWith('//') || href.startsWith('/api/')) continue;
    const pathname = new URL(href.replaceAll('&amp;', '&'), BASE_URL).pathname;
    if (!routeTargetExists(pathname, routes)) issues.push(`${page}: broken internal link ${href}.`);
  }
}

for (const [city, services] of cityServices) {
  const missing = SERVICE_PREFIXES.filter((prefix) => !services.has(prefix));
  if (missing.length) issues.push(`${city}: missing service pages for ${missing.join(', ')}.`);
}

for (const [service, contexts] of localContextsByService) {
  for (const [context, pages] of contexts) {
    if (!context || pages.length < 2) continue;
    issues.push(`${service}: duplicated normalized city appointment context on ${pages.join(', ')}.`);
  }
}

for (const [route, sources] of inboundLinks) {
  if (!sources.size) issues.push(`${route}: service page has no inbound internal link.`);
}

for (const url of sitemapUrls) {
  let pathname;
  try { pathname = new URL(url).pathname; } catch { continue; } // Reported in the full inventory check above.
  if (SERVICE_PREFIXES.some((prefix) => pathname.startsWith(`/${prefix}-`)) && !serviceRoutes.has(pathname)) {
    issues.push(`sitemap.xml references missing service page ${url}.`);
  }
}

addDuplicateIssues(records, 'title', 'title', issues);
addDuplicateIssues(records, 'description', 'meta description', issues);
addDuplicateIssues(records, 'canonical', 'canonical', issues);
addDuplicateIssues(records, 'h1', 'H1', issues);
addDuplicateIssues(records, 'body', 'visible body', issues);
addDuplicateIssues(blogRecords, 'title', 'blog title', issues);
addDuplicateIssues(blogRecords, 'description', 'blog meta description', issues);
addDuplicateIssues(blogRecords, 'canonical', 'blog canonical', issues);

if (issues.length) {
  console.error(`SEO audit failed with ${issues.length} issue(s):`);
  for (const issue of [...new Set(issues)]) console.error(`- ${issue}`);
  process.exit(1);
}

const inboundCounts = [...inboundLinks.values()].map((sources) => sources.size);
console.log(`SEO audit passed: ${serviceFiles.length} service pages across ${cityServices.size} cities.`);
console.log(`Blog SEO passed: ${blogFiles.length - 1} articles plus the guide index.`);
console.log(`Sitemap URLs: ${sitemapUrls.length}; service URLs: ${serviceRoutes.size}.`);
console.log(`Local indexability passed for all ${sitemapUrls.length} sitemap URLs; ${intentionalExclusions} private/utility pages intentionally excluded; ${policyExclusions} city pages kept out of search by the index policy. This does not confirm Google indexing.`);
console.log(`Inbound links per service page: min ${Math.min(...inboundCounts)}, max ${Math.max(...inboundCounts)}.`);
