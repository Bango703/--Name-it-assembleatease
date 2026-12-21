// The bank the automatic Easer-pay top-ups pull from.
//
// This module is the one owner (Article 1) of the platform's top-up payment
// method: which PaymentMethod a top-up names, whether Stripe may pull from it
// (the mandate), and why a top-up Stripe refused needs the owner rather than a
// retry. It reads Stripe and its own table; the owner's words live in
// api/_easer-pay-in-stripe.js, which is the only caller.
//
// Why. 2026-12-21, AAE-JMVJPSQXFJ: the owner verified the bank with
// micro-deposits and pressed Try again now. Stripe refused the top-up:
// "BankAccount ba_... must have an active mandate to be valid. Please
// associate a mandate with this BankAccount by passing mandate_data to
// SetupIntents." A top-up with no payment method uses the default bank, and
// that bank now needs a mandate. Stripe's top-up guide ("Set up your default
// bank account as a PaymentMethod", docs.stripe.com/connect/top-ups-with-payment-method)
// creates it with a SetupIntent: attach_to_self, flow_directions inbound, the
// default bank account as payment_method, an offline customer acceptance and
// confirm. The top-up then names that PaymentMethod.
//
// The mandate is the owner's consent: requestTopupMandate runs only when the
// owner presses Allow bank pulls (api/owner/easer-pay-in-stripe.js). Nothing
// here creates one on deploy or from a cron; the cron only reads.
//
// Storage: platform_topup_funding_source (migration 146), one row per
// currency. Before the migration is applied everything still works: the source
// is read from Stripe (read-only) on each run, and the state says
// needsMigration.
import { createHash, createHmac } from 'node:crypto';
import { writeFinancialAudit } from './_financial-audit.js';
import { consentHashSecret } from './_legal-consent.js';

const DAY_MS = 24 * 3600000;

// Every query names the table as a literal, so scripts/check-status-constraint-drift.mjs
// checks what is written here against migration 146 (Article 7).
export const TOPUP_FUNDING_SOURCE_TABLE = 'platform_topup_funding_source';
export const TOPUP_FUNDING_SOURCE_SELECT = [
  'currency', 'status', 'reason', 'payment_method_id', 'bank_account_id', 'setup_intent_id',
  'mandate_id', 'mandate_status', 'microdeposit_type', 'microdeposit_arrival_at', 'attempt',
  'activated_at', 'set_by', 'consented_at', 'last_error', 'created_at', 'updated_at',
].join(', ');

// Stored states (migration 146 holds the same list).
//   active           Stripe may pull: the mandate is active.
//   needs_owner      Stripe refused, or the owner never allowed it: reason says which.
//   requires_action  Stripe sent micro-deposits to check the bank.
//   confirming       Stripe is still confirming (processing, or a pending mandate).
export const FUNDING_SOURCE_STATUSES = Object.freeze(['active', 'needs_owner', 'requires_action', 'confirming']);

// A top-up refusal (or a refused bank OK) that only the owner can fix: Stripe
// would refuse the same request again, so no automatic retry is made until the
// bank is allowed again (refusalClearedBySource).
export const BANK_PULL_REASONS = Object.freeze(['bank_unverified', 'mandate_missing', 'payment_method_not_enabled', 'invalid_payment_method']);
// Why a stored source needs the owner, beyond the four above.
export const FUNDING_SOURCE_REASONS = Object.freeze([...BANK_PULL_REASONS, 'verification_failed', 'refused']);

// A top-up that names a PaymentMethod is sent at a Stripe API version that
// accepts it. stripe-node 22.0.2 pins 2026-03-25.dahlia; Topup#create gained
// payment_method in 2026-06-24.dahlia and the Topup object in 2026-07-29.dahlia
// (Stripe changelog). Monthly versions inside dahlia carry no breaking change.
export const TOPUP_PAYMENT_METHOD_API_VERSION = '2026-07-29.dahlia';

// ── Small helpers ───────────────────────────────────────────────────────────
const toMs = (now) => (now instanceof Date ? now.getTime() : Number.isFinite(Number(now)) && now != null ? Number(now) : Date.now());
const isoAt = (ms) => new Date(ms).toISOString();
const idOf = (v) => (typeof v === 'string' ? v : v?.id || null);
const secIso = (s) => (Number.isFinite(Number(s)) && Number(s) > 0 ? isoAt(Number(s) * 1000) : null);

/** True when a PostgREST / Postgres error means a column or table is missing. */
export function isSchemaMissingError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  if (['42703', 'PGRST204', '42P01', 'PGRST205'].includes(code)) return true;
  return /does not exist|could not find the .* (column|table)|schema cache/i.test(String(error.message || ''));
}

function isUniqueViolation(error) {
  return String(error?.code || '') === '23505' || /duplicate key|unique constraint/i.test(String(error?.message || ''));
}

function stripeCode(err) {
  return err?.code || err?.raw?.code || null;
}

/** A refusal Stripe will give again for the same request (4xx, not a conflict or a rate limit). */
function definitiveRefusal(err) {
  if (!err) return false;
  if (err.type === 'StripeInvalidRequestError' || err.type === 'StripeCardError') return true;
  const status = Number(err.statusCode || err.raw?.statusCode || 0);
  return status >= 400 && status < 500 && ![409, 429].includes(status);
}

