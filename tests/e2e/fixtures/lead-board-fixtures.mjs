// Leads board worlds for the look guard (tests/e2e/owner-lead-board-look.spec.mjs)
// and for screenshots. Every board is built by the SERVER's own code
// (api/_lead-queue.js computeLeadQueue, api/owner/live-ops.js leadBoardPayload),
// so lanes, membership, labels and each card's step are the server's decision.
// All names, emails and phones are invented.
import { computeLeadQueue } from '../../../api/_lead-queue.js';
import { supportHours } from '../../../api/_business-hours.js';
import { leadBoardPayload, leadNeedsYouAlert } from '../../../api/owner/live-ops.js';

// Wednesday Dec 23, 2026, 10:00 AM Central.
export const NOW = new Date('2026-12-23T16:00:00Z');
const NOW_MS = NOW.getTime();
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const ago = ms => new Date(NOW_MS - ms).toISOString();
const ahead = ms => new Date(NOW_MS + ms).toISOString();
const u = n => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;

const contactCase = over => ({
  case_type: 'support', source: 'contact_form', source_ref: 'fixture', status: 'open', severity: 'normal',
  booking_id: null, customer_phone: null, created_by_type: 'customer', last_public_update_at: null, ...over,
  created_by_name: over.customer_name,
});
const quoteBooking = over => ({
  status: 'pending', payment_status: 'not_required', payment_method_type: 'card', is_test_booking: false,
  service: 'Custom quote', service_city: 'Austin', service_zip: '78701', date: '2026-12-30', time: '10:00 AM - 12:00 PM',
  quote_sent_at: null, ...over,
});
const LONG = 'We just moved into a third-floor walk-up and have a king bed frame with a storage base, two tall dressers, a sectional sofa '
  + 'with a chaise, a sit-stand desk and a TV that needs to go on a brick wall above the fireplace. The elevator is out until next month.';

function board(world) {
  return leadBoardPayload(computeLeadQueue({
    now: NOW_MS, hours: supportHours({}), ownerAddress: 'owner@example.test',
    bookings: world.bookings || [], cases: world.cases || [], caseEvents: [], startedQuotes: world.startedQuotes || [],
    candidates: world.candidates || [], risks: world.risks || [], proposals: world.proposals || [],
    unavailable: world.unavailable || [],
    migration145: { applied: true, missing: [] },
  }));
}

/** Nothing open anywhere. */
export function emptyBoard() {
  return board({});
}

/** The owner's 2026-12-24 screenshot: two contact-form requests waiting on the customer, every other lane empty. */
export function waitingPairBoard() {
  return board(pairWorld());
}
function pairWorld() {
  return {
    cases: [
      contactCase({
        id: u(1), case_ref: 'AAE-CS-LOOKWAIT1', status: 'waiting_customer', subject: 'Crib and changing table for the nursery',
        description: 'Hi, we have a convertible crib and a changing table arriving Saturday. Could someone put both together the same day? '
          + 'The nursery is upstairs and the boxes will be in the garage.',
        customer_name: 'Wendell Fixture', customer_email: 'wendell@example.test', created_at: ago(DAY + 2 * HOUR),
      }),
      contactCase({
        id: u(2), case_ref: 'AAE-CS-LOOKWAIT2', status: 'waiting_customer', subject: 'Mount a 65 inch TV and hide the cables',
        description: 'Looking to get a 65 inch TV mounted in the living room with the cords run inside the wall. We already bought the mount. '
          + 'Is there a time next week that works?',
        customer_name: 'Priya Sample', customer_email: 'priya@example.test', created_at: ago(DAY + 5 * HOUR),
      }),
    ],
  };
}

