import { getSupabase } from '../_supabase.js';
import { verifyOwner, sendEmail, ownerEmail, esc } from '../_email.js';
import { logActivity } from '../booking/_activity.js';
import { writeFinancialAudit } from '../_financial-audit.js';
import { sendPushToUser } from '../_push.js';
import { EASER_BONUS_POLICY, EASER_BONUS_REASON_KINDS, DISPATCH_OFFER_STATUS, computeBookingSplitFromSnapshot, maxEaserBonusCents } from '../_source-of-truth.js';
import { loadCrew, splitBoostByShares, CREW_ROLE } from '../booking/_crew.js';
import { crewPayable } from '../booking/_completion-split.js';
import { crewPayoutRouteReady } from '../booking/_crew-payout-route.js';

/**
 * POST /api/owner/easer-bonus — the owner pays an Easer more than the split.
 *
 * Body: { bookingId, amountCents, reason, reasonKind }
 *   amountCents 0 clears a bonus that has not been paid out yet.
 *   reasonKind is required with a bonus: one code from EASER_BONUS_REASON_KINDS
 *   (timing or price). It is recorded in the financial audit and the activity
 *   log, so "how often does a job pay too little" can be counted later.
 *
 * GET /api/owner/easer-bonus?bookingId= — read-only: the Easer's pay now, the
 * most the job can carry, and whether a bonus can be set (with the reason when
 * not), so the dashboard shows the result before the owner saves anything.
 *
 * Raising the bonus on a job nobody has taken also tells every Easer holding an
 * open offer on it the new pay (push and email). The offer they were sent named
 * the old figure; a raise they never hear about does not fill the job.
 *
 * JOB BOOST (owner, 2026-11-21). Allowed on any confirmed, active or completed
 * job (EASER_BONUS_POLICY.statuses), with or without an Easer, so it can be set
 * BEFORE anyone accepts and is shown on the offer. It belongs to the job, not to
 * one Easer, and it is capped at maxEaserBonusCents so the job never loses money.
 *
 * WHERE THE MONEY COMES FROM
 * The platform. The customer has already paid by the time a bonus is decided,
 * so it can only come out of margin — nobody gets re-charged for a decision the
 * owner made afterwards. Customer-funded scope growth is the change-order path
 * and requires the customer to authorise it; this is not that.
 *
 * WHAT IT DOES NOT TOUCH
 * computeBookingSplit. That function is the canonical answer to how a job's
 * money divides and must stay a pure function of what the customer paid. The
 * bonus is an additive layer applied at payout, exactly like the same-day rush
 * bonus. Platform gross needs no adjustment: it is derived as
 * revenue - tax - processing - easerCost, so the margin absorbs the bonus on
 * its own.
 *
 * ONCE PAID, IT IS FIXED. A bonus can be changed or removed only while the
 * payout is still pending — after money has moved, editing the figure would
 * make the books disagree with the bank.
 */

const MAX_BONUS_CENTS = EASER_BONUS_POLICY.maxCents;
const SITE = 'https://www.assembleatease.com';
const BOOKING_COLUMNS = 'id, ref, service, date, time, service_city, status, assembler_id, assembler_name, assembler_accepted_at, assembler_due, payout_status, payout_amount, easer_bonus_cents, easer_bonus_reason, total_price, amount_charged, tax_amount, refund_amount, stripe_fee, easer_fee_pct_snapshot, assemblecash_redeemed_cents, review_reward_discount_cents, gift_card_applied_cents, easer_reimbursement_cents';
const money = c => `$${(c / 100).toFixed(2)}`;

/** Why this job cannot take a bonus right now, or null when it can. */
function bonusBlock(booking) {
  if (!EASER_BONUS_POLICY.statuses.includes(booking.status)) {
    return {
      error: 'A bonus can be set on a confirmed, active or completed job, not on one that is ' + (booking.status || 'unknown') + '.',
      code: 'NOT_ELIGIBLE',
    };
  }
  // A finished job pays someone; before then the bonus waits on the job for
  // whoever takes it.
  if (booking.status === 'completed' && !booking.assembler_id) {
    return { error: 'This job has no Easer to pay a bonus to.', code: 'NO_EASER' };
  }
  // After the money has moved, changing the figure would make the books
  // disagree with the bank. Pay a second bonus on a future job instead.
  // 'partial': a crew job where some pros are already paid. Their part of
  // the boost has gone out, so the boost is fixed too.
  if (['paid', 'transferred', 'partial'].includes(String(booking.payout_status || '').toLowerCase())) {
    return { error: 'This payout has already gone out, so its bonus can no longer be changed.', code: 'PAYOUT_ALREADY_SENT' };
  }
  return null;
}