// ── Top-up idempotency keys ─────────────────────────────────────────────────
// A top-up row's key fixes what it is sent with: the key names the
// PaymentMethod when there is one, so a key that reached Stripe never changes
// its parameters (Stripe refuses a key reused with others, and a new key could
// pull twice). A key written before this module (no PaymentMethod) is sent, if
// ever again, exactly as it was first sent. A new PaymentMethod is only ever
// used by a new row (the next seq), whose key names it.
const KEY_PM = /-((?:ba|pm)_[A-Za-z0-9]+)$/;

export function topupIdempotencyKey(bookingId, seq, paymentMethodId = null) {
  const base = `easer-pay-topup-${bookingId}-${seq}`;
  return paymentMethodId ? `${base}-${paymentMethodId}` : base;
}

/** The PaymentMethod a top-up key was written for, or null (sent with none). */
export function topupKeyPaymentMethod(key) {
  return KEY_PM.exec(String(key || ''))?.[1] || null;
}

// ── Refusals ────────────────────────────────────────────────────────────────
// Stripe's top-up and SetupIntent refusals that need the owner. Matched on
// Stripe's code when it gives one and on its message otherwise: the two known
// top-up refusals (2026-12-20 and 2026-12-21) arrived with no code at all.
const REFUSAL_RULES = Object.freeze([
  {
    reason: 'bank_unverified',
    codes: ['bank_account_unverified', 'bank_account_verification_failed'],
    match: /bank account has not been verified|verify your bank account/i,
  },
  {
    reason: 'mandate_missing',
    codes: ['setup_intent_mandate_invalid', 'mandate_invalid'],
    match: /must have an active mandate|associate a mandate|mandate (?:is|was|has been) (?:inactive|revoked|invalid)|no active mandate/i,
  },
  {
    reason: 'payment_method_not_enabled',
    codes: ['payment_method_unactivated'],
    match: /payment method type .{0,40}(?:not activated|is not enabled|not enabled for)|not activated (?:for|on) (?:this|your) account|activate .{0,40} in (?:the|your) dashboard|turn on .{0,40}payment method/i,
  },
  {
    reason: 'invalid_payment_method',
    codes: ['payment_method_unsupported_type', 'bank_account_unusable', 'payment_method_not_available'],
    match: /not set up for inbound|unsupported (?:payment method )?type|no such (?:payment_?method|bank_?account)|invalid payment ?method|payment ?method .{0,40}cannot be used/i,
  },
]);

/**
 * Pure: the owner-action reason for a Stripe refusal, one of
 * BANK_PULL_REASONS, or null (retryable, or not known). Never reads Stripe.
 */
export function classifyTopupRefusal({ code = null, message = '' } = {}) {
  const c = String(code || '');
  const text = String(message || '');
  for (const rule of REFUSAL_RULES) {
    if (c && rule.codes.includes(c)) return rule.reason;
  }
  for (const rule of REFUSAL_RULES) {
    if (rule.match.test(text)) return rule.reason;
  }
  return null;
}

export function isBankPullReason(reason) {
  return BANK_PULL_REASONS.includes(reason);
}

// ── The platform's bank ─────────────────────────────────────────────────────

/** The first ba_ id named in Stripe's text, or null. Read server-side only. */
export function bankNamedInText(text) {
  return /\bba_[A-Za-z0-9]+/.exec(String(text || ''))?.[0] || null;
}

/**
 * The bank a top-up with no payment method pulls from: the platform's default
 * USD bank account. Stripe has no read for it on this account (the external
 * accounts list is refused), so it is the destination of the newest USD bank
 * payout, else the BankAccount Stripe named in its own refusal (hint). It is
 * checked as a us_bank_account PaymentMethod of the platform itself (no
 * customer). Read-only. Returns { bankAccountId, paymentMethodId, error,
 * unreadable, unanswered }. When no bank is found, unreadable says a read
 * failed (the payouts list, or a candidate Stripe did not answer for), so
 * "no bank" is not known; unanswered says Stripe gave no answer at all. Only
 * a complete read that found none is "no bank" (unreadable false).
 */
export async function findPlatformBank(stripe, { hint = null } = {}) {
  const candidates = [];
  let error = null;
  let unreadable = false;
  let unanswered = false;
  try {
    const page = await stripe.payouts.list({ limit: 10 });
    const payout = (page?.data || []).find(p => String(p?.currency || '').toLowerCase() === 'usd'
      && (p?.type == null || p.type === 'bank_account')
      && /^ba_/.test(String(idOf(p.destination) || '')));
    if (payout) candidates.push(idOf(payout.destination));
  } catch (err) {
    error = err?.message || String(err);
    unreadable = true;
    if (!definitiveRefusal(err)) unanswered = true;
  }
  if (hint && /^ba_/.test(hint) && !candidates.includes(hint)) candidates.push(hint);
  for (const id of candidates) {
    try {
      const pm = await stripe.paymentMethods.retrieve(id);
      if (pm?.type === 'us_bank_account' && !pm.customer) return { bankAccountId: id, paymentMethodId: pm.id || id, error: null, unreadable: false, unanswered: false };
      error = `${id} is not a us_bank_account PaymentMethod of the platform`;
    } catch (err) {
      error = err?.message || String(err);
      // Stripe answered "no such" for this id: not a bank. No answer: unknown.
      if (!definitiveRefusal(err)) { unreadable = true; unanswered = true; }
    }
  }
  return { bankAccountId: null, paymentMethodId: null, error: error || 'No USD bank payout and no bank named in a refusal', unreadable, unanswered };
}

