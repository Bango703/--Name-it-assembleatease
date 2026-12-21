// Who moves next on a custom quote waiting for its price. ONE rule for the
// owner's Leads board (api/_lead-queue.js) and the customer's status line
// (api/booking/_customer-status.js, read by api/booking/track.js and
// api/booking/customer-bookings.js).
//
// Our last message to the customer, newer than their last one, means we asked
// them something and wait for their reply. An automatic reply from AI assist
// (ai_assist_drafts status 'auto_sent') is not that: it never stops the
// owner's reply clock and never tells the customer we are waiting on them.
//
// Review, 2026-12-19: the board moved a quote to "Waiting on customer" after
// any owner message, while the customer's page still said "We'll email your
// price". Each side was told the other moved next.

import { isQuoteAwaitingPrice } from './_quote-state.js';

export const QUOTE_THREAD_MESSAGE_FIELDS = 'id, booking_id, sender, recipient_type, created_at';

const toMs = (value) => {
  if (value == null || value === '') return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
};

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * The last message each way on one booking's thread:
 * { lastOwnerAt, lastCustomerAt } in milliseconds, or null.
 * automaticIds: ids of messages AI assist sent on its own; they are not ours.
 */
export function quoteThreadTimes(bookingId, messages = [], { automaticIds = new Set() } = {}) {
  const own = (messages || []).filter(m => m && m.booking_id === bookingId);
  const ours = own
    .filter(m => m.sender === 'owner' && (m.recipient_type || 'customer') === 'customer' && !automaticIds.has(m.id))
    .map(m => toMs(m.created_at)).filter(t => t != null);
  const theirs = own.filter(m => m.sender === 'customer').map(m => toMs(m.created_at)).filter(t => t != null);
  return {
    lastOwnerAt: ours.length ? Math.max(...ours) : null,
    lastCustomerAt: theirs.length ? Math.max(...theirs) : null,
  };
}

/** We wrote last: our answer is newer than anything they sent since. */
export function waitingOnCustomer({ answeredAt, lastCustomerAt }) {
  return Boolean(answeredAt) && (!lastCustomerAt || lastCustomerAt <= answeredAt);
}

/**
 * Read the threads of these bookings, and which of our messages AI assist sent
 * on its own. Never throws: { messages, automaticIds, failures: [{ source, error }] }.
 * A failed read leaves its part empty and is named in failures.
 */
export async function loadQuoteThreads(sb, bookingIds = [], { chunkSize = 150 } = {}) {
  const ids = [...new Set((bookingIds || []).filter(Boolean))];
  const out = { messages: [], automaticIds: new Set(), failures: [] };
  if (!ids.length) return out;
  for (const part of chunks(ids, chunkSize)) {
    try {
      const { data, error } = await sb.from('messages')
        .select(QUOTE_THREAD_MESSAGE_FIELDS)
        .in('booking_id', part)
        .in('sender', ['owner', 'customer'])
        .order('created_at', { ascending: true })
        .limit(2000);
      if (error) throw error;
      out.messages.push(...(data || []));
    } catch (error) {
      out.failures.push({ source: 'quote booking messages', error });
    }
    try {
      const { data, error } = await sb.from('ai_assist_drafts')
        .select('booking_id, sent_message_id')
        .in('booking_id', part)
        .eq('status', 'auto_sent')
        .limit(2000);
      if (error) throw error;
      for (const row of data || []) if (row?.sent_message_id) out.automaticIds.add(row.sent_message_id);
    } catch (error) {
      out.failures.push({ source: 'automatic replies', error });
    }
  }
  return out;
}

/**
 * What customerStatusLabel needs for these bookings: Map of booking id ->
 * { quoteWaitingOnCustomer }. Only quotes waiting for their price are read.
 * A thread that could not be read is left out, so the customer sees the
 * default words and never a claim we could not check.
 */
export async function quoteStatusContexts(sb, bookings = []) {
  const quotes = (bookings || []).filter(b => b?.id && isQuoteAwaitingPrice(b));
  const contexts = new Map();
  if (!quotes.length) return contexts;
  const threads = await loadQuoteThreads(sb, quotes.map(b => b.id));
  if (threads.failures.some(f => f.source === 'quote booking messages')) {
    for (const f of threads.failures) console.error('Quote thread read failed:', f.source, f.error?.code || '', f.error?.message || f.error);
    return contexts;
  }
  for (const b of quotes) {
    const t = quoteThreadTimes(b.id, threads.messages, { automaticIds: threads.automaticIds });
    contexts.set(b.id, { quoteWaitingOnCustomer: waitingOnCustomer({ answeredAt: t.lastOwnerAt, lastCustomerAt: t.lastCustomerAt }) });
  }
  return contexts;
}