/** About a dozen requests across every lane, with long titles and excerpts. */
export function spreadBoard() {
  const cases = [
    contactCase({ id: u(11), case_ref: 'AAE-CS-LOOKOVER1', subject: 'Whole apartment setup after a move: bedroom, living room and a home office with a standing desk', description: LONG, customer_name: 'Gideon Placeholder', customer_email: 'gideon@example.test', created_at: ago(3 * DAY) }),
    contactCase({ id: u(12), case_ref: 'AAE-CS-LOOKNEED2', subject: 'Peloton Tread assembly', description: 'Delivery leaves it in the garage. It needs to go to a second-floor bonus room.', customer_name: 'Ottilie Example', customer_email: 'ottilie@example.test', created_at: ago(4 * HOUR) }),
    { ...contactCase({ id: u(13), case_ref: 'AAE-CS-LOOKPHONE', source: 'system', source_ref: 'telnyx-ai:call-look', created_by_type: 'system', subject: 'Phone request', description: 'Topic: New service request\nSummary: Wants a 12 by 14 cedar gazebo built on a new paver patio, kit already delivered\nCity: Round Rock\nZIP code: 78664', customer_name: 'Barnaby Testcase', customer_email: '', customer_phone: '+15125550190', created_at: ago(6 * HOUR) }), created_by_name: 'Sora (AI intake)' },
    contactCase({ id: u(14), case_ref: 'AAE-CS-LOOKWAIT3', status: 'waiting_customer', subject: 'Wall shelves in a nursery', description: 'Three floating shelves above the changing table.', customer_name: 'Henrietta Mock', customer_email: 'henrietta@example.test', created_at: ago(2 * DAY) }),
    contactCase({ id: u(15), case_ref: 'AAE-CS-LOOKHELD1', subject: 'Grow your business with more booked calls every single week guaranteed', description: 'We help home service companies get more calls. Book a call this week and we will show you how.', customer_name: 'Pitch Sender', customer_email: 'pitch@pitch.example.test', created_at: ago(3 * HOUR) }),
    contactCase({ id: u(16), case_ref: 'AAE-CS-LOOKBOOKD', subject: 'Playset in the backyard', description: 'A backyard playset and a climbing frame. Text me.', customer_name: 'Rosalind', customer_email: '', customer_phone: '512-555-0144', created_at: ago(9 * DAY) }),
  ];
  const bookings = [
    quoteBooking({ id: u(21), ref: 'AAE-LOOKQUOTE1', details: 'Wall unit with three pieces, a 75 inch TV above the fireplace and a floating media console with a soundbar shelf', customer_name: 'Tobiah Sampleton', customer_email: 'tobiah@example.test', customer_phone: '+15125550111', created_at: ago(2 * HOUR) }),
    quoteBooking({ id: u(22), ref: 'AAE-LOOKAGENT1', details: 'Two IKEA PAX wardrobes with sliding doors, 236 cm tall', customer_name: 'Agnes Draftworth', customer_email: 'agnes@example.test', customer_phone: '+15125550112', created_at: ago(90 * 60 * 1000) }),
    quoteBooking({ id: u(23), ref: 'AAE-LOOKSENT01', payment_status: 'quote_pending_approval', details: 'Office suite: six desks and two conference tables', customer_name: 'Katarina Fakename', customer_email: 'katarina@example.test', customer_phone: '+15125550113', quote_sent_at: ago(20 * HOUR), created_at: ago(30 * HOUR) }),
  ];
  const startedQuotes = [
    { id: u(31), request_ref: 'MR-LOOK1', source: 'quote_started', status: 'new', customer_name: 'Lindsay Notreal', customer_email: 'lindsay@example.test', customer_phone: '', requested_service: 'Office Furniture Assembly', services: [], details: 'Six sit-stand desks, six task chairs and two conference tables for a new suite on the fourth floor', city: 'Austin', zip_code: '78701', created_at: ago(5 * HOUR), last_contacted_at: null },
    { id: u(32), request_ref: 'MR-LOOK2', source: 'booking_wait', status: 'new', customer_name: 'Ferdinand Stub', customer_email: 'ferdinand@example.test', customer_phone: '', requested_service: 'Fitness Equipment Assembly', services: [], details: 'Asked to wait at booking. A home gym rack with a cable pulley', city: 'Pflugerville', zip_code: '78660', created_at: ago(8 * HOUR), last_contacted_at: null },
  ];
  const risks = [
    { id: u(41), case_id: u(15), booking_id: null, market_request_id: null, intent: 'pitch', score: 65, level: 'hold', signals: [{ code: 'sales_pitch', label: 'A sales pitch to us that asks for no service', points: 35, hard: false, evidence: '"Book a call"' }], hold_expires_at: ahead(20 * HOUR), owner_verdict: null, superseded_at: null, created_at: ago(3 * HOUR) },
    { id: u(42), case_id: u(13), booking_id: null, market_request_id: null, intent: 'quote', score: 30, level: 'review', signals: [{ code: 'duplicate_text', label: 'The same words as another request in the last 30 days', points: 30, hard: false, evidence: 'Same words as a request on 2026-12-10.' }], hold_expires_at: null, owner_verdict: null, superseded_at: null, created_at: ago(6 * HOUR) },
  ];
  const proposals = [
    { id: u(51), booking_id: u(22), status: 'pending', updated_at: ago(5 * 60 * 1000) },
    { id: u(52), booking_id: u(21), status: 'drafted', total_cents: 41850, confidence: 'medium', updated_at: ago(30 * 60 * 1000) },
  ];
  const candidates = [{
    id: u(61), ref: 'AAE-LOOKHOUSE1', status: 'confirmed', payment_status: 'authorized', payment_method_type: 'card', is_test_booking: false,
    customer_name: 'Rosalind Mockingbird', customer_email: 'rosalind@example.test', customer_phone: '+15125550144', service: 'Outdoor & Playsets', service_city: 'Austin', service_zip: '78745',
    created_at: ago(8 * DAY), items: ['Swing set / backyard playset assembly', 'Monkey bars / climbing frame'], itemText: 'Swing set / backyard playset assembly / Monkey bars / climbing frame',
  }];
  return board({ cases, bookings, startedQuotes, risks, proposals, candidates });
}

export const BOARDS = { empty: emptyBoard, pair: waitingPairBoard, spread: spreadBoard };

// A board where one source was not read: its numbers are a floor, not a count.
const NOT_READ = [{ source: 'Contact-form cases', reason: 'timed out' }];
/** Nothing came back and one source was not read. */
export function partialEmptyBoard() {
  return board({ unavailable: NOT_READ });
}
/** The owner's two waiting requests, with one source not read. */
export function partialPairBoard() {
  return board({ ...pairWorld(), unavailable: NOT_READ });
}

/** Live Ops as api/owner/live-ops.js sends it, around one board. */
export function liveOpsFor(leads) {
  const alert = leadNeedsYouAlert(leads);
  return {
    businessDate: '2026-12-23',
    summary: { leadsNeedYou: leads.counts.needs_you, leadsOverdue: leads.counts.overdue, leadsTotal: leads.counts.total },
    alerts: alert ? [alert] : [],
    activeJobs: [], todaySchedule: [], onlineEasers: [], recentFailures: [], damageReports: [], quoteNeedsPricing: [],
    leads,
  };
}