/** The ba_ Stripe named in the platform's latest refused top-up, or null. */
async function bankNamedInRefusals(sb) {
  try {
    const { data, error } = await sb.from('easer_pay_funding')
      .select('failure_message, resolved_at')
      .eq('status', 'refused')
      .order('resolved_at', { ascending: false })
      .limit(20);
    if (error) return null;
    for (const r of data || []) {
      const id = bankNamedInText(r.failure_message);
      if (id) return id;
    }
  } catch { /* a hint only */ }
  return null;
}

// ── What a SetupIntent says ─────────────────────────────────────────────────

/**
 * The source a SetupIntent describes, reading its mandate when it succeeded.
 * Never throws: a mandate that cannot be read is 'unchecked' (whether Stripe
 * may pull is not known; never "confirming", which Stripe did not say).
 */
async function sourceFromSetupIntent(stripe, si, { nowMs }) {
  const base = {
    setupIntentId: si?.id || null,
    paymentMethodId: idOf(si?.payment_method),
    mandateId: idOf(si?.mandate),
    mandateStatus: null,
    microdepositType: null,
    microdepositArrivalAt: null,
    reason: null,
  };
  if (si?.status === 'succeeded') {
    if (!base.mandateId) return { ...base, state: 'needs_owner', reason: 'mandate_missing' };
    try {
      const mandate = await stripe.mandates.retrieve(base.mandateId);
      const status = mandate?.status || null;
      if (status === 'active') return { ...base, state: 'active', mandateStatus: status, activatedAt: isoAt(nowMs) };
      if (status === 'inactive') return { ...base, state: 'needs_owner', reason: 'mandate_missing', mandateStatus: status };
      return { ...base, state: 'confirming', mandateStatus: status };
    } catch (err) {
      return { ...base, state: 'unchecked', error: err?.message || String(err), unanswered: !definitiveRefusal(err) };
    }
  }
  if (si?.status === 'requires_action') {
    const next = si.next_action || {};
    const micro = next.type === 'verify_with_microdeposits' ? next.verify_with_microdeposits || {} : null;
    return {
      ...base, state: 'requires_action',
      microdepositType: micro ? (micro.microdeposit_type === 'descriptor_code' ? 'descriptor_code' : 'amounts') : null,
      microdepositArrivalAt: micro ? secIso(micro.arrival_date) : null,
    };
  }
  if (si?.status === 'processing') return { ...base, state: 'confirming' };
  // requires_payment_method or canceled: Stripe dropped the bank (a check that
  // failed, ran out of tries or expired, or a refusal).
  const err = si?.last_setup_error || null;
  const reason = /microdeposit/i.test(String(err?.code || '')) ? 'verification_failed'
    : (classifyTopupRefusal({ code: err?.code, message: err?.message }) || 'refused');
  return { ...base, state: 'needs_owner', reason, lastError: err?.message || null };
}

/**
 * Read-only: a SetupIntent Stripe already has for this bank that lets top-ups
 * pull from it (attach_to_self, inbound): the newest one whose mandate is
 * active, else one still being checked. { state: 'none' } when there is none;
 * 'unchecked' when a mandate could not be read (not known; never "none").
 */
export async function discoverTopupFundingSource(stripe, { bankAccountId, nowMs = Date.now() } = {}) {
  if (!bankAccountId) return { state: 'none', reason: null, bankAccountId: null };
  const page = await stripe.setupIntents.list({ payment_method: bankAccountId, attach_to_self: true, limit: 10 });
  const ours = (page?.data || []).filter(si => si?.attach_to_self && (si.flow_directions || []).includes('inbound'));
  for (const si of ours) {
    if (si.status !== 'succeeded' || !si.mandate) continue;
    const found = await sourceFromSetupIntent(stripe, si, { nowMs });
    if (found.state === 'active') return { ...found, bankAccountId, activatedAt: secIso(si.created) || found.activatedAt };
    if (found.state === 'confirming' || found.state === 'unchecked') return { ...found, bankAccountId };
  }
  const waiting = ours.find(si => ['requires_action', 'processing'].includes(si.status));
  if (waiting) return { ...(await sourceFromSetupIntent(stripe, waiting, { nowMs })), bankAccountId };
  return { state: 'none', reason: null, bankAccountId };
}

// ── The table ───────────────────────────────────────────────────────────────

function sourceFromRow(row) {
  return {
    state: FUNDING_SOURCE_STATUSES.includes(row.status) ? row.status : 'needs_owner',
    reason: row.reason || null,
    paymentMethodId: row.payment_method_id || null,
    bankAccountId: row.bank_account_id || null,
    setupIntentId: row.setup_intent_id || null,
    mandateId: row.mandate_id || null,
    mandateStatus: row.mandate_status || null,
    microdepositType: row.microdeposit_type || null,
    microdepositArrivalAt: row.microdeposit_arrival_at || null,
    activatedAt: row.activated_at || null,
    attempt: Number(row.attempt) || 0,
    setBy: row.set_by || null,
    // Stripe's own words for a refused OK: server-side only; the owner reads
    // the part ownerSafeStripeText keeps.
    lastError: row.last_error || null,
  };
}

