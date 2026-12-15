// Owner switches for automatic dispatch, one per service area (owner,
// 2026-12-14). The rule "does a job at this ZIP dispatch on its own" is
// isAutomaticDispatchZip in ./_source-of-truth.js; this module only loads and
// saves the owner's switches that it reads. Table: dispatch_area_switches
// (migration 137).
//
// Every server reader loads the switches ONCE per request or cron run and
// passes the list to isAutomaticDispatchZip:
//
//   const markets = await loadAutomaticDispatchMarkets(sb);
//   const automatic = isAutomaticDispatchZip(zip, markets);
//
// scripts/test-dispatch-area-switches.mjs fails if a server file calls
// isAutomaticDispatchZip without the list.
import {
  DEFAULT_AUTOMATIC_DISPATCH_MARKETS,
  SERVICE_MARKETS,
  automaticDispatchCoverage,
  marketForZip,
} from './_source-of-truth.js';
import { marketLabel } from './_market-area.js';

export const DISPATCH_AREA_SWITCH_TABLE = 'dispatch_area_switches';
export const DISPATCH_AREA_SWITCH_SELECT = 'market, automatic_dispatch, changed_at, changed_by';

function tableMissing(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || error || '');
  return code === 'PGRST205' || code === '42P01' || /could not find the table|does not exist/i.test(message);
}

/** The switched-on areas: the defaults, then each saved switch on top. */
export function automaticMarketsFrom(rows = []) {
  const on = new Set(DEFAULT_AUTOMATIC_DISPATCH_MARKETS);
  for (const row of rows || []) {
    if (!row || !Object.prototype.hasOwnProperty.call(SERVICE_MARKETS, row.market)) continue;
    if (row.automatic_dispatch === true) on.add(row.market);
    if (row.automatic_dispatch === false) on.delete(row.market);
  }
  return Object.freeze(Object.keys(SERVICE_MARKETS).filter(market => on.has(market)));
}

/**
 * { markets, rows, saved, error }. `saved` is false when the switches could not
 * be read; `markets` is then the defaults, which is what ran before switches
 * existed, so a read failure never strands or widens anything new.
 */
export async function loadDispatchAreaSwitches(sb, { logger = console } = {}) {
  try {
    const { data, error } = await sb.from(DISPATCH_AREA_SWITCH_TABLE).select(DISPATCH_AREA_SWITCH_SELECT);
    if (error) throw error;
    const rows = data || [];
    return { markets: automaticMarketsFrom(rows), rows, saved: true, tableMissing: false, error: null };
  } catch (error) {
    const missing = tableMissing(error);
    if (!missing) logger.warn('[dispatch-areas] switches could not be read; using the defaults:', error?.message || error);
    return {
      markets: DEFAULT_AUTOMATIC_DISPATCH_MARKETS,
      rows: [],
      saved: false,
      tableMissing: missing,
      error: missing ? 'not_set_up' : String(error?.message || error),
    };
  }
}

export async function loadAutomaticDispatchMarkets(sb, options) {
  return (await loadDispatchAreaSwitches(sb, options)).markets;
}

export const AREA_AUTOMATIC_DISPATCH_OFF = 'AREA_AUTOMATIC_DISPATCH_OFF';

/**
 * Why a job's FIRST automatic round may not go out, or null when it may. The
 * dispatch engine asks this before a round the owner did not send.
 *
 * Only an area the OWNER switched off refuses. An area that is off by default
 * is already held at booking time (needs_manual_dispatch), so a job from there
 * reaches the engine only after the owner pressed Dispatch or Retry. Its later
 * rounds carry no owner flag, so refusing it here would end the offers the owner
 * asked for after one round.
 *
 * A job already offered finishes its rounds (dispatch_offered_at: written only
 * by a real round, cleared when an Easer drops the job).
 */
export function automaticRoundRefusal({ zip, offeredAt = null, rows = [] } = {}) {
  if (offeredAt) return null;
  const area = marketForZip(zip);
  if (!area) return null;
  const row = (rows || []).find(r => r?.market === area);
  if (row?.automatic_dispatch !== false) return null;
  return {
    code: AREA_AUTOMATIC_DISPATCH_OFF,
    message: `You turned automatic dispatch off in this job's area (${marketLabel(area)}). Assign an Easer, or press Retry Dispatch on the booking to offer it anyway.`,
  };
}

/** One row per service area, for the owner's switch. */
export function describeDispatchAreas(state = {}) {
  const markets = state.markets || DEFAULT_AUTOMATIC_DISPATCH_MARKETS;
  const byMarket = new Map((state.rows || []).map(row => [row.market, row]));
  return Object.keys(SERVICE_MARKETS).map(market => {
    const row = byMarket.get(market) || null;
    const coverage = automaticDispatchCoverage(market);
    return {
      market,
      automatic: markets.includes(market),
      setBy: row ? 'owner' : 'default',
      changedAt: row?.changed_at || null,
      changedBy: row?.changed_by || null,
      coverage: coverage.label,
      wholeArea: coverage.whole,
    };
  });
}

/**
 * Save one switch. Returns { ok, status, error, state }. Refuses an unknown
 * area and a non-boolean value before anything is written.
 */
export async function setDispatchAreaSwitch(sb, { market, automatic, changedBy = 'owner', now = () => new Date() } = {}) {
  const key = String(market || '').trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(SERVICE_MARKETS, key)) {
    return { ok: false, status: 400, error: `Unknown area "${market}".` };
  }
  if (typeof automatic !== 'boolean') {
    return { ok: false, status: 400, error: 'Say whether automatic dispatch is on or off.' };
  }
  const { error } = await sb.from(DISPATCH_AREA_SWITCH_TABLE).upsert({
    market: key,
    automatic_dispatch: automatic,
    changed_at: now().toISOString(),
    changed_by: String(changedBy || 'owner').slice(0, 80),
  }, { onConflict: 'market' });
  if (error) {
    if (tableMissing(error)) {
      return { ok: false, status: 503, error: 'Switches cannot be saved until the dispatch switch database update (migration 137) is applied.' };
    }
    return { ok: false, status: 500, error: `The switch was not saved: ${error.message || error}` };
  }
  const state = await loadDispatchAreaSwitches(sb);
  if (!state.saved) {
    return { ok: false, status: 500, error: 'The switch was written, but the switches could not be read back to confirm it. Refresh to check.' };
  }
  if (state.markets.includes(key) !== automatic) {
    return { ok: false, status: 500, error: 'The switch was written, but reading it back shows a different setting. Refresh to check.' };
  }
  return { ok: true, status: 200, state };
}
