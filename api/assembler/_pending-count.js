import { normalizeAssemblerProfile } from '../_assembler-state.js';

// The pending-application count on the owner menu badge. It is the same rule as
// stats.pending in api/assembler/list.js (the status normalizeAssemblerProfile
// derives), read from the three columns that rule uses instead of every profile
// column, photos included, once a minute (2026-12-25, egress).
export const PENDING_COUNT_COLUMNS = 'id, status, tier, application_status';

export async function countPendingEasers(sb) {
  const { data, error } = await sb.from('profiles').select(PENDING_COUNT_COLUMNS).eq('role', 'assembler');
  if (error) return { error };
  return { pending: (data || []).map(normalizeAssemblerProfile).filter(a => a.status === 'pending').length };
}
