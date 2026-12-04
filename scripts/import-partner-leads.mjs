#!/usr/bin/env node
// Import partner leads from a Google Maps Scraper (Apify) export into
// partner_leads, the list the outreach agents work from.
//
//   node scripts/import-partner-leads.mjs <file.json>            dry run: counts only
//   node scripts/import-partner-leads.mjs <file.json> --apply    insert
//
// The file is { places: [...] } or a bare array of Apify items. A place is kept
// only when its ZIP sits in one of the four major hubs (OUTREACH_METROS, by the
// platform's own ZIP-to-market table): a search for "movers in Houston, TX"
// still returns places in New York and California when run without a location
// (2026-12-03: 260 of 951). Closed places, places already in the list and
// repeats inside the file are skipped. Nothing is ever updated or deleted.
import { readFileSync } from 'node:fs';
import { getSupabase } from '../api/_supabase.js';
import { marketForZip } from '../api/_source-of-truth.js';
import { seedRow, newRefCode } from '../api/_partners.js';
import { OUTREACH_METROS, pickAcrossMetros } from '../api/_outreach-facts.js';

const KIND_BY_SEARCH = Object.freeze({
  'apartment complex': 'apartment',
  'property management company': 'property_manager',
  'moving company': 'mover',
  'real estate agency': 'realtor',
  'furniture store': 'furniture',
});

export function placeToLead(place) {
  const search = String(place.searchString || '').toLowerCase().split(' in ')[0].trim();
  const kind = KIND_BY_SEARCH[search] || null;
  const zip = String(place.postalCode || '').match(/\d{5}/)?.[0]
    || (String(place.address || '').match(/\b\d{5}\b/g) || []).pop() || null;
  const market = zip ? marketForZip(zip) : null;
  return {
    market,
    closed: place.permanentlyClosed === true || place.temporarilyClosed === true,
    lead: {
      id: place.placeId || null, name: place.title, kind, category: place.categoryName,
      city: place.city, address: place.address, phone: place.phone, website: place.website, email: null,
      rating: typeof place.totalScore === 'number' ? place.totalScore : null,
      reviews: Number.isInteger(place.reviewsCount) ? place.reviewsCount : null,
      maps: place.url,
    },
  };
}

async function main() {
  const [file, flag] = process.argv.slice(2);
  if (!file) throw new Error('Usage: node scripts/import-partner-leads.mjs <file.json> [--apply]');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const places = Array.isArray(raw) ? raw : raw.places || [];
  const sb = getSupabase();
  // Every existing row, page by page: one read stops at 1,000 rows, and a
  // missed row would be imported twice (2026-12-03, after the list passed 1,000).
  const existing = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('partner_leads').select('place_id, rank').order('id').range(from, from + 999);
    if (error) throw error;
    existing.push(...(data || []));
    if ((data || []).length < 1000) break;
  }
  const known = new Set((existing || []).map(r => r.place_id).filter(Boolean));
  let rank = Math.max(0, ...(existing || []).map(r => Number(r.rank) || 0));

  const skipped = { outsideHubs: 0, closed: 0, noKind: 0, noPlaceId: 0, alreadyListed: 0, repeated: 0 };
  const seen = new Set();
  const keep = [];
  for (const place of places) {
    const { market, closed, lead } = placeToLead(place);
    if (!OUTREACH_METROS.includes(market)) { skipped.outsideHubs += 1; continue; }
    if (closed) { skipped.closed += 1; continue; }
    if (!lead.kind) { skipped.noKind += 1; continue; }
    if (!lead.id) { skipped.noPlaceId += 1; continue; }
    if (known.has(lead.id)) { skipped.alreadyListed += 1; continue; }
    if (seen.has(lead.id)) { skipped.repeated += 1; continue; }
    seen.add(lead.id);
    keep.push({ ...lead, address: lead.address, _market: market });
  }
  // Ranked in turn across metros, so the Partners list interleaves them too.
  const ordered = pickAcrossMetros(keep, keep.length, 0);
  const rows = ordered.map(lead => seedRow({ ...lead, rank: ++rank }, newRefCode()));

  const byMetro = {}; const byKind = {};
  for (const lead of ordered) {
    byMetro[lead._market] = (byMetro[lead._market] || 0) + 1;
    byKind[lead.kind] = (byKind[lead.kind] || 0) + 1;
  }
  console.log(JSON.stringify({ file: places.length, toImport: rows.length, byMetro, byKind, skipped }, null, 1));
  if (flag !== '--apply') { console.log('Dry run. Nothing was written. Add --apply to import.'); return; }

  let inserted = 0;
  for (let i = 0; i < rows.length; i += 100) {
    let batch = rows.slice(i, i + 100);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { data, error: insertError } = await sb.from('partner_leads')
        .upsert(batch, { onConflict: 'place_id', ignoreDuplicates: true }).select('id');
      if (!insertError) { inserted += (data || []).length; break; }
      // A referral code collided: draw new ones and try again.
      if (insertError.code === '23505' && /ref_code/i.test(`${insertError.message} ${insertError.details}`)) {
        batch = batch.map(row => ({ ...row, ref_code: newRefCode() }));
        continue;
      }
      throw insertError;
    }
  }
  console.log(`Imported ${inserted} partners.`);
}

if (String(process.argv[1] || '').replace(/\\/g, '/').endsWith('scripts/import-partner-leads.mjs')) {
  for (const line of (() => { try { return readFileSync('C:/Users/tgbiz/Handyman-marketplace/.env.prod.runtime', 'utf8'); } catch { return ''; } })().split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, '');
  }
  main().catch(error => { console.error(error?.message || error); process.exit(1); });
}