function rowFromSource(source) {
  return {
    status: source.state,
    reason: source.state === 'needs_owner' ? (FUNDING_SOURCE_REASONS.includes(source.reason) ? source.reason : 'refused') : null,
    payment_method_id: source.paymentMethodId || null,
    bank_account_id: source.bankAccountId || null,
    setup_intent_id: source.setupIntentId || null,
    mandate_id: source.mandateId || null,
    mandate_status: source.mandateStatus || null,
    microdeposit_type: source.state === 'requires_action' ? source.microdepositType || null : null,
    microdeposit_arrival_at: source.state === 'requires_action' ? source.microdepositArrivalAt || null : null,
    activated_at: source.state === 'active' ? source.activatedAt || null : null,
  };
}

/**
 * Write the platform's row (one per currency): update, else insert. Never
 * throws. { ok, missing } — missing: migration 146 is not applied.
 */
async function saveSourceRow(sb, patch, { nowMs }) {
  try {
    const row = { ...patch, updated_at: isoAt(nowMs) };
    const { data, error } = await sb.from('platform_topup_funding_source').update(row).eq('currency', 'usd').select('currency');
    if (error) return { ok: false, missing: isSchemaMissingError(error), error: error.message || String(error) };
    if (data?.length) return { ok: true, missing: false };
    const { error: insErr } = await sb.from('platform_topup_funding_source').insert({ currency: 'usd', ...row, created_at: isoAt(nowMs) });
    if (insErr && isUniqueViolation(insErr)) {
      const again = await sb.from('platform_topup_funding_source').update(row).eq('currency', 'usd');
      return { ok: !again.error, missing: false, error: again.error?.message || null };
    }
    if (insErr) return { ok: false, missing: isSchemaMissingError(insErr), error: insErr.message || String(insErr) };
    return { ok: true, missing: false };
  } catch (err) {
    return { ok: false, missing: false, error: err?.message || String(err) };
  }
}

/**
 * A top-up Stripe refused with this PaymentMethod, for a reason only the
 * owner can fix, after it was allowed: the bank is not usable again until the
 * owner allows it again. Reads the funding rows (the key names the
 * PaymentMethod each was sent with). Throws when unreadable.
 */
async function bankRefusalSince(sb, source) {
  if (!source?.paymentMethodId) return null;
  let q = sb.from('easer_pay_funding')
    .select('id, booking_id, seq, status, idempotency_key, failure_code, failure_message, resolved_at, updated_at, created_at')
    .eq('status', 'refused');
  if (source.activatedAt) q = q.gte('resolved_at', source.activatedAt);
  const { data, error } = await q.order('resolved_at', { ascending: false }).limit(50);
  if (error) throw Object.assign(new Error(error.message || 'funding rows unreadable'), { cause: error });
  for (const r of data || []) {
    if (topupKeyPaymentMethod(r.idempotency_key) !== source.paymentMethodId) continue;
    const at = Date.parse(r.resolved_at || r.updated_at || r.created_at || '');
    if (source.activatedAt && !(at > Date.parse(source.activatedAt))) continue;
    const reason = classifyTopupRefusal({ code: r.failure_code, message: r.failure_message });
    if (isBankPullReason(reason)) return { reason, at: Number.isFinite(at) ? isoAt(at) : null };
  }
  return null;
}

const UNCHECKED = (error, extra = {}) => ({ ok: false, state: 'unchecked', reason: null, paymentMethodId: null, error, ...extra });

/**
 * The platform's top-up payment method, as far as it can be established now.
 * Read once per run (the planner, the sync, an owner screen). Never throws.
 * Returns { ok, state, reason, paymentMethodId, bankAccountId, setupIntentId,
 * mandateId, mandateStatus, microdepositType, microdepositArrivalAt,
 * activatedAt, attempt, needsMigration, from, error }. state:
 *   active           top-ups may name paymentMethodId;
 *   none             the owner has never allowed bank pulls;
 *   needs_owner      Stripe refused (reason), or a top-up with this
 *                    PaymentMethod was refused for a reason only the owner fixes;
 *   requires_action  Stripe sent micro-deposits (microdepositType);
 *   confirming       Stripe is still confirming (it said so in this read);
 *   unchecked        the table or Stripe could not be read: whether Stripe
 *                    may pull is not known (unanswered: Stripe gave no
 *                    answer). Never reported as none or confirming.
 * sync: a stored requires_action or confirming state is read again from
 * Stripe (read-only) and the row updated; a stored confirming state Stripe
 * cannot be asked about is unchecked. Before migration 146 the source is
 * read from Stripe each time (needsMigration). Nothing here creates anything
 * in Stripe. lastError: Stripe's own words for a refused OK (server-side).
 */
