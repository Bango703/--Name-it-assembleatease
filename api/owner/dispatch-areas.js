// GET  /api/owner/dispatch-areas  every service area and whether it dispatches automatically
// POST /api/owner/dispatch-areas  { market, automatic: true|false }  set one area's switch
//
// Owner-only (owner, 2026-12-14: "i should have a button or something to enable
// auto dispatch"). The switches are loaded and saved by ../_dispatch-areas.js;
// the rule they feed is isAutomaticDispatchZip in ../_source-of-truth.js. A
// switch changes new bookings and automatic rounds; the owner's own Dispatch
// and Retry buttons keep working in every area.
import { getSupabase } from '../_supabase.js';
import { verifyOwner } from '../_email.js';
import { buildRequestId, getDeploymentMetadata, insertOperationalEventFailOpen } from '../_observability.js';
import { describeDispatchAreas, loadDispatchAreaSwitches, setDispatchAreaSwitch } from '../_dispatch-areas.js';

function payload(state) {
  return {
    areas: describeDispatchAreas(state),
    saved: state.saved === true,
    setUp: state.tableMissing !== true,
    // Plain words for the panel; null when the switches were read normally.
    notice: state.tableMissing
      ? 'Switches cannot be saved until the dispatch switch database update (migration 137) is applied. Areas show their defaults.'
      : (state.saved ? null : 'The switches could not be read just now. Areas show their defaults; refresh to try again.'),
  };
}

export function createDispatchAreasHandler(dependencies = {}) {
  const supabase = dependencies.getSupabase || getSupabase;
  const ownerAuthorized = dependencies.verifyOwner || verifyOwner;
  const recordEvent = dependencies.insertOperationalEventFailOpen || insertOperationalEventFailOpen;

  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    if (!ownerAuthorized(req)) return res.status(401).json({ error: 'Unauthorized' });
    const sb = supabase();

    if (req.method === 'GET') {
      return res.status(200).json(payload(await loadDispatchAreaSwitches(sb)));
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { market, automatic } = req.body || {};
    const result = await setDispatchAreaSwitch(sb, { market, automatic, changedBy: 'owner' });
    if (!result.ok) return res.status(result.status).json({ error: result.error });

    const deployment = getDeploymentMetadata();
    await recordEvent(sb, {
      request_id: buildRequestId(req.headers || {}),
      event_type: 'dispatch_area_switched',
      route: '/api/owner/dispatch-areas',
      method: 'POST',
      deployment_id: deployment.deployment_id || null,
      commit_sha: deployment.commit_sha || null,
      environment: deployment.environment || null,
      app_version: deployment.app_version || null,
      actor_role: 'owner',
      stage: 'switch',
      status_code: 200,
      mutation_result: 'applied',
      payload: { market: String(market).trim().toLowerCase(), automatic },
    });

    const body = payload(result.state);
    return res.status(200).json({ ok: true, area: body.areas.find(a => a.market === String(market).trim().toLowerCase()), ...body });
  };
}

export default createDispatchAreasHandler();