/**
 * On a job with a helper, the boost is split between the pros in the same
 * proportions as their pay (api/booking/_crew.js splitBoostByShares), and each
 * pro is paid their part on their own (migration 151). Before 151 the payout
 * could only reach the lead, so a boost on a crew job is refused, as PR-0a
 * left it; also when 151 cannot be confirmed. Removing an existing boost stays
 * allowed. A failed crew read refuses rather than guesses.
 * Returns null (allowed), or { error, code, status, requires? }. Allowed on a
 * crew job, it also returns nothing but sets booking._crewForBoost.
 */
async function crewBoostBlock(sb, booking) {
  try {
    const crew = (await loadCrew([booking.id], { sb, strict: true })).get(booking.id) || [];
    const helpers = crew.filter(r => r.role === CREW_ROLE.HELPER && r.payout_status !== 'void');
    if (!helpers.length) return null;
    if ((await crewPayoutRouteReady(sb)) === true) {
      booking._crewForBoost = crew;
      return null;
    }
    return { error: 'This job has a helper on it, so a boost cannot be set.', code: 'CREW_BOOST_NOT_AVAILABLE', status: 409, requires: 'MIGRATION_151_REQUIRED' };
  } catch (crewError) {
    console.error('[easer-bonus] crew read failed:', crewError?.message || crewError);
    return { error: 'The crew on this job could not be read, so the boost was not changed. Try again in a minute.', code: 'CREW_UNAVAILABLE', status: 503 };
  }
}

/**
 * Each pro's part of a boost on a crew job, in the proportions their pay is
 * divided. A completed job reads the split it is paid by (crewPayable); before
 * completion the crew rows' current shares are the estimate. A helper who
 * joins after the boost is set does not share it (boostShareEligible), so the
 * part each pro is told here is the part they are paid.
 * @returns Array<{ easerId, role, baseDueCents, bonusCents }>
 */
function crewBoostParts(booking, crew, amountCents) {
  if (booking.status === 'completed') {
    // The boost being set now: every pro on the job now shares it.
    const payable = crewPayable({ ...booking, easer_bonus_cents: amountCents, easer_bonus_added_at: new Date().toISOString() }, crew, { splitBoost: true });
    return [payable.lead, ...payable.helpers].filter(Boolean)
      .map(p => ({ easerId: p.easerId, role: p.role, baseDueCents: p.shareCents, bonusCents: p.bonusCents }));
  }
  const rows = (crew || []).filter(r => !r.removed_at && r.payout_status !== 'void');
  if (booking.assembler_id && !rows.some(r => r.role === CREW_ROLE.LEAD)) {
    rows.unshift({ easer_id: booking.assembler_id, role: CREW_ROLE.LEAD, due_cents: baseDueCents(booking) });
  }
  const shares = rows.map(r => ({ easerId: r.easer_id, role: r.role, shareCents: Math.max(0, Number(r.due_cents) || 0) }));
  const parts = splitBoostByShares(amountCents, shares);
  return shares.map(s => ({ easerId: s.easerId, role: s.role, baseDueCents: s.shareCents, bonusCents: parts.get(s.easerId) || 0 }));
}

/** The Easer's pay before any bonus. Before assignment the job has no recorded split yet; this is the one it pays. */
function baseDueCents(booking) {
  return Number(booking.assembler_due || 0) > 0
    ? Number(booking.assembler_due)
    : computeBookingSplitFromSnapshot({
      amountChargedCents: booking.amount_charged ?? null,
      totalPriceCents: booking.total_price ?? null,
      taxCents: booking.tax_amount || 0,
      feePct: booking.easer_fee_pct_snapshot ?? null,
      assemblecashRedeemedCents: booking.assemblecash_redeemed_cents || 0,
      reviewRewardDiscountCents: booking.review_reward_discount_cents || 0,
      giftCardAppliedCents: booking.gift_card_applied_cents || 0,
    }).assemblerDueCents;
}

/**
 * The kind recorded with the bonus on this job now (timing or price), read
 * from its latest easer_bonus_set timeline event. null when there is no bonus,
 * nothing was recorded, or the read failed: the editor then asks again.
 */
async function lastBoostKind(sb, bookingId) {
  try {
    const { data, error } = await sb.from('activity_logs')
      .select('metadata, created_at')
      .eq('booking_id', bookingId)
      .eq('event_type', 'easer_bonus_set')
      .order('created_at', { ascending: false })
      .limit(1);
    if (error) return null;
    const code = data?.[0]?.metadata?.boostKind;
    return EASER_BONUS_REASON_KINDS.some(k => k.code === code) ? code : null;
  } catch (_) {
    return null;
  }
}