export async function readTopupFundingSource(sb, stripe, { now, sync = true } = {}) {
  const nowMs = toMs(now);
  let row = null;
  let needsMigration = false;
  try {
    const { data, error } = await sb.from('platform_topup_funding_source').select(TOPUP_FUNDING_SOURCE_SELECT).eq('currency', 'usd').maybeSingle();
    if (error) {
      if (!isSchemaMissingError(error)) return UNCHECKED(error.message || String(error));
      needsMigration = true;
    } else row = data || null;
  } catch (err) {
    return UNCHECKED(err?.message || String(err));
  }

  let source;
  if (row) {
    source = { ...sourceFromRow(row), from: 'table' };
    if (sync && ['requires_action', 'confirming'].includes(source.state) && source.setupIntentId && stripe) {
      let fresh = null;
      let syncError = null;
      let unanswered = false;
      try {
        const si = await stripe.setupIntents.retrieve(source.setupIntentId);
        fresh = await sourceFromSetupIntent(stripe, si, { nowMs });
        if (fresh.state === 'unchecked') { syncError = fresh.error; unanswered = Boolean(fresh.unanswered); fresh = null; }
      } catch (err) {
        syncError = err?.message || String(err);
        unanswered = !definitiveRefusal(err);
      }
      if (fresh) {
        const next = { ...source, ...fresh, bankAccountId: source.bankAccountId, attempt: source.attempt };
        if (next.state !== source.state || next.microdepositType !== source.microdepositType) {
          await saveSourceRow(sb, { ...rowFromSource(next), last_error: fresh.lastError ? String(fresh.lastError).slice(0, 500) : null }, { nowMs });
        }
        source = next;
      } else if (source.state === 'confirming') {
        // Whether Stripe is done is exactly what could not be read: not known.
        return UNCHECKED(syncError, { needsMigration, unanswered });
      } else {
        // Small deposits sent: the owner's step stands (Stripe checks the
        // deposits when they are typed), and nothing new is said.
        source = { ...source, syncError };
      }
    }
  } else {
    // Never allowed through this table (or the table is missing): Stripe's
    // own SetupIntents for the bank say whether bank pulls were allowed.
    if (!stripe) return UNCHECKED('No Stripe client', { needsMigration });
    try {
      const bank = await findPlatformBank(stripe);
      // A read that failed is not "no bank": whether bank pulls were allowed
      // is not known, and nothing says the owner has to press anything.
      if (!bank.bankAccountId && bank.unreadable) return UNCHECKED(bank.error, { needsMigration, unanswered: bank.unanswered });
      const found = await discoverTopupFundingSource(stripe, { bankAccountId: bank.bankAccountId, nowMs });
      if (found.state === 'unchecked') return UNCHECKED(found.error, { needsMigration, unanswered: Boolean(found.unanswered) });
      source = { ...found, attempt: 0, from: 'stripe' };
      if (!needsMigration && ['active', 'requires_action', 'confirming'].includes(found.state)) {
        await saveSourceRow(sb, { ...rowFromSource(source), set_by: 'stripe' }, { nowMs });
      }
    } catch (err) {
      return UNCHECKED(err?.message || String(err), { needsMigration, unanswered: !definitiveRefusal(err) });
    }
  }

  if (source.state === 'active') {
    try {
      const refused = await bankRefusalSince(sb, source);
      if (refused) source = { ...source, state: 'needs_owner', reason: refused.reason, refusedAt: refused.at };
    } catch (err) {
      return UNCHECKED(err?.message || String(err), { needsMigration });
    }
  }
  return {
    ok: true,
    state: source.state,
    reason: source.reason || null,
    paymentMethodId: source.state === 'active' ? source.paymentMethodId || null : null,
    bankAccountId: source.bankAccountId || null,
    setupIntentId: source.setupIntentId || null,
    mandateId: source.mandateId || null,
    mandateStatus: source.mandateStatus || null,
    microdepositType: source.microdepositType || null,
    microdepositArrivalAt: source.microdepositArrivalAt || null,
    activatedAt: source.activatedAt || null,
    attempt: Number(source.attempt) || 0,
    lastError: source.state === 'needs_owner' ? source.lastError || null : null,
    needsMigration,
    from: source.from,
    error: null,
  };
}

/** Whether top-ups may name this source's PaymentMethod now. */
export function sourceUsable(source) {
  return Boolean(source?.ok !== false && source?.state === 'active' && source.paymentMethodId);
}

/**
 * A top-up refused with the stored PaymentMethod for a reason only the owner
 * can fix: the source needs the owner again. Conditional on the stored
 * PaymentMethod, so a refusal of an older one never undoes a newer OK.
 * Without migration 146 this records nothing; readTopupFundingSource reaches
 * the same answer from the refused row itself.
 */
export async function recordTopupSourceRefusal(sb, { reason, paymentMethodId, stripeMessage = null, now } = {}) {
  if (!isBankPullReason(reason) || !paymentMethodId) return { ok: false, recorded: false };
  const nowMs = toMs(now);
  try {
    const { data, error } = await sb.from('platform_topup_funding_source')
      .update({ status: 'needs_owner', reason, last_error: stripeMessage ? String(stripeMessage).slice(0, 500) : null, updated_at: isoAt(nowMs) })
      .eq('currency', 'usd')
      .eq('payment_method_id', paymentMethodId)
      .eq('status', 'active')
      .select('currency');
    if (error) return { ok: false, recorded: false, missing: isSchemaMissingError(error) };
    return { ok: true, recorded: Boolean(data?.length) };
  } catch {
    return { ok: false, recorded: false };
  }
}

