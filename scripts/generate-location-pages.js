#!/usr/bin/env node
// scripts/generate-location-pages.js
// Generates governed Texas city/service landing pages + updates sitemap.xml.
// Run: node scripts/generate-location-pages.js

import { writeFileSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { buildPublicCookieConsentBlock } from './lib/public-consent.mjs';
import { buildPublicFooterBlock } from './lib/public-footer.mjs';
import { buildPublicNavBlock } from './lib/public-nav.mjs';
import { governanceConfig } from './lib/site-governance.mjs';
import { fitTitle } from './lib/seo-title.mjs';
import { isIndexedLocationPage } from './lib/texas-cities.mjs';
import { loadBookingSource } from './lib/catalog-prices.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
// The playset sizes and their prices come from the booking catalog, so these
// rows cannot drift from what /book charges (scripts/test-playset-size-tiers.mjs).
const PLAYSET_SIZE_ITEMS = (loadBookingSource(ROOT).subcategories['Outdoor & Playsets'] || [])
  .flatMap((group) => group.items || [])
  .filter((item) => item.family === 'playset' && Array.isArray(item.printedHours))
  .sort((a, b) => a.printedHours[0] - b.printedHours[0]);
const PLAYSET_SIZE_ROWS = PLAYSET_SIZE_ITEMS.map((item) => ({
  name: item.name.replace(/:\s*custom quote$/i, ''),
  price: item.customQuote ? 'Custom quote' : `$${item.price}`,
  popular: false,
}));
const PLAYSET_FROM_PRICE = `$${Math.min(...PLAYSET_SIZE_ITEMS.filter((item) => !item.customQuote && item.price > 0).map((item) => item.price))}`;
const TODAY = new Date().toISOString().slice(0, 10);
const FLAGSHIP_AUSTIN_PAGES = new Set(governanceConfig.services.flagshipAustinPages || []);
const MAX_COMMON_JOBS = 4;
function esc(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function safeJson(obj) {
  return JSON.stringify(obj).replace(/<\//g, '<\\/');
}

function getBalancedPricingGridClass(count) {
  const layouts = {
    1: 'pricing-grid--1',
    2: 'pricing-grid--2',
    3: 'pricing-grid--3',
    4: 'pricing-grid--4',
    5: 'pricing-grid--5',
    6: 'pricing-grid--6',
    7: 'pricing-grid--7',
    8: 'pricing-grid--8',
  };
  const layout = layouts[count];
  if (!layout) {
    throw new Error(`Define a balanced desktop pricing layout for ${count} common jobs before generating service pages.`);
  }
  return layout;
}

function buildBookingHref(serviceParam, itemName = '') {
  return `/book?service=${serviceParam}${itemName ? `&item=${encodeURIComponent(itemName)}` : ''}`;
}

function buildMetaDescription(serviceSlug, cityName) {
  if (serviceSlug === 'furniture-assembly') {
    return `Book furniture assembly in ${cityName}, TX for beds, dressers, desks, tables, and IKEA builds. View common pricing and choose an appointment online.`;
  }
  if (serviceSlug === 'tv-mounting') {
    return `Book TV mounting in ${cityName}, TX for TVs, shelves, mirrors, and wall installs. View common pricing and choose an appointment online.`;
  }
  if (serviceSlug === 'smart-home-installation') {
    return `Book smart home installation in ${cityName}, TX for locks, cameras, thermostats, and doorbells. View common pricing and schedule online.`;
  }
  if (serviceSlug === 'fitness-equipment-assembly') {
    return `Book fitness equipment assembly in ${cityName}, TX for treadmills, bikes, benches, and home gyms. View common pricing and schedule online.`;
  }
  if (serviceSlug === 'office-furniture-assembly') {
    return `Book office furniture assembly in ${cityName}, TX for desks, chairs, and workstations. View common pricing and choose an appointment online.`;
  }
  if (serviceSlug === 'playset-assembly') {
    return `Book playset assembly in ${cityName}, TX for trampolines, swing sets, pergolas, and gazebos. View common pricing and schedule online.`;
  }
  return `Book professional assembly and setup service in ${cityName}, TX. View common pricing, share the project details, and choose an appointment online.`;
}

// ── CITY DATA ──────────────────────────────────────────────────────────────
const CITIES = [
  {
    name: 'Austin',
    slug: 'austin',
    zip: '78701',
    bio: 'Austin is the state capital of Texas and a booming tech and creative hub, home to the University of Texas, a vibrant live-music scene, and one of the fastest-growing professional populations in the country.',
    landmark: 'Barton Springs Pool and South Congress Avenue',
    nearby: ['Round Rock', 'Cedar Park', 'Pflugerville', 'Lakeway'],
    lat: '30.2672',
    lng: '-97.7431',
  },
  {
    name: 'Dallas',
    slug: 'dallas',
    zip: '75201',
    bio: 'Dallas customers can book furniture assembly online for apartments, single-family homes, offices, and multi-item move-in setups.',
    bookingGuidance: 'For Dallas apartment and multi-unit bookings, include parking or loading instructions, building access, the floor or elevator details, and where the boxes are located. For multi-item setups, list every item so the appointment can be reviewed and assigned accurately.',
    landmark: 'Downtown Dallas and the surrounding Dallas-Fort Worth communities',
    nearby: ['Irving', 'Garland', 'Plano', 'Fort Worth'],
    lat: '32.7767',
    lng: '-96.7970',
  },
  {
    name: 'Pflugerville',
    slug: 'pflugerville',
    zip: '78660',
    bio: 'Pflugerville is a fast-growing suburb northeast of Austin, known for its affordable family neighborhoods, excellent schools, and quick access to major employers along the SH-130 corridor.',
    landmark: 'Lake Pflugerville and Typhoon Texas waterpark',
    nearby: ['Austin', 'Round Rock', 'Hutto', 'Manor'],
    lat: '30.4349',
    lng: '-97.6200',
  },
  {
    name: 'Round Rock',
    slug: 'round-rock',
    zip: '78664',
    bio: 'Round Rock is a thriving suburb north of Austin, nationally recognized for its family-friendly neighborhoods and proximity to major employers along the I-35 corridor, including Dell Technologies headquarters.',
    landmark: 'Dell Diamond baseball stadium and Old Settlers Park',
    nearby: ['Austin', 'Georgetown', 'Pflugerville', 'Hutto'],
    lat: '30.5083',
    lng: '-97.6789',
  },
  {
    name: 'Cedar Park',
    slug: 'cedar-park',
    zip: '78613',
    bio: 'Cedar Park is a rapidly growing suburb northwest of Austin, popular with families and tech professionals for its top-rated schools, master-planned communities, and easy access to the 183A Toll Road.',
    landmark: 'H-E-B Center at Cedar Park and Brushy Creek Lake Park',
    nearby: ['Austin', 'Leander', 'Round Rock', 'Georgetown'],
    lat: '30.5052',
    lng: '-97.8203',
  },
  {
    name: 'Georgetown',
    slug: 'georgetown',
    zip: '78626',
    bio: 'Georgetown is a historic city north of Austin, celebrated for its beautifully preserved Victorian-era courthouse square, vibrant downtown dining scene, and one of the fastest population growth rates in the entire country.',
    landmark: 'Williamson County Courthouse Square and Blue Hole Regional Park',
    nearby: ['Round Rock', 'Cedar Park', 'Leander', 'Hutto'],
    lat: '30.6332',
    lng: '-97.6777',
  },
  {
    name: 'Leander',
    slug: 'leander',
    zip: '78641',
    bio: 'Leander is one of Austin\'s fastest-growing suburbs, situated along the MetroRail line northwest of the city and known for its master-planned communities, new construction homes, and family-oriented lifestyle.',
    landmark: 'Crystal Falls Golf Course and Leander MetroRail Station',
    nearby: ['Cedar Park', 'Georgetown', 'Austin', 'Round Rock'],
    lat: '30.5788',
    lng: '-97.8530',
  },
  {
    name: 'Hutto',
    slug: 'hutto',
    zip: '78634',
    bio: 'Hutto is a small but rapidly expanding city northeast of Austin along the SH-130 corridor, known for its tight-knit community feel, newer subdivisions, and proximity to major distribution and tech employers.',
    landmark: 'Hippo Stadium and historic Old Town Hutto',
    nearby: ['Round Rock', 'Pflugerville', 'Georgetown', 'Manor'],
    lat: '30.5432',
    lng: '-97.5467',
  },
  {
    name: 'Manor',
    slug: 'manor',
    zip: '78653',
    bio: 'Manor is a growing community just east of Austin, attracting families and first-time homebuyers with affordable new-construction neighborhoods and convenient access to downtown Austin via US-290.',
    landmark: 'Colorado River greenway and the ShadowGlen master-planned community',
    nearby: ['Austin', 'Pflugerville', 'Hutto', 'Round Rock'],
    lat: '30.3413',
    lng: '-97.5567',
  },
  {
    name: 'Bee Cave',
    slug: 'bee-cave',
    zip: '78738',
    bio: 'Bee Cave is an upscale community nestled in the Texas Hill Country just west of Austin, known for luxury master-planned developments, the Hill Country Galleria shopping center, and easy access to Lake Travis.',
    landmark: 'Hill Country Galleria and Falconhead Golf Club',
    nearby: ['Lakeway', 'Austin', 'Cedar Park', 'Leander'],
    lat: '30.3087',
    lng: '-97.9594',
  },
  {
    name: 'Lakeway',
    slug: 'lakeway',
    zip: '78734',
    bio: 'Lakeway is a scenic Lake Travis community in the Texas Hill Country west of Austin, prized for its stunning water views, resort-style amenities, and the sought-after Eanes ISD school district.',
    landmark: 'Lake Travis waterfront and the Lakeway Resort and Spa',
    nearby: ['Bee Cave', 'Austin', 'Cedar Park', 'Leander'],
    lat: '30.3522',
    lng: '-97.9780',
  },
  {
    name: 'Buda',
    slug: 'buda',
    zip: '78610',
    bio: 'Buda is a charming Hill Country gateway town south of Austin on I-35, known for its walkable historic downtown, strong community character, and some of the most sought-after family neighborhoods in the greater Austin metro.',
    landmark: 'Buda City Park and the historic Main Street district',
    nearby: ['Kyle', 'Austin', 'Cedar Park', 'Leander'],
    lat: '30.0852',
    lng: '-97.8397',
  },
  {
    name: 'Kyle',
    slug: 'kyle',
    zip: '78640',
    bio: 'Kyle is one of the fastest-growing cities in America, located south of Austin along I-35 and drawing families with its new master-planned communities, competitive home prices, and easy access to Austin\'s booming job market.',
    landmark: 'Plum Creek Trail System and Kyle\'s revitalized downtown district',
    nearby: ['Buda', 'Austin', 'Cedar Park', 'Leander'],
    lat: '29.9889',
    lng: '-97.8772',
  },
];

const STATEWIDE_MARKETS = [
  {
    name: 'Houston', slug: 'houston', nearby: ['Pasadena', 'Pearland', 'Sugar Land', 'Baytown'],
    bookingGuidance: 'For Houston appointments, include gate or building access, parking instructions, stairs or elevator details, and whether boxed items are already in the assembly room. For larger home or office setups, list every item so the correct appointment can be assigned.',
  },
  {
    name: 'San Antonio', slug: 'san-antonio', nearby: ['New Braunfels'],
    bookingGuidance: 'For San Antonio bookings, include gated-community access, parking details, stairs, and the room where each item is located. Outdoor projects should include the surface type and a clear photo of the assembly area.',
  },
  {
    name: 'Fort Worth', slug: 'fort-worth', nearby: ['Dallas', 'Arlington', 'Grand Prairie', 'Denton'],
    bookingGuidance: 'For Fort Worth appointments, share apartment or community access instructions, parking or loading details, stairs, and the final room location. Multi-item and office projects should include a complete item count.',
  },
  {
    name: 'El Paso', slug: 'el-paso', nearby: ['Horizon City', 'Socorro', 'San Elizario', 'Canutillo'],
    bookingGuidance: 'For El Paso appointments, include cross-street or gated-community directions, stairs, parking access, and where the boxes are located. For outdoor assembly, note the surface, shade availability, and any wind-sensitive scheduling concerns.',
  },
  {
    name: 'Arlington', slug: 'arlington', nearby: ['Dallas', 'Fort Worth', 'Grand Prairie', 'Irving'],
    bookingGuidance: 'For Arlington appointments, include apartment, campus, or gated-community access, parking instructions, stairs, and the room where each item will be assembled. List all items for move-in and multi-room setups.',
  },
  {
    name: 'Corpus Christi', slug: 'corpus-christi', nearby: ['Portland', 'Robstown', 'Kingsville', 'Rockport'],
    bookingGuidance: 'For Corpus Christi bookings, provide building access, stairs, parking, and the final item location. Outdoor projects should include the surface type, product dimensions, and any coastal wind or covered-work-area considerations.',
  },
  {
    name: 'Plano', slug: 'plano', nearby: ['Dallas', 'Richardson', 'Allen', 'Frisco'],
    bookingGuidance: 'For Plano appointments, include apartment or gated-community access, parking, stairs, and whether items are already in the correct room. Office and multi-item bookings should include quantities and model details when available.',
  },
  {
    name: 'Lubbock', slug: 'lubbock', nearby: ['Wolfforth', 'Levelland', 'Slaton', 'Plainview'],
    bookingGuidance: 'For Lubbock appointments, share parking and entry details, stairs, item location, and a complete product list. For outdoor work, include the surface type and any wind-sensitive scheduling or anchoring details from the manufacturer.',
  },
  {
    name: 'Laredo', slug: 'laredo', nearby: ['Rio Bravo', 'El Cenizo', 'Encinal', 'Hebbronville'],
    bookingGuidance: 'For Laredo bookings, include gate access, parking, stairs, the final assembly room, and clear item photos or model names. Outdoor appointments should identify the work surface and whether a covered area is available.',
  },
  {
    name: 'Irving', slug: 'irving', nearby: ['Dallas', 'Grand Prairie', 'Arlington', 'Richardson'],
    bookingGuidance: 'For Irving apartment, hotel, or office appointments, include loading or parking instructions, building access, elevator reservations, and suite or unit details. Multi-item projects should include exact quantities.',
  },
  {
    name: 'Garland', slug: 'garland', nearby: ['Dallas', 'Plano', 'Richardson', 'Mesquite'],
    bookingGuidance: 'For Garland appointments, include gate or unit access, parking, stairs, and where boxes are located. For several rooms or products, provide a full item list so the visit can be reviewed accurately.',
  },
  {
    name: 'Frisco', slug: 'frisco', nearby: ['Plano', 'McKinney', 'Allen', 'Dallas'],
    bookingGuidance: 'For Frisco bookings, include gated-community or apartment access, parking, stairs, and final room placement. New-home and multi-room setups should list every item and note whether packaging has been moved inside.',
  },
  {
    name: 'McKinney', slug: 'mckinney', nearby: ['Frisco', 'Allen', 'Plano', 'Denton'],
    bookingGuidance: 'For McKinney appointments, share community access, parking, stairs, item locations, and a complete product list. For new-construction addresses, include any mapping or entry instructions that may not appear in navigation yet.',
  },
  {
    name: 'Amarillo', slug: 'amarillo', nearby: ['Canyon', 'Bushland', 'Panhandle', 'Hereford'],
    bookingGuidance: 'For Amarillo bookings, provide parking and entry details, stairs, final item placement, and product dimensions for larger equipment. Outdoor work should include surface and wind-sensitive scheduling details.',
  },
  {
    name: 'Grand Prairie', slug: 'grand-prairie', nearby: ['Dallas', 'Arlington', 'Irving', 'Fort Worth'],
    bookingGuidance: 'For Grand Prairie appointments, include apartment or gated access, parking, stairs, and where each boxed item is located. Multi-item home setups should include quantities and room assignments.',
  },
  {
    name: 'Brownsville', slug: 'brownsville', nearby: ['Harlingen', 'San Benito', 'Edinburg', 'McAllen'],
    bookingGuidance: 'For Brownsville bookings, include gate access, parking, stairs, item location, and model information when available. Outdoor projects should note the surface, work-area access, and any weather-sensitive scheduling needs.',
  },
  {
    name: 'Killeen', slug: 'killeen', nearby: ['Temple', 'Belton', 'Copperas Cove', 'Waco'],
    bookingGuidance: 'For Killeen appointments, provide community or installation access instructions, parking, stairs, and the final room location. If access is controlled, confirm that the customer can meet the Easer at the scheduled time.',
  },
  {
    name: 'Pasadena', slug: 'pasadena', nearby: ['Houston', 'Baytown', 'Pearland', 'League City'],
    bookingGuidance: 'For Pasadena appointments, include parking, gate or unit access, stairs, and where all products are located. For garage, patio, or outdoor projects, provide the surface type and clear work-area photos.',
  },
  {
    name: 'Mesquite', slug: 'mesquite', nearby: ['Dallas', 'Garland', 'Grand Prairie', 'Plano'],
    bookingGuidance: 'For Mesquite bookings, include apartment or gated-community access, parking, stairs, and final room placement. A complete item list helps multi-room and move-in appointments get reviewed correctly.',
  },
  {
    name: 'McAllen', slug: 'mcallen', nearby: ['Edinburg', 'Mission', 'Pharr', 'Brownsville'],
    bookingGuidance: 'For McAllen appointments, share community access, parking, stairs, and item location. Outdoor projects should include surface and shade details, while multi-item setups should list quantities and room placement.',
  },
  {
    name: 'Waco', slug: 'waco', nearby: ['Temple', 'Killeen', 'Bryan', 'College Station'],
    bookingGuidance: 'For Waco appointments, include apartment, campus, or gated-community access, parking, stairs, and item locations. Student housing and multi-item move-ins should include a complete product list.',
  },
  {
    name: 'Midland', slug: 'midland', nearby: ['Odessa', 'Big Spring', 'Andrews', 'San Angelo'],
    bookingGuidance: 'For Midland bookings, provide gate or building access, parking, stairs, and final room placement. Large fitness, office, and outdoor products should include dimensions and clear access-path details.',
  },
  {
    name: 'Denton', slug: 'denton', nearby: ['Dallas', 'Fort Worth', 'Frisco', 'McKinney'],
    bookingGuidance: 'For Denton appointments, include apartment or campus access, parking, elevator or stair details, and the unit location. Student move-ins and multi-item bookings should list all products and room assignments.',
  },
  {
    name: 'Abilene', slug: 'abilene', nearby: ['Sweetwater', 'Clyde', 'Baird', 'San Angelo'],
    bookingGuidance: 'For Abilene appointments, share parking and entry instructions, stairs, item location, and model details for larger products. Outdoor projects should identify the surface and available work area.',
  },
  {
    name: 'Beaumont', slug: 'beaumont', nearby: ['Port Arthur', 'Orange', 'Nederland', 'Houston'],
    bookingGuidance: 'For Beaumont bookings, include parking, gate or unit access, stairs, and where boxes are stored. Outdoor projects should include surface, covered-area, and weather-sensitive scheduling details.',
  },
  {
    name: 'Odessa', slug: 'odessa', nearby: ['Midland', 'Andrews', 'Monahans', 'Big Spring'],
    bookingGuidance: 'For Odessa appointments, provide access and parking instructions, stairs, final room location, and dimensions for larger items. For outdoor work, include surface and wind-sensitive scheduling details.',
  },
  {
    name: 'Richardson', slug: 'richardson', nearby: ['Dallas', 'Plano', 'Garland', 'Irving'],
    bookingGuidance: 'For Richardson home, apartment, or office appointments, include parking or loading details, building access, elevator reservations, and suite or unit information. List exact quantities for workplace setups.',
  },
  {
    name: 'Pearland', slug: 'pearland', nearby: ['Houston', 'Pasadena', 'League City', 'Sugar Land'],
    bookingGuidance: 'For Pearland bookings, include gated-community access, parking, stairs, and where items are located. New-home and multi-room setups should provide a complete item list and final room placement.',
  },
  {
    name: 'College Station', slug: 'college-station', nearby: ['Bryan', 'Waco', 'Temple', 'Houston'],
    bookingGuidance: 'For College Station appointments, include campus, apartment, or gated access, parking instructions, stairs, and unit details. Student move-ins should list every product and confirm that boxes are inside before arrival.',
  },
  {
    name: 'Tyler', slug: 'tyler', nearby: ['Longview', 'Lindale', 'Jacksonville', 'Dallas'],
    bookingGuidance: 'For Tyler appointments, include gate or building access, parking, stairs, and final room placement. For outdoor and multi-item projects, provide the surface type, quantities, and clear work-area photos.',
  },
  {
    name: 'Sugar Land', slug: 'sugar-land', nearby: ['Houston', 'Pearland', 'The Woodlands', 'Pasadena'],
    bookingGuidance: 'For Sugar Land bookings, include gated-community access, parking, stairs, and where each item is located. Multi-room and new-home setups should list all products and final room assignments.',
  },
  {
    name: 'League City', slug: 'league-city', nearby: ['Houston', 'Pasadena', 'Pearland', 'Baytown'],
    bookingGuidance: 'For League City appointments, provide community access, parking, stairs, item location, and product dimensions. Outdoor projects should include surface and weather-sensitive scheduling information. For multi-item home or office setups, include exact quantities and final room placement.',
  },
  {
    name: 'Allen', slug: 'allen', nearby: ['Plano', 'McKinney', 'Frisco', 'Dallas'],
    bookingGuidance: 'For Allen bookings, include gated or apartment access, parking, stairs, and final room placement. New-home and multi-item appointments should include a full item list and any entry instructions.',
  },
  {
    name: 'Edinburg', slug: 'edinburg', nearby: ['McAllen', 'Mission', 'Pharr', 'Brownsville'],
    bookingGuidance: 'For Edinburg appointments, share apartment, campus, or community access, parking, stairs, and item location. Outdoor bookings should include surface and covered-work-area details. Multi-item move-ins should list every product, package count, and final room assignment.',
  },
  {
    name: 'Conroe', slug: 'conroe', nearby: ['The Woodlands', 'Houston', 'College Station', 'Huntsville'],
    bookingGuidance: 'For Conroe bookings, include gate or community access, parking, stairs, and where items are located. Larger outdoor and move-in projects should include product dimensions, quantities, and site photos.',
  },
  {
    name: 'San Angelo', slug: 'san-angelo', nearby: ['Abilene', 'Midland', 'Odessa', 'Sweetwater'],
    bookingGuidance: 'For San Angelo appointments, provide parking and entry details, stairs, item location, and product dimensions for larger equipment. Outdoor work should include the surface and wind-sensitive scheduling details.',
  },
  {
    name: 'New Braunfels', slug: 'new-braunfels', nearby: ['San Antonio', 'Austin', 'Buda', 'Kyle'],
    bookingGuidance: 'For New Braunfels bookings, include gated-community or apartment access, parking, stairs, and final room placement. Outdoor projects should identify the surface, product footprint, and clear access path.',
  },
  {
    name: 'Temple', slug: 'temple', nearby: ['Killeen', 'Waco', 'Bryan', 'College Station'],
    bookingGuidance: 'For Temple appointments, share parking, building or community access, stairs, and where each item is located. Multi-item home and office setups should include exact quantities.',
  },
  {
    name: 'Bryan', slug: 'bryan', nearby: ['College Station', 'Waco', 'Temple', 'Houston'],
    bookingGuidance: 'For Bryan bookings, include apartment, campus, or community access, parking, stairs, and unit details. Multi-item move-ins should list every product and final room placement. Add model numbers and package locations when available so the full project scope can be reviewed.',
  },
  {
    name: 'Baytown', slug: 'baytown', nearby: ['Houston', 'Pasadena', 'League City', 'Beaumont'],
    bookingGuidance: 'For Baytown appointments, provide gate or building access, parking, stairs, and item locations. Outdoor bookings should include surface, covered-area, and weather-sensitive scheduling details. For larger or multi-item projects, list every product, package location, and final setup area.',
  },
  {
    name: 'The Woodlands', slug: 'the-woodlands', nearby: ['Houston', 'Conroe', 'Sugar Land', 'College Station'],
    bookingGuidance: 'For The Woodlands bookings, include community or building access, parking, stairs, and final room placement. New-home, office, and multi-room setups should include a complete product list.',
  },
];

CITIES.push(...STATEWIDE_MARKETS);

function citySupportsService(city, serviceSlug) {
  return !city.services || city.services.includes(serviceSlug);
}

// ── SERVICE DATA ───────────────────────────────────────────────────────────
const SERVICES = [
  {
    name: 'Furniture Assembly',
    slug: 'furniture-assembly',
    bookingParam: 'Furniture+Assembly',
    tagline: 'Professional assembly for any brand, any room.',
    intro: 'We assemble IKEA, Wayfair, Amazon, Ashley, and any other brand: beds, dressers, sofas, desks, wardrobes, and more. All tools included, work guaranteed.',
    heroPhoto: 'service-furniture-assembly.jpg',
    heroAlt: 'Assembler building a white storage unit in a bright living room',
    heroSummary: 'Beds, dressers, desks, dining sets, and IKEA builds assembled carefully and left ready to use.',
    fromPrice: '$69',
    pricingHighlights: [
      { name: 'Side / end table', price: '$69', popular: false },
      { name: 'Nightstand (single)', price: '$79', popular: false },
      { name: 'Bed Frame (Queen)', price: '$119', popular: true },
      { name: 'Dresser / Chest of Drawers', price: '$109–$149', popular: false },
      { name: 'IKEA PAX Wardrobe', price: '$199', popular: false },
    ],
    faqs: [
      { q: 'How long does furniture assembly take?', a: 'Most single items take 30–90 minutes. A full bedroom set (bed + dresser + desk) typically takes 2–3 hours. We\'ll give you a time estimate when confirming your booking.' },
      { q: 'Do you bring your own tools?', a: 'Yes. our Easers arrive fully equipped. You don\'t need to provide any tools or equipment.' },
      { q: 'Can you assemble any brand?', a: 'Yes. IKEA, Wayfair, Amazon, Ashley, Target, Costco, CB2, Pottery Barn, West Elm, and more. If it came in a box with instructions, we can build it.' },
    ],
    relatedService: 'office-furniture-assembly',
    brands: ['IKEA', 'Wayfair', 'Amazon', 'Ashley', 'West Elm', 'Pottery Barn', 'Costco', 'Target'],
    mainPage: '/furniture-assembly-austin-tx',
  },
  {
    name: 'Mounting & Hanging',
    displayName: 'TV Mounting',
    slug: 'tv-mounting',
    bookingParam: 'Mounting+%26+Hanging',
    tagline: 'Safe, level, and clean mounting on any wall.',
    intro: 'We mount TVs, shelves, mirrors, gallery walls, curtain rods, projectors, and more, on standard drywall, brick, concrete, tile, or above the fireplace. All bracket types handled, cords managed, no mess left behind.',
    heroPhoto: 'service-tv-mounting.jpg',
    heroAlt: 'Assembler leveling a TV wall mount in a living room',
    heroSummary: 'TVs, mirrors, shelves, and soundbars mounted level with the right anchors for your wall.',
    fromPrice: '$79',
    titleFromPrice: '$99',
    pricingHighlights: [
      { name: 'Single framed picture / mirror', price: '$79', popular: false },
      { name: 'TV up to 40" (standard wall)', price: '$99', popular: false },
      { name: 'TV 41"–55" (standard wall)', price: '$119', popular: true },
      { name: 'In-wall cord concealment', price: '$199', popular: false },
    ],
    faqs: [
      { q: 'Do you supply the TV mount?', a: 'No. you provide the TV mount and hardware; our pros bring the tools and do the install. Not sure what fits your TV and wall? Coordinate with your pro after booking.' },
      // These figures are the only prices in this file not read from
      // assets/js/booking-source-of-truth.js, so they go stale silently every
      // time the menu changes. scripts/test-mounting-addon-pricing.mjs fails
      // when they drift.
      { q: 'Can you mount a TV above a fireplace?', a: 'Yes. Above-fireplace mounts include a $175 add-on for the extra height, reach, and precise tilt-angle work required.' },
      { q: 'What wall types do you work with?', a: 'Drywall, brick, concrete, tile, and steel-stud framing. Brick/concrete is a $110 add-on, tile is $65, and steel stud framing is $55.' },
    ],
    relatedService: 'smart-home-installation',
    brands: ['Samsung', 'LG', 'Sony', 'TCL', 'Vizio', 'Hisense'],
    mainPage: '/tv-mounting-austin-tx',
  },
  {
    name: 'Smart Home Installation',
    slug: 'smart-home-installation',
    bookingParam: 'Smart+Home',
    tagline: 'Seamless smart device setup in every room.',
    intro: 'From smart thermostats and doorbells to locks, cameras, smart bulbs, hubs, Wi-Fi, and streaming devices. We install, connect, and test every device so it works perfectly the first time.',
    heroPhoto: 'service-smart-home.jpg',
    heroAlt: 'Assembler installing a smart video doorbell at a front entry',
    heroSummary: 'Doorbells, locks, thermostats, cameras, and smart plugs installed, connected, and tested before we leave.',
    fromPrice: '$69',
    pricingHighlights: [
      { name: 'Smart plug install + setup (per 2 plugs)', price: '$69', popular: false },
      { name: 'Smart Thermostat (Nest, Ecobee)', price: '$99', popular: true },
      { name: 'Smart Doorbell (wireless)', price: '$89', popular: false },
      { name: 'Camera System (4 cameras)', price: '$279', popular: false },
    ],
    faqs: [
      { q: 'Do I need WiFi set up before the appointment?', a: 'Yes. a working WiFi network is required. We handle all device pairing, configuration, and app setup during the visit.' },
      { q: 'Can you install a smart thermostat without a C-wire?', a: 'Yes. Choose the no-C-wire thermostat option in booking; current catalog price is $129.' },
      { q: 'Do you set up the app on my phone too?', a: 'Yes. we configure and test the device app on your phone before we leave, so everything works before we go.' },
    ],
    relatedService: 'tv-mounting',
    brands: ['Nest', 'Ring', 'Ecobee', 'August', 'Schlage', 'Arlo', 'Philips Hue'],
    mainPage: '/smart-home-installation-austin-tx',
  },
  {
    name: 'Fitness Equipment Assembly',
    slug: 'fitness-equipment-assembly',
    bookingParam: 'Fitness+Equipment',
    tagline: 'Get your home gym set up and ready to use.',
    intro: 'We assemble treadmills, ellipticals, stationary bikes, rowing machines, weight benches, squat racks, and cable machines. Heavy equipment is handled safely and placed exactly where you want it.',
    heroPhoto: 'service-fitness-equipment.jpg',
    heroAlt: 'Assembler building a treadmill in a home gym',
    heroSummary: 'Treadmills, bikes, benches, racks, and home gym pieces assembled solid, leveled, and ready to train.',
    fromPrice: '$139',
    pricingHighlights: [
      { name: 'Inversion Table', price: '$139', popular: false },
      { name: 'Treadmill Assembly', price: '$219', popular: true },
      { name: 'Elliptical Machine', price: '$239', popular: false },
      { name: 'Squat Rack / Power Cage', price: '$279', popular: false },
    ],
    faqs: [
      { q: 'Do you move the equipment to the right room?', a: 'Yes. same-floor equipment moves can be added during booking. Heavy or stair moves may need a custom quote.' },
      { q: 'Can you assemble Peloton or NordicTrack machines?', a: 'Yes. We assemble all major brands including Peloton, NordicTrack, Bowflex, Life Fitness, Concept2, and more.' },
      { q: 'What if the machine is very heavy?', a: 'We\'re prepared for heavy equipment. Very large machines or two-person moves may need a custom quote before booking.' },
    ],
    relatedService: 'furniture-assembly',
    brands: ['Peloton', 'NordicTrack', 'Bowflex', 'Life Fitness', 'Rogue', 'Concept2'],
    mainPage: '/book?service=Fitness+Equipment',
  },
  {
    name: 'Playset Assembly',
    slug: 'playset-assembly',
    bookingParam: 'Outdoor+%26+Playsets',
    tagline: 'Professional outdoor playset, trampoline, and structure assembly.',
    intro: 'We assemble swing sets, playsets, trampolines, pergolas, gazebos, storage sheds, and outdoor structures, fully built, safely leveled, and ready for your family to enjoy.',
    heroPhoto: 'service-outdoor-playsets.jpg',
    heroAlt: 'Assembler building a backyard playset frame with the completed set behind him',
    heroSummary: 'Playsets, trampolines, pergolas, gazebos, and backyard builds assembled safely and checked before we leave.',
    fromPrice: '$109',
    titleFromPrice: PLAYSET_FROM_PRICE,
    pricingHighlights: [
      { name: 'Deck box / outdoor storage bench', price: '$109', popular: false },
      { name: 'Patio umbrella + base', price: '$109', popular: false },
      { name: 'Trampoline Assembly (up to 10 ft)', price: '$319', popular: true },
      ...PLAYSET_SIZE_ROWS,
      { name: 'Pergola / Gazebo Kit', price: 'Custom quote', popular: false },
    ],
    faqs: [
      { q: 'Do you anchor the playset to the ground?', a: 'With the anchoring add-on, yes, using the anchor kit you provide. We level to the manufacturer\'s spec and check stability before play.' },
      { q: 'How long does playset assembly take?', a: 'Check the assembly time printed on the instruction manual and choose the size that matches it: up to 3 hours, 4 to 8 hours, or 9 hours or more for two pros. Gazebos and sheds are priced by custom quote.' },
      { q: 'Do you work on concrete pads or grass?', a: 'Both. Grass, concrete, paver, and deck installs are supported. Tell us your surface type when booking.' },
    ],
    relatedService: 'furniture-assembly',
    brands: ['Lifetime', 'Step2', 'Gorilla Playsets', 'Cedar Summit', 'KidKraft', 'Backyard Discovery'],
    mainPage: '/book?service=Outdoor+%26+Playsets',
  },
  {
    name: 'Office Furniture Assembly',
    slug: 'office-furniture-assembly',
    bookingParam: 'Office+Assembly',
    tagline: 'Home office and commercial workspace setup done right.',
    intro: 'We assemble desks, standing desks, L-shaped workstations, office chairs, bookcases, filing cabinets, conference tables, and storage for home offices, commercial spaces, and everything in between.',
    heroPhoto: 'service-office-assembly.jpg',
    heroAlt: 'Assembler tightening the leg on a standing desk in a home office',
    heroSummary: 'Desks, chairs, cabinets, and workstations built square, leveled, and ready for a productive day.',
    fromPrice: '$89',
    pricingHighlights: [
      { name: 'Office Chair / File Cabinet', price: '$89', popular: false },
      { name: 'Simple Flat-Pack Desk', price: '$99', popular: false },
      { name: 'L-Shape / Executive Desk', price: '$179', popular: true },
      { name: 'Electric Standing Desk', price: '$199', popular: false },
    ],
    faqs: [
      { q: 'Can you do a full office setup in one visit?', a: 'Yes. we can knock out multiple desks, chairs, and shelving units in a single visit. Bundle pricing applies for 3+ qualifying items booked together.' },
      { q: 'Do you assemble motorized standing desks?', a: 'Yes. We assemble and test all electric standing desks including UPLIFT, Flexispot, Autonomous, and similar brands.' },
      { q: 'Can you handle a commercial office buildout?', a: 'Yes. we work with businesses, real estate offices, and coworking spaces. Contact us for a custom quote on larger commercial projects.' },
    ],
    relatedService: 'furniture-assembly',
    brands: ['UPLIFT', 'Flexispot', 'IKEA', 'Autonomous', 'Hon', 'Steelcase', 'Branch'],
    mainPage: '/book?service=Office+Assembly',
  },
];

// ── PAGE TEMPLATE ──────────────────────────────────────────────────────────
// Real job photos per service, used in the "Recent Work" gallery on city pages.
const OUR_WORK_PHOTOS = {
  'furniture-assembly': [
    { img: 'real-furniture-bed-paneled.png', alt: 'Assembled paneled bed frame in a finished bedroom' },
    { img: 'real-furniture-dresser-white.png', alt: 'Assembled white dresser with drawers fitted' },
    { img: 'real-furniture-dresser-wood.jpg', alt: 'Assembled wood dresser with aligned drawers' },
  ],
  'tv-mounting': [
    { img: 'real-tv-dawg-days.jpg', alt: 'Large TV mounted on a living-room wall above a soundbar' },
    { img: 'real-tv-mount-console.jpg', alt: 'Flat TV mounted on the wall above a media console' },
    { img: 'real-tv-setup-console.jpg', alt: 'TV flush-mounted over a media console with cables concealed' },
  ],
  'smart-home-installation': [
    { img: 'real-smarthome-doorbell-adt.jpg', alt: 'Smart video doorbell installed at a front door' },
    { img: 'real-smarthome-doorbell-vivint.png', alt: 'Smart doorbell camera mounted and wired' },
  ],
  'fitness-equipment-assembly': [
    { img: 'real-fitness-home-gym.jpg', alt: 'Assembled home gym and fitness equipment' },
  ],
  'office-furniture-assembly': [
    { img: 'real-office-cabinets.jpg', alt: 'Assembled office storage cabinets' },
    { img: 'real-office-home-ldesk.jpg', alt: 'Assembled L-shaped home office desk' },
    { img: 'real-office-workstations.jpg', alt: 'Assembled office workstations' },
  ],
  'playset-assembly': [
    { img: 'work-outdoor-playset.jpg', alt: 'Assembler working on a backyard playset frame' },
    { img: 'real-outdoor-gazebo.png', alt: 'Assembled backyard gazebo structure' },
  ],
};

function parseStartingPrice(label) {
  const match = String(label || '').match(/\$(\d+)/);
  return match ? Number(match[1]) : NaN;
}

function assertVisibleStartPrice(service, listKey) {
  const expectedStart = parseStartingPrice(service.fromPrice);
  const visibleStarts = (service[listKey] || [])
    .map((item) => parseStartingPrice(item.price))
    .filter(Number.isFinite);
  const lowestVisible = visibleStarts.length ? Math.min(...visibleStarts) : NaN;

  if (!Number.isFinite(expectedStart) || !Number.isFinite(lowestVisible)) {
    throw new Error(`Unable to validate visible start price for ${service.slug}.`);
  }
  if (lowestVisible > expectedStart) {
    throw new Error(
      `${service.slug} starts at ${service.fromPrice}, but visible examples begin at $${lowestVisible}. Update the visible pricing examples before generating pages.`,
    );
  }
}

function buildOurWork(slug) {
  const photos = OUR_WORK_PHOTOS[slug];
  if (!photos || !photos.length) return '';
  const figs = photos.map((p) =>
    `\n      <figure style="margin:0;border:1.5px solid var(--border);border-radius:var(--radius-xl);overflow:hidden;background:var(--white)"><img src="/images/${p.img}" alt="${esc(p.alt)}" loading="lazy" style="width:100%;height:230px;object-fit:cover;display:block"/></figure>`
  ).join('');
  return `<!-- OUR WORK -->
<section style="background:var(--white);padding:4.5rem 2rem;border-bottom:1px solid var(--border)">
  <div style="max-width:960px;margin:0 auto">
    <div style="text-align:center;margin-bottom:2.5rem">
      <div style="font-size:0.72rem;text-transform:uppercase;letter-spacing:0.12em;color:var(--cyan-dark);font-weight:700;margin-bottom:0.5rem">Recent Work</div>
      <h2 style="font-family:var(--font-display);font-size:clamp(1.6rem,3vw,2.2rem);color:var(--ink)">Real jobs, done right.</h2>
      <p style="font-size:0.95rem;color:var(--muted);margin-top:0.5rem;line-height:1.6">Examples from completed AssembleAtEase projects.</p>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:1.25rem">${figs}
    </div>
  </div>
</section>

`;
}

function generatePage(city, service) {
  const pageSlug = `${service.slug}-${city.slug}-tx`;
  const url = `https://www.assembleatease.com/${pageSlug}`;
  const serviceDisplayName = service.displayName || service.name;
  const heroPhoto = service.heroPhoto || OUR_WORK_PHOTOS[service.slug]?.[0]?.img || 'logo.jpg';
  const heroAlt = service.heroAlt || `${serviceDisplayName} service visit in ${city.name}, TX`;
  const heroImageUrl = `https://www.assembleatease.com/images/${heroPhoto}`;
  const titleFromPrice = service.titleFromPrice || service.fromPrice;
  const title = fitTitle(`${serviceDisplayName} in ${city.name}, TX — From ${titleFromPrice}`);
  const metaDesc = buildMetaDescription(service.slug, city.name);
  const bookingGuidance = city.bookingGuidance || `Include the item count, access details, stairs, room location, and any scheduling constraints when booking in ${city.name}. Complete project notes help us review the appointment and confirm the right assignment.`;

  // JSON-LD schema
  const schema = safeJson({
    '@context': 'https://schema.org',
    '@type': 'Service',
    '@id': `${url}#service`,
    'name': `AssembleAtEase — ${serviceDisplayName} in ${city.name}`,
    'serviceType': serviceDisplayName,
    'image': heroImageUrl,
    'url': url,
    'provider': {
      '@type': 'Organization',
      '@id': 'https://www.assembleatease.com/#organization',
      'name': 'AssembleAtEase',
      'url': 'https://www.assembleatease.com',
      'telephone': '+19792325139',
      'email': 'service@assembleatease.com',
      'foundingLocation': { '@type': 'City', 'name': 'Austin', 'addressRegion': 'TX', 'addressCountry': 'US' },
      'areaServed': { '@type': 'State', 'name': 'Texas' },
    },
    'areaServed': {
      '@type': 'City',
      'name': city.name,
      'containedInPlace': { '@type': 'State', 'name': 'Texas' },
    },
    'hasOfferCatalog': {
      '@type': 'OfferCatalog',
      'name': serviceDisplayName,
      'itemListElement': service.pricingHighlights.map((p, i) => ({
        '@type': 'Offer',
        'position': i + 1,
        'name': p.name,
        'description': p.price,
      })),
    },
  });

  // City-specific FAQ
  const cityFaq = {
    q: `Do you serve ${city.nearby[0]} too?`,
    a: `Online booking is available for valid Texas ZIP codes in ${city.name}, ${city.nearby.join(', ')}, and other Texas communities. Easer assignment depends on the exact address and appointment time.`,
  };

  const allFaqs = [...service.faqs, cityFaq];
  const breadcrumbSchema = safeJson({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    'itemListElement': [
      { '@type': 'ListItem', 'position': 1, 'name': 'Home', 'item': 'https://www.assembleatease.com' },
      { '@type': 'ListItem', 'position': 2, 'name': 'Texas service areas', 'item': 'https://www.assembleatease.com/locations' },
      { '@type': 'ListItem', 'position': 3, 'name': `${serviceDisplayName} in ${city.name}, TX`, 'item': url },
    ],
  });
  const faqSchema = safeJson({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    'mainEntity': allFaqs.map((faq) => ({
      '@type': 'Question',
      'name': faq.q,
      'acceptedAnswer': { '@type': 'Answer', 'text': faq.a },
    })),
  });

  // Pricing cards
  const pricingHighlights = service.pricingHighlights.slice(0, MAX_COMMON_JOBS);
  const pricingCount = pricingHighlights.length;
  const pricingGridClass = getBalancedPricingGridClass(pricingCount);
  const priceCards = pricingHighlights.map(p => `
      <article class="price-card${p.popular ? ' price-card-popular' : ''}">
        <div class="price-card-head">
          <span class="price-card-kicker">Common job</span>
          ${p.popular ? '<span class="price-card-badge">Popular</span>' : ''}
        </div>
        <div class="price-card-name">${esc(p.name)}</div>
        <div class="price-card-bottom">
          <div class="price-card-meta">
            <span class="price-card-label">Common price</span>
            <div class="price-card-price">${esc(p.price)}</div>
          </div>
          <a href="${buildBookingHref(service.bookingParam, p.name)}" class="price-card-link">Book this setup &rarr;</a>
        </div>
      </article>`).join('');

  // FAQ items
  const faqItems = allFaqs.map(f => `
      <div style="background:var(--white);border:1.5px solid var(--border);border-radius:var(--radius-lg);overflow:hidden">
        <button onclick="var a=this.nextElementSibling;a.style.display=a.style.display==='block'?'none':'block';this.querySelector('.faq-chevron').style.transform=a.style.display==='block'?'rotate(180deg)':'rotate(0)'" style="width:100%;display:flex;align-items:center;justify-content:space-between;padding:1rem 1.25rem;background:none;border:none;cursor:pointer;font-family:var(--font-body);font-size:0.9rem;font-weight:600;color:var(--ink);text-align:left">${esc(f.q)} <span class="faq-chevron" style="transition:transform 0.2s;flex-shrink:0;color:var(--muted);font-size:1.1rem">&#8964;</span></button>
        <div style="display:none;padding:0 1.25rem 1rem;font-size:0.875rem;color:var(--muted);line-height:1.75">${esc(f.a)}</div>
      </div>`).join('');

  // Brands
  const brandsHtml = service.brands.map(b =>
    `<span style="background:var(--white);border:1px solid var(--border);border-radius:999px;padding:0.3rem 0.85rem;font-size:0.8rem;font-weight:500;color:var(--ink-soft)">${esc(b)}</span>`
  ).join('\n      ');

  // Service area chips
  const areaChips = [city.name, ...city.nearby].map(n =>
    `<span style="background:var(--white);border:1px solid var(--border);border-radius:999px;padding:0.3rem 0.85rem;font-size:0.8rem;font-weight:500;color:var(--ink-soft)">${esc(n)}, TX</span>`
  ).join('\n      ');

  // Internal links
  const nearbyCityLinks = city.nearby.slice(0, 4).map(n => {
    const c = CITIES.find(x => x.name === n);
    return c && citySupportsService(c, service.slug)
      ? `<div><a href="/${service.slug}-${c.slug}-tx" style="color:var(--cyan-dark);text-decoration:none;font-size:0.875rem;font-weight:500">${esc(serviceDisplayName)} in ${esc(c.name)}</a></div>`
      : '';
  }).filter(Boolean).join('\n          ');
  const serviceAreaLinks = nearbyCityLinks || `<div><a href="${buildBookingHref(service.bookingParam)}" style="color:var(--cyan-dark);text-decoration:none;font-size:0.875rem;font-weight:500">Book ${esc(serviceDisplayName)} anywhere in Texas</a></div>`;
  const serviceAreaLinksTitle = nearbyCityLinks ? `${serviceDisplayName} in Nearby Cities` : 'Statewide Online Booking';

  const otherServiceLinks = SERVICES.filter(s => s.slug !== service.slug).slice(0, 4).map(s =>
    `<div><a href="${citySupportsService(city, s.slug) ? `/${s.slug}-${city.slug}-tx` : buildBookingHref(s.bookingParam)}" style="color:var(--cyan-dark);text-decoration:none;font-size:0.875rem;font-weight:500">${esc(s.displayName || s.name)} in ${esc(city.name)}</a></div>`
  ).join('\n          ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<title>${esc(title)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
${isIndexedLocationPage(city.slug) ? '' : `<meta name="robots" content="noindex, follow"/>
`}<meta name="description" content="${esc(metaDesc)}"/>
<link rel="canonical" href="${esc(url)}"/>
<meta property="og:type" content="website"/>
<meta property="og:title" content="${esc(title)}"/>
<meta property="og:description" content="${esc(metaDesc)}"/>
<meta property="og:url" content="${esc(url)}"/>
<meta property="og:site_name" content="AssembleAtEase"/>
<meta property="og:image" content="${esc(heroImageUrl)}"/>
<meta property="og:image:alt" content="${esc(heroAlt)}"/>
<meta name="twitter:card" content="summary_large_image"/>
<meta name="twitter:title" content="${esc(title)}"/>
<meta name="twitter:description" content="${esc(metaDesc)}"/>
<meta name="twitter:image" content="${esc(heroImageUrl)}"/>
<meta name="twitter:image:alt" content="${esc(heroAlt)}"/>
<script type="application/ld+json">${schema}</script>
<script type="application/ld+json">${breadcrumbSchema}</script>
<script type="application/ld+json">${faqSchema}</script>
<link rel="icon" href="/favicon.ico" sizes="any"/><link rel="icon" type="image/png" sizes="96x96" href="/images/favicon-96.png"/><link rel="icon" type="image/svg+xml" href="/images/favicon.svg"/>
<link rel="apple-touch-icon" href="/images/apple-touch-icon.png" />
<link rel="preconnect" href="https://fonts.googleapis.com"/>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin/>
<link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display:ital@0;1&family=DM+Sans:wght@300;400;500;600&display=swap" rel="preload" as="style" onload="this.onload=null;this.rel='stylesheet'"/>
<noscript><link href="https://fonts.googleapis.com/css2?family=DM+Serif+Display:ital@0;1&family=DM+Sans:wght@300;400;500;600&display=swap" rel="stylesheet"/></noscript>
<link rel="stylesheet" href="/assets/css/marketing.css"/><link rel="stylesheet" href="/assets/css/marketing-desktop.css" media="(min-width:900px)"/>
<script src="/assets/js/site-promo.js" defer></script>
<style>
.pricing-shell{background:linear-gradient(180deg,#ffffff 0%,#f5fbff 100%);border:1px solid rgba(15,23,42,0.08);border-radius:34px;padding:1.5rem;box-shadow:0 28px 62px rgba(15,23,42,0.09)}
.pricing-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:1rem;align-items:stretch}
.price-card{background:linear-gradient(180deg,#ffffff 0%,#fbfdff 100%);border:1px solid rgba(15,23,42,0.08);border-radius:24px;padding:1.15rem 1.15rem 1rem;transition:border-color 0.15s,box-shadow 0.15s,transform 0.15s;display:flex;flex-direction:column;gap:0.95rem;min-height:212px}
.price-card:hover{border-color:rgba(0,191,255,0.45);box-shadow:0 18px 40px rgba(15,23,42,0.10);transform:translateY(-2px)}
.price-card-popular{border-color:rgba(0,191,255,0.42);box-shadow:0 18px 40px rgba(0,191,255,0.12)}
.price-card-head{display:flex;align-items:center;justify-content:space-between;gap:0.6rem}
.price-card-kicker{font-size:0.67rem;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:var(--muted)}
.price-card-badge{font-size:0.62rem;font-weight:700;color:#fff;background:var(--cyan);padding:0.22rem 0.6rem;border-radius:999px;text-transform:uppercase;letter-spacing:0.08em}
.price-card-name{font-size:0.98rem;font-weight:700;color:var(--ink);line-height:1.45;flex:1}
.price-card-bottom{display:flex;align-items:flex-end;justify-content:space-between;gap:0.75rem;margin-top:auto}
.price-card-meta{display:flex;flex-direction:column;gap:0.22rem}
.price-card-label{font-size:0.7rem;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:var(--muted)}
.price-card-price{font-family:var(--font-display);font-size:1.6rem;color:var(--cyan-dark);line-height:1}
.price-card-link{display:inline-flex;align-items:center;justify-content:center;background:var(--white);border:1.5px solid var(--cyan-mid);border-radius:999px;padding:0.7rem 1rem;font-size:0.82rem;font-weight:700;color:var(--cyan-dark);text-decoration:none;white-space:nowrap;transition:all .18s}
.price-card-link:hover{background:var(--cyan-light);border-color:var(--cyan);color:var(--ink)}
.pricing-band{display:flex;align-items:center;justify-content:space-between;gap:1.4rem;margin-top:1rem;padding:1.35rem 1.5rem;border-radius:24px;background:linear-gradient(135deg,#0f3558 0%,#1a6a87 100%);color:#fff}
.pricing-band-copy{max-width:31rem}
.pricing-band-kicker{font-size:0.68rem;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:rgba(255,255,255,0.7);margin-bottom:0.45rem}
.pricing-band-title{font-family:var(--font-display);font-size:1.7rem;line-height:1.08;margin:0 0 0.45rem}
.pricing-band-text{font-size:0.92rem;line-height:1.7;color:rgba(255,255,255,0.82);margin:0}
.pricing-band-actions{display:flex;flex-direction:column;align-items:flex-end;gap:0.9rem}
.pricing-band-note{max-width:23rem;font-size:0.82rem;line-height:1.6;color:rgba(255,255,255,0.8);margin:0;text-align:right}
.how-grid{display:grid;grid-template-columns:1fr auto 1fr auto 1fr;align-items:start;gap:0.5rem}
.city-hero{background:linear-gradient(135deg,#fff8ef 0%,#f4fbff 54%,#edf7f7 100%);padding:4.75rem 2rem 4.25rem;border-bottom:1px solid var(--border)}
.city-hero-grid{max-width:1160px;margin:0 auto;display:grid;gap:2.4rem;align-items:center}
.city-hero-copy{display:flex;flex-direction:column;gap:1rem}
.city-hero-eyebrow{display:inline-flex;align-items:center;gap:0.55rem;align-self:flex-start;flex-wrap:wrap;max-width:100%;background:rgba(255,255,255,0.82);border:1px solid rgba(13,148,193,0.22);border-radius:999px;padding:0.45rem 0.95rem;font-size:0.74rem;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:var(--cyan-dark)}
.city-hero-eyebrow::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--cyan)}
.city-hero-title{font-family:var(--font-display);font-size:clamp(2.25rem,4.7vw,3.55rem);line-height:1.04;color:var(--ink);letter-spacing:-0.03em;margin:0;max-width:100%;overflow-wrap:anywhere;word-break:break-word}
.city-hero-lead{font-size:1.08rem;line-height:1.72;color:var(--ink-soft);margin:0;max-width:37rem}
.city-hero-body{font-size:0.98rem;line-height:1.78;color:var(--muted);margin:0;max-width:35rem}
.city-hero-rating{display:flex;align-items:center;gap:0.4rem;flex-wrap:wrap;font-size:0.92rem;color:var(--ink)}
.city-hero-rating .stars{display:flex;gap:2px;color:#f59e0b}
.city-hero-actions{display:flex;flex-wrap:wrap;gap:0.85rem;align-items:center}
.city-hero-secondary{display:inline-flex;align-items:center;justify-content:center;gap:8px;color:var(--ink);font-family:var(--font-body);font-size:0.98rem;font-weight:600;padding:0.95rem 1.5rem;border-radius:999px;text-decoration:none;border:1.5px solid var(--border);background:rgba(255,255,255,0.72);transition:all .18s}
.city-hero-secondary:hover{border-color:var(--cyan);color:var(--cyan-dark)}
.city-hero-points{display:flex;flex-wrap:wrap;gap:0.75rem}
.city-hero-point{display:inline-flex;align-items:center;gap:0.45rem;background:rgba(255,255,255,0.82);border:1px solid rgba(15,23,42,0.08);border-radius:999px;padding:0.55rem 0.95rem;font-size:0.84rem;color:var(--ink-soft)}
.city-hero-point::before{content:"";width:7px;height:7px;border-radius:50%;background:#28d17c}
.city-hero-media{position:relative}
.city-hero-photo{position:relative;border-radius:30px;overflow:hidden;border:1px solid rgba(15,23,42,0.08);background:#dce9ef;box-shadow:0 30px 70px rgba(15,23,42,0.18)}
.city-hero-photo img{display:block;width:100%;height:100%;min-height:390px;object-fit:cover}
.city-hero-note{position:absolute;left:1rem;bottom:1rem;display:inline-flex;align-items:center;gap:0.5rem;background:rgba(10,18,32,0.82);color:#fff;border:1px solid rgba(255,255,255,0.15);border-radius:999px;padding:0.55rem 0.95rem;font-size:0.8rem;font-weight:600;backdrop-filter:blur(6px)}
.city-hero-note::before{content:"";width:8px;height:8px;border-radius:50%;background:#28d17c;box-shadow:0 0 0 4px rgba(40,209,124,0.24)}
#m-svc-bar{display:none}
@media(max-width:900px){
  .pricing-band{flex-direction:column;align-items:flex-start}
  .pricing-band-actions{align-items:flex-start}
  .pricing-band-note{text-align:left}
}
@media(min-width:901px){
  .pricing-grid--1{grid-template-columns:minmax(0,360px);justify-content:center}
  .pricing-grid--2{grid-template-columns:repeat(2,minmax(260px,320px));justify-content:center}
  .pricing-grid--3{grid-template-columns:repeat(3,minmax(0,1fr))}
  .pricing-grid--4{grid-template-columns:repeat(4,minmax(0,1fr))}
  .pricing-grid--5{grid-template-columns:repeat(6,minmax(0,1fr))}
  .pricing-grid--5 .price-card{grid-column:span 2}
  .pricing-grid--5 .price-card:nth-last-child(2){grid-column:2 / span 2}
  .pricing-grid--5 .price-card:last-child{grid-column:4 / span 2}
  .pricing-grid--6{grid-template-columns:repeat(3,minmax(0,1fr))}
  .pricing-grid--7{grid-template-columns:repeat(8,minmax(0,1fr))}
  .pricing-grid--7 .price-card{grid-column:span 2}
  .pricing-grid--7 .price-card:nth-last-child(3){grid-column:2 / span 2}
  .pricing-grid--7 .price-card:nth-last-child(2){grid-column:4 / span 2}
  .pricing-grid--7 .price-card:last-child{grid-column:6 / span 2}
  .pricing-grid--8{grid-template-columns:repeat(4,minmax(0,1fr))}
}
@media(max-width:700px){.pricing-grid{grid-template-columns:1fr}}
@media(min-width:900px){
  .city-hero-grid{grid-template-columns:minmax(0,1.03fr) minmax(420px,0.97fr)}
}
@media(max-width:768px){
  .nav-inner{padding:0 1rem}
  .nav-inner>.btn-cyan{display:none}
  .nav-easer-link{display:none}
  .city-hero{padding:3.35rem 1rem 3rem}
  .city-hero-title{font-size:clamp(2rem,10vw,2.65rem)}
  .city-hero-photo img{min-height:320px}
  .city-hero-actions{flex-direction:column;align-items:stretch}
  .city-hero-secondary,.city-hero .btn-cyan{justify-content:center}
  .pricing-shell{padding:1rem}
  .pricing-grid{display:flex;flex-direction:column;gap:0.8rem}
  .price-card{min-height:auto;padding:1rem}
  .price-card-bottom{flex-direction:column;align-items:flex-start}
  .price-card-link{width:100%;min-height:44px}
  .pricing-band{padding:1.1rem 1rem}
  .pricing-band-title{font-size:1.4rem}
  .footer{padding-bottom:calc(2rem + env(safe-area-inset-bottom,0px))}
  .btn{min-height:44px}
  #m-svc-bar{display:flex;position:fixed;bottom:0;left:0;right:0;height:64px;padding:0 1.5rem;padding-bottom:env(safe-area-inset-bottom,0px);z-index:290;background:var(--cyan);align-items:center;justify-content:center}
  #m-svc-bar a{color:#fff;font-weight:700;font-size:1.05rem;text-decoration:none;width:100%;text-align:center;display:flex;align-items:center;justify-content:center;gap:6px}
  .how-grid{display:flex!important;flex-direction:column!important;gap:0.75rem!important}
  .how-grid > div:nth-child(2),.how-grid > div:nth-child(4){display:none!important}
  .how-grid > div{width:100%!important;padding:0.95rem 0.5rem!important}
}
</style>
</head>
<body>

${buildPublicNavBlock({ variant: 'service', includeSkipNav: true })}<main id="main-content">

<!-- HERO -->
<section class="city-hero">
  <div class="city-hero-grid">
    <div class="city-hero-copy">
      <div class="city-hero-eyebrow">${esc(city.name)}, TX service area</div>
      <h1 class="city-hero-title">${esc(serviceDisplayName)} in ${esc(city.name)}, TX</h1>
      <p class="city-hero-lead">${esc(service.tagline)}</p>
      <p class="city-hero-body">${esc(service.heroSummary)} Online booking is available for valid Texas ZIP codes in ${esc(city.name)} and nearby communities. Assignment is confirmed after an eligible Easer accepts the appointment.</p>
      <div class="city-hero-rating">
        <strong>Trusted local pros</strong>
        <span style="color:var(--muted)">&bull; Clear pricing before confirmation</span>
        <span style="color:var(--muted)">&bull; Statewide Texas online booking</span>
      </div>
      <div class="city-hero-actions">
        <a href="/book?service=${service.bookingParam}" class="btn btn-cyan btn-lg">Check availability in ${esc(city.name)}</a>
        <a href="#city-pricing" class="city-hero-secondary">See pricing examples</a>
      </div>
      <div class="city-hero-points">
        <span class="city-hero-point">Book online in minutes</span>
        <span class="city-hero-point">One item or multiple rooms</span>
        <span class="city-hero-point">Detailed setup notes welcome</span>
        <span class="city-hero-point">${esc(city.name)} + nearby areas</span>
      </div>
    </div>
    <div class="city-hero-media">
      <div class="city-hero-photo">
        <img src="/images/${heroPhoto}" alt="${esc(heroAlt)}" loading="eager" fetchpriority="high"/>
        <div class="city-hero-note">Real service visit</div>
      </div>
    </div>
  </div>
</section>

${buildOurWork(service.slug)}<!-- HOW IT WORKS -->
<section style="background:var(--off-white);padding:4rem 2rem;border-bottom:1px solid var(--border)">
  <div style="max-width:900px;margin:0 auto">
    <div style="text-align:center;margin-bottom:2.5rem">
      <div style="font-size:0.72rem;text-transform:uppercase;letter-spacing:0.12em;color:var(--cyan-dark);font-weight:700;margin-bottom:0.5rem">Simple Process</div>
      <h2 style="font-family:var(--font-display);font-size:clamp(1.6rem,3vw,2.2rem);color:var(--ink)">A smooth visit from start to finish.</h2>
    </div>
    <div class="how-grid">
      <div style="text-align:center;padding:1.5rem 1rem">
        <div style="width:52px;height:52px;border-radius:50%;background:var(--cyan);color:#fff;font-family:var(--font-display);font-size:1.4rem;display:flex;align-items:center;justify-content:center;margin:0 auto 1rem">1</div>
        <h3 style="font-size:1rem;font-weight:700;color:var(--ink);margin-bottom:0.5rem">Tell us what you need</h3>
        <p style="font-size:0.875rem;color:var(--muted);line-height:1.65">Choose the service, add the details, and pick a time that works for you.</p>
      </div>
      <div style="font-size:1.5rem;color:var(--border);padding-top:2.5rem">&#8594;</div>
      <div style="text-align:center;padding:1.5rem 1rem">
        <div style="width:52px;height:52px;border-radius:50%;background:var(--cyan);color:#fff;font-family:var(--font-display);font-size:1.4rem;display:flex;align-items:center;justify-content:center;margin:0 auto 1rem">2</div>
        <h3 style="font-size:1rem;font-weight:700;color:var(--ink);margin-bottom:0.5rem">We confirm the visit</h3>
        <p style="font-size:0.875rem;color:var(--muted);line-height:1.65">We review the address and job details, then confirm the assignment after an eligible Easer accepts.</p>
      </div>
      <div style="font-size:1.5rem;color:var(--border);padding-top:2.5rem">&#8594;</div>
      <div style="text-align:center;padding:1.5rem 1rem">
        <div style="width:52px;height:52px;border-radius:50%;background:var(--cyan);color:#fff;font-family:var(--font-display);font-size:1.4rem;display:flex;align-items:center;justify-content:center;margin:0 auto 1rem">3</div>
        <h3 style="font-size:1rem;font-weight:700;color:var(--ink);margin-bottom:0.5rem">We get the setup done</h3>
        <p style="font-size:0.875rem;color:var(--muted);line-height:1.65">Your pro arrives ready for the job, finishes carefully, and leaves the space ready to use.</p>
      </div>
    </div>
  </div>
</section>

<!-- PRICING -->
<section id="city-pricing" style="padding:4.5rem 2rem;background:var(--white)">
  <div style="max-width:960px;margin:0 auto">
    <div style="text-align:center;margin-bottom:2.5rem">
      <div style="font-size:0.72rem;text-transform:uppercase;letter-spacing:0.12em;color:var(--cyan-dark);font-weight:700;margin-bottom:0.5rem">Common Jobs</div>
      <h2 style="font-family:var(--font-display);font-size:clamp(1.6rem,3vw,2.2rem);color:var(--ink);margin-bottom:0.6rem">${esc(serviceDisplayName)} jobs we handle in ${esc(city.name)}</h2>
      <p style="font-size:0.95rem;color:var(--muted);max-width:620px;margin:0 auto">A few common requests to help you ballpark the visit. Add the exact items or options in booking so we can confirm the right setup.</p>
    </div>
    <div class="pricing-shell">
      <div class="pricing-grid ${pricingGridClass}" data-pricing-count="${pricingCount}">
        ${priceCards}
      </div>
      <div class="pricing-band">
        <div class="pricing-band-copy">
          <div class="pricing-band-kicker">Need something different?</div>
          <h3 class="pricing-band-title">Tell us the details.</h3>
          <p class="pricing-band-text">If the setup is a little different, add the item list, wall type, or room notes in booking so we can confirm the right visit before it is scheduled.</p>
        </div>
        <div class="pricing-band-actions">
          <a href="/book?service=${service.bookingParam}" class="btn btn-cyan btn-lg">Check Availability in ${esc(city.name)}</a>
          <p class="pricing-band-note">Add item count, wall details, or room notes and we will review everything before the visit.</p>
        </div>
      </div>
    </div>
  </div>
</section>

<!-- BRANDS / WHAT WE WORK WITH -->
<section style="background:var(--off-white);border-top:1px solid var(--border);border-bottom:1px solid var(--border);padding:2rem 2rem">
  <div style="max-width:800px;margin:0 auto;text-align:center">
    <div style="font-size:0.7rem;text-transform:uppercase;letter-spacing:0.1em;color:var(--muted);font-weight:700;margin-bottom:1rem">Brands We Work With Every Day</div>
    <div style="display:flex;flex-wrap:wrap;gap:0.5rem;justify-content:center">
      ${brandsHtml}
    </div>
  </div>
</section>

<!-- SERVICE AREA -->
<section style="background:var(--white);padding:4rem 2rem;border-bottom:1px solid var(--border)">
  <div style="max-width:780px;margin:0 auto;text-align:center">
    <div style="font-size:0.72rem;text-transform:uppercase;letter-spacing:0.12em;color:var(--cyan-dark);font-weight:700;margin-bottom:0.5rem">Service Area</div>
    <h2 style="font-family:var(--font-display);font-size:clamp(1.5rem,2.5vw,2rem);color:var(--ink);margin-bottom:0.75rem">${esc(serviceDisplayName)} Near ${esc(city.name)}</h2>
    <p style="font-size:0.95rem;color:var(--muted);line-height:1.75;margin-bottom:1rem">We accept online bookings for valid Texas ZIP codes in ${esc(city.name)} and surrounding communities. Easer assignment depends on the exact address and appointment availability.</p>
    <p style="font-size:0.9rem;color:var(--muted);line-height:1.75;margin:0 auto 1.75rem;max-width:700px"><strong style="color:var(--ink-soft)">Planning a ${esc(city.name)} appointment:</strong> ${esc(bookingGuidance)}</p>
    <div style="display:flex;flex-wrap:wrap;gap:0.5rem;justify-content:center">
      ${areaChips}
    </div>
  </div>
</section>

<!-- WHY CHOOSE US -->
<section style="background:var(--off-white);padding:4.5rem 2rem;border-bottom:1px solid var(--border)">
  <div style="max-width:960px;margin:0 auto">
    <div style="text-align:center;margin-bottom:2.5rem">
      <div style="font-size:0.72rem;text-transform:uppercase;letter-spacing:0.12em;color:var(--cyan-dark);font-weight:700;margin-bottom:0.5rem">Why Choose Us</div>
      <h2 style="font-family:var(--font-display);font-size:clamp(1.6rem,3vw,2.2rem);color:var(--ink)">A clearer way to book ${esc(serviceDisplayName)} in ${esc(city.name)}.</h2>
      <p style="font-size:0.95rem;color:var(--muted);margin-top:0.5rem;line-height:1.6">Clear scope, trusted local pros, and status updates from booking through completion.</p>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:1.25rem">
      <div style="background:var(--white);border:1.5px solid var(--border);border-radius:var(--radius-xl);padding:1.75rem"><div style="width:34px;height:34px;border-radius:10px;background:var(--cyan-light);border:1px solid var(--cyan-mid);margin-bottom:0.75rem;display:flex;align-items:center;justify-content:center;color:var(--cyan-dark)"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg></div><div class="city-proof-title" style="font-size:0.95rem;font-weight:700;color:var(--ink);margin-bottom:0.5rem">Screened Easers</div><p style="font-size:0.875rem;color:var(--muted);line-height:1.65">Each Easer completes required onboarding before becoming eligible for job assignments.</p></div>
      <div style="background:var(--white);border:1.5px solid var(--border);border-radius:var(--radius-xl);padding:1.75rem"><div style="width:34px;height:34px;border-radius:10px;background:var(--cyan-light);border:1px solid var(--cyan-mid);margin-bottom:0.75rem;display:flex;align-items:center;justify-content:center;color:var(--cyan-dark)"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h16"/><path d="M12 4v16"/></svg></div><div class="city-proof-title" style="font-size:0.95rem;font-weight:700;color:var(--ink);margin-bottom:0.5rem">Careful in-home work</div><p style="font-size:0.875rem;color:var(--muted);line-height:1.65">Floors respected, parts organized, and the setup checked before we leave.</p></div>
      <div style="background:var(--white);border:1.5px solid var(--border);border-radius:var(--radius-xl);padding:1.75rem"><div style="width:34px;height:34px;border-radius:10px;background:var(--cyan-light);border:1px solid var(--cyan-mid);margin-bottom:0.75rem;display:flex;align-items:center;justify-content:center;color:var(--cyan-dark)"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg></div><div class="city-proof-title" style="font-size:0.95rem;font-weight:700;color:var(--ink);margin-bottom:0.5rem">Flexible scheduling</div><p style="font-size:0.875rem;color:var(--muted);line-height:1.65">Choose an available time online. Assignment availability varies by address and appointment.</p></div>
      <div style="background:var(--white);border:1.5px solid var(--border);border-radius:var(--radius-xl);padding:1.75rem"><div style="width:34px;height:34px;border-radius:10px;background:var(--cyan-light);border:1px solid var(--cyan-mid);margin-bottom:0.75rem;display:flex;align-items:center;justify-content:center;color:var(--cyan-dark)"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 6-9 12-9 12s-9-6-9-12a9 9 0 0 1 18 0Z"/><circle cx="12" cy="10" r="3"/></svg></div><div class="city-proof-title" style="font-size:0.95rem;font-weight:700;color:var(--ink);margin-bottom:0.5rem">Texas ZIP validation</div><p style="font-size:0.875rem;color:var(--muted);line-height:1.65">The booking flow checks the Texas ZIP before payment. Easer assignment is confirmed separately.</p></div>
      <div style="background:var(--white);border:1.5px solid var(--border);border-radius:var(--radius-xl);padding:1.75rem"><div style="width:34px;height:34px;border-radius:10px;background:var(--cyan-light);border:1px solid var(--cyan-mid);margin-bottom:0.75rem;display:flex;align-items:center;justify-content:center;color:var(--cyan-dark)"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></div><div class="city-proof-title" style="font-size:0.95rem;font-weight:700;color:var(--ink);margin-bottom:0.5rem">Clear communication</div><p style="font-size:0.875rem;color:var(--muted);line-height:1.65">If we need more detail on wall type, item count, or access, you hear from a real person quickly.</p></div>
      <div style="background:var(--white);border:1.5px solid var(--border);border-radius:var(--radius-xl);padding:1.75rem"><div style="width:34px;height:34px;border-radius:10px;background:var(--cyan-light);border:1px solid var(--cyan-mid);margin-bottom:0.75rem;display:flex;align-items:center;justify-content:center;color:var(--cyan-dark)"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><polyline points="9 12 11 14 15 10"/></svg></div><div class="city-proof-title" style="font-size:0.95rem;font-weight:700;color:var(--ink);margin-bottom:0.5rem">Ready to use when we leave</div><p style="font-size:0.875rem;color:var(--muted);line-height:1.65">Level, square, anchored, or tested as the job requires so the space feels finished.</p></div>
    </div>
  </div>
</section>

<!-- FAQ -->
<section style="background:var(--white);padding:4.5rem 2rem;border-bottom:1px solid var(--border)">
  <div style="max-width:680px;margin:0 auto">
    <div style="text-align:center;margin-bottom:2.5rem">
      <div style="font-size:0.72rem;text-transform:uppercase;letter-spacing:0.12em;color:var(--cyan-dark);font-weight:700;margin-bottom:0.5rem">FAQ</div>
      <h2 style="font-family:var(--font-display);font-size:clamp(1.6rem,3vw,2.2rem);color:var(--ink)">Common questions about ${esc(serviceDisplayName)} in ${esc(city.name)}</h2>
    </div>
    <div style="display:flex;flex-direction:column;gap:0.75rem">
      ${faqItems}
    </div>
  </div>
</section>

<!-- INTERNAL LINKS -->
<section style="background:var(--off-white);padding:3.5rem 2rem;border-bottom:1px solid var(--border)">
  <div style="max-width:960px;margin:0 auto">
    <div style="text-align:center;margin-bottom:2rem">
      <div style="font-size:0.72rem;text-transform:uppercase;letter-spacing:0.12em;color:var(--cyan-dark);font-weight:700;margin-bottom:0.5rem">Explore More</div>
      <h2 style="font-family:var(--font-display);font-size:clamp(1.4rem,2.5vw,1.9rem);color:var(--ink)">${esc(serviceDisplayName)} &amp; More Near ${esc(city.name)}</h2>
    </div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:2.5rem">
      <div>
        <div style="font-size:0.68rem;text-transform:uppercase;letter-spacing:0.1em;color:var(--muted);font-weight:700;margin-bottom:1rem">${esc(serviceAreaLinksTitle)}</div>
        <div style="display:flex;flex-direction:column;gap:0.65rem">
          ${serviceAreaLinks}
        </div>
      </div>
      <div>
        <div style="font-size:0.68rem;text-transform:uppercase;letter-spacing:0.1em;color:var(--muted);font-weight:700;margin-bottom:1rem">Other Services in ${esc(city.name)}</div>
        <div style="display:flex;flex-direction:column;gap:0.65rem">
          ${otherServiceLinks}
        </div>
      </div>
    </div>
    <div style="margin-top:1.75rem;padding-top:1.5rem;border-top:1px solid var(--border);text-align:center">
      <a href="/book" style="color:var(--cyan-dark);font-size:0.875rem;font-weight:500;text-decoration:none">View all services &rarr;</a>
    </div>
  </div>
</section>

<!-- FINAL CTA -->
<section style="background:linear-gradient(135deg,#0d2b45,#134a72);padding:5rem 2rem;text-align:center">
  <div style="max-width:600px;margin:0 auto">
    <h2 style="font-family:var(--font-display);font-size:clamp(2rem,4vw,2.8rem);color:#fff;margin-bottom:1rem">Ready to get it done in ${esc(city.name)}?</h2>
    <p style="font-size:1rem;color:rgba(255,255,255,0.82);margin-bottom:2rem;line-height:1.75">Tell us what is waiting to get done, choose an appointment, and get your pro&rsquo;s name by email when they confirm.</p>
    <a href="/book?service=${service.bookingParam}" style="display:inline-flex;align-items:center;gap:8px;background:#fff;color:#0d2b45;font-family:var(--font-body);font-size:1rem;font-weight:700;padding:1rem 2.5rem;border-radius:999px;text-decoration:none;margin-bottom:1rem">Check availability &rarr;</a>
    <p style="font-size:0.82rem;color:rgba(255,255,255,0.55)"><a href="tel:+19792325139" style="color:rgba(255,255,255,0.7);text-decoration:none">(979) 232-5139</a> &nbsp;&bull;&nbsp; <a href="mailto:service@assembleatease.com" style="color:rgba(255,255,255,0.7);text-decoration:none">service@assembleatease.com</a></p>
  </div>
</section>

</main>

${buildPublicFooterBlock({
  variant: 'service_support',
  tagline: 'Professional furniture assembly, TV mounting, smart home setup, office assembly, and outdoor assembly with online booking across Texas.',
})}
${buildPublicCookieConsentBlock()}

</body>
</html>`;
}

// ── WRITE FILES ────────────────────────────────────────────────────────────
let generated = 0;
let skippedFlagships = 0;
const sitemapEntries = [];
const sitemapPath = join(ROOT, 'sitemap.xml');
let sitemap = readFileSync(sitemapPath, 'utf8');
// Regeneration is not a content modification date. Preserve existing valid
// dates; maintain them explicitly when a page's substantive content changes.
const existingLastmods = new Map();
for (const match of sitemap.matchAll(/<url>\s*([\s\S]*?)<\/url>/g)) {
  const url = match[1].match(/<loc>([^<]+)<\/loc>/)?.[1];
  if (!url) continue;
  const value = match[1].match(/<lastmod>([^<]+)<\/lastmod>/)?.[1];
  const day = value?.slice(0, 10);
  const valid = value && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)
    && !Number.isNaN(Date.parse(value))
    && !Number.isNaN(Date.parse(day))
    && new Date(day).toISOString().slice(0, 10) === day;
  existingLastmods.set(url, valid ? value : null);
}
const TOTAL_LOCATION_PAGE_COUNT = SERVICES.reduce(
  (count, service) => count + CITIES.filter((city) => citySupportsService(city, service.slug)).length,
  0,
);
const CITY_PAGE_COUNT = TOTAL_LOCATION_PAGE_COUNT - FLAGSHIP_AUSTIN_PAGES.size;

for (const service of SERVICES) {
  assertVisibleStartPrice(service, 'pricingHighlights');
}

for (const service of SERVICES) {
  for (const city of CITIES) {
    if (!citySupportsService(city, service.slug)) continue;
    const pageSlug = `${service.slug}-${city.slug}-tx`;
    const filename = `${pageSlug}.html`;
    const pageUrl = `https://www.assembleatease.com/${pageSlug}`;
    const lastmod = existingLastmods.has(pageUrl) ? existingLastmods.get(pageUrl) : TODAY;
    if (isIndexedLocationPage(city.slug)) {
      sitemapEntries.push(`  <url><loc>${pageUrl}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}<priority>0.8</priority></url>`);
    }
    if (FLAGSHIP_AUSTIN_PAGES.has(filename)) {
      skippedFlagships++;
      process.stdout.write(`\r  Kept flagship ${skippedFlagships}/${FLAGSHIP_AUSTIN_PAGES.size}: ${filename}                    `);
      continue;
    }
    const html = generatePage(city, service);
    writeFileSync(join(ROOT, filename), html, 'utf8');
    generated++;
    process.stdout.write(`\r  Generated ${generated}/${CITY_PAGE_COUNT}: ${filename}                    `);
  }
}

console.log(`\n  Wrote ${generated} city pages. Kept ${skippedFlagships} Austin flagship pages for the flagship builder.`);

// ── UPDATE SITEMAP ─────────────────────────────────────────────────────────
// Remove any previously generated location page entries (idempotent re-runs)
sitemap = sitemap.replace(/\s*<url>[\s\S]*?<\/url>/g, (entry) => {
  const url = entry.match(/<loc>([^<]+)<\/loc>/)?.[1] || '';
  return /^https:\/\/www\.assembleatease\.com\/(furniture-assembly|tv-mounting|smart-home-installation|fitness-equipment-assembly|playset-assembly|office-furniture-assembly)-[a-z-]+-tx$/.test(url) ? '' : entry;
});

// Insert before closing </urlset>
sitemap = sitemap.replace('</urlset>', `${sitemapEntries.join('\n')}\n</urlset>`);

writeFileSync(sitemapPath, sitemap, 'utf8');
console.log(`  sitemap.xml updated (+${sitemapEntries.length} entries).`);

// Keep the only visible city directory on the footer-linked Locations page.
const locationsPath = join(ROOT, 'locations.html');
let locationsHtml = readFileSync(locationsPath, 'utf8');
const marketLinksPattern = /<!-- TEXAS_MARKET_LINKS:START -->[\s\S]*?<!-- TEXAS_MARKET_LINKS:END -->/;
if (!marketLinksPattern.test(locationsHtml)) {
  throw new Error('Could not locate the governed Texas market directory in locations.html.');
}
const marketLinks = [...CITIES]
  .sort((left, right) => left.name.localeCompare(right.name))
  .map((city) => `              <a href="/furniture-assembly-${city.slug}-tx">Furniture assembly in ${esc(city.name)} <svg viewBox="0 0 24 24"><path d="m9 18 6-6-6-6" /></svg></a>`)
  .join('\n');
locationsHtml = locationsHtml.replace(
  marketLinksPattern,
  `<!-- TEXAS_MARKET_LINKS:START -->\n${marketLinks}\n<!-- TEXAS_MARKET_LINKS:END -->`,
);
writeFileSync(locationsPath, locationsHtml, 'utf8');
console.log(`  locations.html market directory updated (+${CITIES.length} cities).`);
console.log(`\nDone. Generated ${sitemapEntries.length} governed Texas city/service sitemap entries.`);