async function quote(req, res) {
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });
  const bookingId = String(req.query?.bookingId || '').trim();
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });
  const sb = getSupabase();
  const { data: booking, error } = await sb
    .from('bookings').select(BOOKING_COLUMNS).eq('id', bookingId).maybeSingle();
  if (error || !booking) return res.status(404).json({ error: 'Booking not found' });
  const block = bonusBlock(booking) || await crewBoostBlock(sb, booking);
  const bonus = Number(booking.easer_bonus_cents || 0);
  const base = baseDueCents(booking);
  const maxCents = block ? null : maxEaserBonusCents(booking);
  const boostKind = bonus > 0 ? await lastBoostKind(getSupabase(), booking.id) : null;
  return res.status(200).json({
    ok: true,
    canSet: !block,
    blockedReason: block ? block.error : null,
    baseDueCents: base,
    bonusCents: bonus,
    totalDueCents: base + bonus,
    reason: booking.easer_bonus_reason || null,
    maxBonusCents: maxCents,
    platformNetAfterCents: maxCents == null ? null : Math.max(0, maxCents - bonus) + EASER_BONUS_POLICY.minPlatformNetCents,
    hasEaser: Boolean(booking.assembler_id),
    accepted: Boolean(booking.assembler_accepted_at),
    reasonKinds: EASER_BONUS_REASON_KINDS.map(k => ({ code: k.code, label: k.label })),
    boostKind,
    // A crew job divides the boost in the proportions of the pay.
    crewSplit: booking._crewForBoost && bonus > 0
      ? crewBoostParts(booking, booking._crewForBoost, bonus).map(p => ({ easerId: p.easerId, role: p.role, bonusCents: p.bonusCents }))
      : null,
    splitsAcrossCrew: Boolean(booking._crewForBoost),
  });
}