// ── The owner's press ───────────────────────────────────────────────────────

/**
 * The address in the consent record, as an HMAC keyed with the server's
 * consent secret (api/_legal-consent.js consentHashSecret, the one key every
 * consent record uses). Without the key an IPv4 address cannot be recovered
 * by hashing all 2^32 of them. No secret set: nothing is stored (never an
 * unkeyed hash, which could be reversed).
 */
function consentHash(value) {
  const secret = consentHashSecret();
  if (!value || !secret) return null;
  return createHmac('sha256', String(secret)).update(`topup-mandate:${value}`).digest('hex').slice(0, 32);
}

function minuteKey(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 16).replace(/[-T:]/g, '');
}

/**
 * The SetupIntent Stripe's top-up guide describes, for the default bank.
 * literal: the guide's own form (automatic payment methods and a return URL),
 * tried only when Stripe refuses the explicit us_bank_account form for a
 * reason that is not the owner's to fix.
 */
function mandateParams(bankAccountId, { literal = false } = {}) {
  const params = {
    attach_to_self: true,
    flow_directions: ['inbound'],
    payment_method: bankAccountId,
    mandate_data: { customer_acceptance: { type: 'offline' } },
    confirm: true,
    description: 'Easer pay top-ups',
    metadata: { source: 'topup_mandate' },
  };
  if (literal) {
    params.automatic_payment_methods = { enabled: true };
    params.return_url = 'https://www.assembleatease.com/owner/';
  } else {
    params.payment_method_types = ['us_bank_account'];
  }
  return params;
}

/**
 * Allow bank pulls: the owner's OK for Stripe to pull money from the
 * platform's own bank into its balance for top-ups (Stripe's mandate). Runs
 * only on the owner's press. Reuses a source that is already usable, or a
 * check Stripe is still running, and otherwise creates the SetupIntent and
 * records what Stripe said. consent: { actor, pressedAt, ip, userAgent, terms }
 * is kept in the financial audit as the record of the owner's OK.
 * Returns { ok, outcome, source, reason, stripeMessage, created }. outcome:
 *   active | requires_action | confirming   (the source, as Stripe left it)
 *   accepted_unread                         (Stripe accepted the OK; its mandate
 *                                            could not be read: stored as
 *                                            confirming, read again next time)
 *   needs_owner                             (Stripe refused; reason)
 *   unanswered                              (Stripe did not answer; nothing created)
 *   no_bank                                 (Stripe answered: no bank to pull from)
 *   unchecked                               (the current state or the bank could
 *                                            not be read; nothing created)
 */
export async function requestTopupMandate(sb, stripe, { now, consent = {} } = {}) {
  const nowMs = toMs(now);
  const actor = String(consent.actor || 'owner').slice(0, 200);
  const current = await readTopupFundingSource(sb, stripe, { now: nowMs });
  let bankAccountId = null;
  const audit = async (status, metadata, error = null) => writeFinancialAudit(sb, {
    eventType: 'easer_pay_topup_mandate_requested', eventSource: 'owner_dashboard',
    idempotencyKey: `topup-mandate-press-${nowMs}`,
    status,
    metadata: {
      actor, pressedAt: isoAt(nowMs), ipHash: consentHash(consent.ip), userAgent: consent.userAgent ? String(consent.userAgent).slice(0, 200) : null,
      terms: consent.terms || null, bankAccountId, ...metadata,
    },
    error,
  });
  // Not known whether an OK already exists: none is created (a second one
  // would be a second mandate for the same bank). The press is still recorded.
  if (current.state === 'unchecked') {
    const outcome = current.unanswered ? 'unanswered' : 'unchecked';
    await audit('failed', { outcome, stripeMessage: current.error || null },
      current.unanswered ? 'Stripe did not answer when bank pulls were checked.' : 'Whether bank pulls are allowed could not be checked.');
    return { ok: false, outcome, source: current, error: current.error };
  }
  if (current.state === 'active') return { ok: true, outcome: 'active', source: current, created: false };
  // A check Stripe is still running is finished, not started again.
  if (['requires_action', 'confirming'].includes(current.state)) return { ok: true, outcome: current.state, source: current, created: false };

  // The bank: Stripe's newest USD payout first, else the one stored, else the
  // one Stripe named in a refused top-up.
  const hint = current.bankAccountId || await bankNamedInRefusals(sb);
  const bank = await findPlatformBank(stripe, { hint });
  bankAccountId = bank.bankAccountId || null;
  if (!bankAccountId && bank.unreadable) {
    // A read that failed: the bank is not known, never "not found".
    const outcome = bank.unanswered ? 'unanswered' : 'unchecked';
    await audit('failed', { outcome, stripeMessage: bank.error },
      bank.unanswered ? 'Stripe did not answer when the bank was looked up.' : 'The bank could not be looked up in Stripe.');
    return { ok: false, outcome, source: current, stripeMessage: bank.error };
  }
  if (!bankAccountId) {
    await audit('failed', { outcome: 'no_bank', stripeMessage: bank.error }, 'No bank account to pull from was found in Stripe.');
    return { ok: false, outcome: 'no_bank', source: current, stripeMessage: bank.error };
  }

  // The key for this press: the next attempt in the table, counted only once
  // Stripe answers, so a press Stripe never answered is sent again under the
  // same key (Stripe makes it once) and a press after an answer is a new
  // request. Without migration 146, the minute of the press.
  const attempt = (Number(current.attempt) || 0) + 1;
  const keyBase = `aae-topup-mandate-${bankAccountId}-${current.needsMigration ? `m${minuteKey(nowMs)}` : attempt}`;

  let si = null;
  let refusal = null;
  for (const literal of [false, true]) {
    try {
      si = await stripe.setupIntents.create(mandateParams(bankAccountId, { literal }), { idempotencyKey: literal ? `${keyBase}-apm` : keyBase });
      refusal = null;
      break;
    } catch (err) {
      if (!definitiveRefusal(err)) {
        await audit('failed', { outcome: 'unanswered', key: keyBase, stripeMessage: err?.message || String(err) }, 'Stripe did not answer the request to allow bank pulls.');
        return { ok: false, outcome: 'unanswered', source: current, stripeMessage: err?.message || String(err) };
      }
      refusal = { reason: classifyTopupRefusal({ code: stripeCode(err), message: err?.message }), message: err?.message || String(err), code: stripeCode(err) };
      // A reason the owner fixes is the answer; anything else, the guide's own form once.
      if (refusal.reason) break;
    }
  }

  let next;
  let unread = false;
  if (refusal) {
    next = { state: 'needs_owner', reason: refusal.reason || 'refused', paymentMethodId: null, setupIntentId: null, mandateId: null, lastError: refusal.message };
  } else {
    next = await sourceFromSetupIntent(stripe, si, { nowMs });
    // Stripe accepted it, and its mandate could not be read: stored as
    // confirming, so the next read asks Stripe again (and says unchecked
    // if it still cannot).
    if (next.state === 'unchecked') { unread = true; next = { ...next, state: 'confirming', error: undefined, unanswered: undefined }; }
  }
  const source = { ...current, ...next, bankAccountId, attempt: current.needsMigration ? current.attempt : attempt, needsMigration: current.needsMigration };
  if (source.state === 'active' && !source.activatedAt) source.activatedAt = isoAt(nowMs);
  const saved = current.needsMigration ? { ok: false, missing: true } : await saveSourceRow(sb, {
    ...rowFromSource(source),
    attempt: source.attempt,
    set_by: actor,
    consented_at: isoAt(nowMs),
    last_error: next.lastError ? String(next.lastError).slice(0, 500) : null,
  }, { nowMs });
  await audit(source.state === 'needs_owner' ? 'failed' : 'processed', {
    outcome: unread ? 'accepted_unread' : source.state, reason: source.reason || null, setupIntentId: source.setupIntentId, mandateId: source.mandateId,
    mandateStatus: source.mandateStatus, paymentMethodId: source.paymentMethodId, key: keyBase,
    recorded: saved.ok, needsMigration: Boolean(saved.missing || current.needsMigration),
    ...(refusal ? { stripeMessage: refusal.message, stripeCode: refusal.code } : {}),
  }, source.state === 'needs_owner' ? `Stripe did not allow bank pulls (${source.reason}).` : null);
  return {
    ok: source.state !== 'needs_owner',
    outcome: unread ? 'accepted_unread' : source.state,
    reason: source.reason || null,
    source: { ...source, ok: true, needsMigration: Boolean(saved.missing || current.needsMigration), paymentMethodId: source.state === 'active' ? source.paymentMethodId : null },
    stripeMessage: refusal?.message || null,
    created: Boolean(si),
  };
}

/**
 * Pure: the owner's typed deposits, as Stripe's verify call takes them.
 * amounts: "0.32, 0.45" or "32 45" (cents when there is no decimal point);
 * each is 1 to 99 cents. code: six characters starting SM. Returns
 * { ok, params } or { ok: false, error } in the owner's words.
 */
export function parseMicrodeposits({ microdepositType, amounts, code } = {}) {
  if (microdepositType === 'descriptor_code') {
    const c = String(code || '').trim().toUpperCase();
    if (!/^SM[A-Z0-9]{4}$/.test(c)) return { ok: false, error: 'Type the 6-character code from the deposit. It starts with SM.' };
    return { ok: true, params: { descriptor_code: c } };
  }
  const parts = String(amounts || '').split(/[\s,;/]+/).map(s => s.replace(/^\$/, '')).filter(Boolean);
  if (parts.length !== 2) return { ok: false, error: 'Type both deposit amounts, for example 0.32 and 0.45.' };
  const cents = parts.map(p => (p.includes('.') ? Math.round(Number(p) * 100) : Number(p)));
  if (!cents.every(n => Number.isInteger(n) && n >= 1 && n <= 99)) return { ok: false, error: 'Each deposit is under $1.00. Type them as they show on your bank statement, for example 0.32 and 0.45.' };
  return { ok: true, params: { amounts: cents } };
}