/** Tell each Easer holding an open offer on this job its new pay. Returns how many were reached. */
async function tellOpenOffers(sb, booking, totalCents) {
  const { data: offers, error } = await sb
    .from('dispatch_offers')
    .select('easer_id, expires_at')
    .eq('booking_id', booking.id)
    .eq('offer_status', DISPATCH_OFFER_STATUS.SENT)
    .gt('expires_at', new Date().toISOString());
  if (error) {
    console.error('[easer-bonus] open offers read failed:', error.message);
    return 0;
  }
  const ids = [...new Set((offers || []).map(o => o.easer_id).filter(Boolean))];
  if (!ids.length) return 0;
  const { data: easers } = await sb.from('profiles').select('id, email, full_name').in('id', ids);
  const url = `${SITE}/assembler/my-assignments?offer=${booking.id}`;
  const service = booking.service || 'Job';
  const when = [booking.date, booking.time].filter(Boolean).join(' at ');
  let told = 0;
  for (const id of ids) {
    const easer = (easers || []).find(e => e.id === id) || {};
    const push = await sendPushToUser(id, {
      title: 'Pay raised on a job offer',
      body: `${service} · now ${money(totalCents)} estimated earnings${when ? ' · ' + when : ''} · Tap to review`,
      url,
      jobId: booking.id,
      urgent: true,
    }, { bookingId: booking.id, notificationType: 'offer_pay_raised', recipientType: 'easer' }).catch(() => ({ ok: false }));
    let mail = { ok: false };
    if (easer.email) {
      const first = esc(String(easer.full_name || 'there').split(' ')[0]);
      mail = await sendEmail({
        to: easer.email,
        subject: `Pay raised to ${money(totalCents)}: ${service} (${booking.ref})`,
        html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;max-width:560px;margin:0 auto;padding:2rem;color:#1a1a1a">
          <h2 style="color:#00BFFF;margin:0 0 10px;font-size:22px">Pay went up on this offer, ${first}.</h2>
          <p style="font-size:15px;color:#52525b;line-height:1.7">${esc(service)}${booking.service_city ? ' in ' + esc(booking.service_city) : ''}${when ? ', ' + esc(when) : ''} (${esc(booking.ref)}) now pays <strong>${esc(money(totalCents))}</strong>.</p>
          <p style="margin:22px 0;text-align:center"><a href="${url}" style="display:inline-block;background:#00BFFF;color:#0b1f33;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:8px">Review the offer</a></p>
        </div>`,
        replyTo: ownerEmail(),
        meta: {
          bookingId: booking.id,
          notificationType: 'offer_pay_raised',
          recipientType: 'easer',
          recipientUserId: id,
          notificationKey: `offer-pay-raised:${booking.id}:${id}:${totalCents}`,
        },
      }).catch(() => ({ ok: false }));
    }
    if (push?.ok || mail?.ok) told += 1;
  }
  return told;
}

export default async function handler(req, res) {
  if (req.method === 'GET') return quote(req, res);
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!verifyOwner(req)) return res.status(401).json({ error: 'Unauthorized' });

  const { bookingId, amountCents, reason, reasonKind } = req.body || {};
  if (!bookingId) return res.status(400).json({ error: 'bookingId is required' });

  const amount = Math.round(Number(amountCents));
  if (!Number.isFinite(amount) || amount < 0 || amount > MAX_BONUS_CENTS) {
    return res.status(400).json({
      error: `A bonus must be between $0.00 and $${(MAX_BONUS_CENTS / 100).toFixed(0)}.`,
      code: 'BONUS_OUT_OF_RANGE',
    });
  }
  const bonusReason = String(reason || '').trim().slice(0, 500);
  // Money given without a stated reason is unauditable six months later, when
  // the only question that matters is "why did we pay this?".
  if (amount > 0 && bonusReason.length < 3) {
    return res.status(400).json({ error: 'Say why this bonus is being paid.', code: 'BONUS_REASON_REQUIRED' });
  }
  const boostKind = amount > 0
    ? (EASER_BONUS_REASON_KINDS.find(k => k.code === String(reasonKind || '').trim()) || null)
    : null;
  if (amount > 0 && !boostKind) {
    return res.status(400).json({ error: 'Choose whether this bonus is for timing or for price.', code: 'BONUS_KIND_REQUIRED' });
  }

  const sb = getSupabase();
  const { data: booking, error: bookingErr } = await sb
    .from('bookings')
    .select(BOOKING_COLUMNS)
    .eq('id', bookingId)
    .maybeSingle();
  if (bookingErr || !booking) return res.status(404).json({ error: 'Booking not found' });

  const block = bonusBlock(booking);
  if (block) return res.status(409).json(block);
  if (amount > 0) {
    const crewBlock = await crewBoostBlock(sb, booking);
    if (crewBlock) return res.status(crewBlock.status).json({ error: crewBlock.error, code: crewBlock.code });
  }
  const maxCents = maxEaserBonusCents(booking);
  if (amount > maxCents) {
    return res.status(409).json({
      error: `The most this job can carry is $${(maxCents / 100).toFixed(2)}. More would lose money on it.`,
      code: 'BONUS_ABOVE_MARGIN',
      maxBonusCents: maxCents,
    });
  }

  const previous = Number(booking.easer_bonus_cents || 0);
  const { error: updateErr } = await sb
    .from('bookings')
    .update({
      easer_bonus_cents: amount,
      easer_bonus_reason: amount > 0 ? bonusReason : null,
      easer_bonus_added_at: amount > 0 ? new Date().toISOString() : null,
    })
    .eq('id', booking.id)
    // Re-checked at write time: a payout that completed between the read above
    // and here must not have a bonus quietly attached to it.
    .not('payout_status', 'in', '("paid","transferred","partial")');
  if (updateErr) {
    console.error('[easer-bonus] update failed:', updateErr.message);
    const columnMissing = /easer_bonus_cents/i.test(String(updateErr.message || ''));
    return res.status(columnMissing ? 503 : 500).json({
      error: columnMissing
        ? 'Bonus pay needs migration 085. Apply it and retry.'
        : 'The bonus could not be saved.',
      code: columnMissing ? 'MIGRATION_085_REQUIRED' : 'BONUS_SAVE_FAILED',
    });
  }

  const baseDue = baseDueCents(booking);
  const stage = booking.status === 'completed' ? 'after_job'
    : booking.assembler_accepted_at ? 'accepted' : 'before_acceptance';
  // Every movement of money leaves a trail, including the ones that are gifts.
  await writeFinancialAudit(sb, {
    eventType: 'easer_bonus_set',
    eventSource: 'owner_dashboard',
    bookingId: booking.id,
    status: 'processed',
    metadata: {
      ref: booking.ref,
      easerId: booking.assembler_id,
      previousBonusCents: previous,
      bonusCents: amount,
      reason: bonusReason || null,
      boostKind: boostKind ? boostKind.code : null,
      fundedBy: 'platform_margin',
      stage,
      maxBonusCents: maxCents,
      platformNetAfterCents: maxCents - amount + EASER_BONUS_POLICY.minPlatformNetCents,
    },
  }).catch(err => console.error('[easer-bonus] audit failed:', err?.message || err));

  await logActivity(sb, {
    bookingId: booking.id,
    eventType: 'easer_bonus_set',
    actorType: 'owner',
    actorName: 'Owner',
    description: amount > 0
      ? `Owner added a ${money(amount)} bonus for ${booking.assembler_name || 'the Easer'} — ${bonusReason}`
      : `Owner removed the bonus for ${booking.assembler_name || 'the Easer'}`,
    metadata: { bonusCents: amount, previousBonusCents: previous, boostKind: boostKind ? boostKind.code : null },
  }).catch(() => {});

  // Rule 10: an Easer must always know what they will be paid. A bonus they
  // only discover in a bank statement is a missed thank-you.
  // On a crew job each pro is told their own part (crewBoostParts), never the
  // whole boost or anyone else's pay.
  let notified = false;
  const crewParts = booking._crewForBoost ? crewBoostParts(booking, booking._crewForBoost, amount) : null;
  const recipients = crewParts
    ? crewParts.filter(p => p.bonusCents > 0).map(p => ({ easerId: p.easerId, bonusCents: p.bonusCents, baseDueCents: p.baseDueCents }))
    : (booking.assembler_id ? [{ easerId: booking.assembler_id, bonusCents: amount, baseDueCents: baseDue }] : []);
  for (const recipient of amount > 0 && amount !== previous ? recipients : []) {
    const { data: easer } = await sb
      .from('profiles').select('email, full_name').eq('id', recipient.easerId).maybeSingle();
    if (easer?.email) {
      const first = esc((easer.full_name || (recipient.easerId === booking.assembler_id ? booking.assembler_name : '') || 'there').split(' ')[0]);
      const part = recipient.bonusCents;
      const partBase = recipient.baseDueCents;
      const r = await sendEmail({
        to: easer.email,
        subject: `A ${money(part)} bonus has been added to your ${booking.service || 'job'}`,
        html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;max-width:560px;margin:0 auto;padding:2rem;color:#1a1a1a">
          <h2 style="color:#00BFFF;margin:0 0 10px;font-size:22px">Extra pay on this one, ${first}.</h2>
          <p style="font-size:15px;color:#52525b;line-height:1.7">We have added a bonus of <strong>${esc(money(part))}</strong> to your ${esc(booking.service || 'job')} (${esc(booking.ref)}).</p>
          <p style="font-size:15px;color:#52525b;line-height:1.7">${esc(bonusReason)}</p>
          <table width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border:1px solid #e4e4e7;border-radius:6px;margin:18px 0"><tr><td style="padding:16px 18px;font-size:14px;color:#52525b">
            Job earnings <strong style="color:#1a1a1a;float:right">${esc(money(partBase))}</strong><br/>
            <span style="display:inline-block;margin-top:6px">Bonus <strong style="color:#00BFFF;float:right">${esc(money(part))}</strong></span><br/>
            <span style="display:inline-block;margin-top:10px;padding-top:10px;border-top:1px solid #e4e4e7;width:100%">Total for this job <strong style="color:#1a1a1a;float:right">${esc(money(partBase + part))}</strong></span>
          </td></tr></table>
          <p style="font-size:14px;color:#52525b;line-height:1.7">It is included in your payout for this job — you do not need to do anything.</p>
        </div>`,
        replyTo: ownerEmail(),
        meta: {
          bookingId: booking.id,
          notificationType: 'easer_bonus_added',
          recipientType: 'easer',
          recipientUserId: recipient.easerId,
          disableDedupe: true,
        },
      }).catch(() => ({ ok: false }));
      notified = notified || r?.ok === true;
    }
  }

  // Easers holding an open offer were sent the old pay. Only a raise is
  // announced; a lower or removed bonus is not news anyone acts on.
  let offerHoldersNotified = 0;
  if (amount > previous && !booking.assembler_id) {
    offerHoldersNotified = await tellOpenOffers(sb, booking, baseDue + amount)
      .catch(err => { console.error('[easer-bonus] offer notice failed:', err?.message || err); return 0; });
  }

  return res.status(200).json({
    ok: true,
    bonusCents: amount,
    baseDueCents: baseDue,
    totalDueCents: baseDue + amount,
    fundedBy: 'platform_margin',
    stage,
    maxBonusCents: maxCents,
    platformNetAfterCents: maxCents - amount + EASER_BONUS_POLICY.minPlatformNetCents,
    easerNotified: notified,
    offerHoldersNotified,
    hasEaser: Boolean(booking.assembler_id),
    boostKind: boostKind ? boostKind.code : null,
    // On a crew job, each pro's part (the same split they are paid by).
    crewSplit: crewParts ? crewParts.map(p => ({ easerId: p.easerId, role: p.role, bonusCents: p.bonusCents })) : null,
  });
}