/**
 * The owner typed the micro-deposits Stripe sent: Stripe checks them. Runs
 * only on the owner's press. Returns { ok, outcome, source, error? }. outcome:
 *   active | requires_action | confirming | needs_owner (Stripe's answer)
 *   accepted_unread  Stripe accepted the deposits; its mandate could not be
 *                    read (stored as confirming, read again next time)
 *   mismatch      the values did not match (try again)
 *   invalid       the typed values are not deposits
 *   not_waiting   no check is waiting for deposits
 *   unanswered    Stripe did not answer
 *   unchecked     the current state could not be read
 */
export async function verifyTopupMandateDeposits(sb, stripe, { now, actor = 'owner', amounts, code } = {}) {
  const nowMs = toMs(now);
  const current = await readTopupFundingSource(sb, stripe, { now: nowMs });
  if (current.state === 'unchecked') return { ok: false, outcome: 'unchecked', source: current };
  if (current.state !== 'requires_action' || !current.setupIntentId) return { ok: false, outcome: current.state === 'active' ? 'active' : 'not_waiting', source: current };
  const parsed = parseMicrodeposits({ microdepositType: current.microdepositType, amounts, code });
  if (!parsed.ok) return { ok: false, outcome: 'invalid', source: current, error: parsed.error };
  const digest = createHash('sha256').update(JSON.stringify(parsed.params)).digest('hex').slice(0, 12);
  let si;
  try {
    si = await stripe.setupIntents.verifyMicrodeposits(current.setupIntentId, parsed.params, {
      idempotencyKey: `aae-topup-mandate-verify-${current.setupIntentId}-${digest}`,
    });
  } catch (err) {
    const codeOf = String(stripeCode(err) || '');
    const meta = { actor, setupIntentId: current.setupIntentId, stripeCode: codeOf || null, stripeMessage: err?.message || String(err) };
    if (!definitiveRefusal(err)) {
      await writeFinancialAudit(sb, { eventType: 'easer_pay_topup_mandate_verified', eventSource: 'owner_dashboard', idempotencyKey: `topup-mandate-verify-${nowMs}`, status: 'failed', metadata: { ...meta, outcome: 'unanswered' }, error: 'Stripe did not answer the deposit check.' });
      return { ok: false, outcome: 'unanswered', source: current };
    }
    if (/mismatch/.test(codeOf) || /do(?:es)? not match|incorrect/i.test(String(err?.message || ''))) {
      await writeFinancialAudit(sb, { eventType: 'easer_pay_topup_mandate_verified', eventSource: 'owner_dashboard', idempotencyKey: `topup-mandate-verify-${nowMs}`, status: 'failed', metadata: { ...meta, outcome: 'mismatch' }, error: 'The deposits typed did not match.' });
      return { ok: false, outcome: 'mismatch', source: current };
    }
    // Out of tries, expired, or refused otherwise: a new check is needed.
    const reason = /attempts_exceeded|timeout/.test(codeOf) ? 'verification_failed' : (classifyTopupRefusal({ code: codeOf, message: err?.message }) || 'verification_failed');
    const source = { ...current, state: 'needs_owner', reason };
    await saveSourceRow(sb, { ...rowFromSource(source), last_error: String(err?.message || err).slice(0, 500) }, { nowMs });
    await writeFinancialAudit(sb, { eventType: 'easer_pay_topup_mandate_verified', eventSource: 'owner_dashboard', idempotencyKey: `topup-mandate-verify-${nowMs}`, status: 'failed', metadata: { ...meta, outcome: 'needs_owner', reason }, error: `Stripe stopped the bank check (${reason}).` });
    return { ok: false, outcome: 'needs_owner', reason, source: { ...source, ok: true, paymentMethodId: null } };
  }
  let next = await sourceFromSetupIntent(stripe, si, { nowMs });
  // Stripe accepted the deposits and its mandate could not be read: stored as
  // confirming, read again next time.
  const unread = next.state === 'unchecked';
  if (unread) next = { ...next, state: 'confirming', error: undefined, unanswered: undefined };
  const source = { ...current, ...next, bankAccountId: current.bankAccountId, attempt: current.attempt };
  if (source.state === 'active' && !source.activatedAt) source.activatedAt = isoAt(nowMs);
  const saved = await saveSourceRow(sb, { ...rowFromSource(source), last_error: next.lastError ? String(next.lastError).slice(0, 500) : null }, { nowMs });
  await writeFinancialAudit(sb, {
    eventType: 'easer_pay_topup_mandate_verified', eventSource: 'owner_dashboard',
    idempotencyKey: `topup-mandate-verify-${nowMs}`,
    status: source.state === 'needs_owner' ? 'failed' : 'processed',
    metadata: { actor, setupIntentId: current.setupIntentId, outcome: unread ? 'accepted_unread' : source.state, mandateId: source.mandateId, recorded: saved.ok },
    error: source.state === 'needs_owner' ? `Stripe stopped the bank check (${source.reason}).` : null,
  });
  return {
    ok: source.state !== 'needs_owner',
    outcome: unread ? 'accepted_unread' : source.state,
    reason: source.reason || null,
    source: { ...source, ok: true, paymentMethodId: source.state === 'active' ? source.paymentMethodId : null },
  };
}

/** How long Stripe keeps a micro-deposit check open (its docs: 10 days). */
export const MICRODEPOSIT_WINDOW_MS = 10 * DAY_MS;
