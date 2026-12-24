// A small in-memory stand-in for the Supabase query builder, for tests that
// drive server modules without a database. Supports the chain the payout code
// uses: select / insert / update / upsert(onConflict, ignoreDuplicates) with eq, neq, is,
// not(col,'is',null), in, gte, lt, lte, like / ilike (% wildcards),
// or('col.eq.val,col.is.null,col.gte.val,col.gt.n,col.lt.n'), order, limit,
// range, single, maybeSingle.
// Records every write in `log`.
//
// Options:
//   tables:  { name: [rows] }
//   unique:  { name: [ ['col'], ['col_a','col_b'], { cols:['col'], where: row => bool } ] }
//   missingColumns: { name: ['col'] }  a select/update naming one fails with 42703
//   rpc:     { fnName: (args, db) => ({ data, error }) }
let idSeq = 0;
const newId = () => `00000000-0000-4000-8000-${String(++idSeq).padStart(12, '0')}`;

function likeFilter(col, pattern, caseless) {
  const source = String(pattern).split('%').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/_/g, '.')).join('.*');
  const re = new RegExp(`^${source}$`, caseless ? 'i' : '');
  return r => r[col] != null && re.test(String(r[col]));
}

function matches(row, filters) {
  return filters.every(f => f(row));
}

export function createFakeSupabase({ tables = {}, unique = {}, missingColumns = {}, rpc = {}, failOn = {} } = {}) {
  const db = {};
  for (const [name, rows] of Object.entries(tables)) db[name] = rows.map(r => ({ ...r }));
  const log = [];

  function missingError(table, columns) {
    const missing = (missingColumns[table] || []).find(c => columns.includes(c));
    return missing ? { code: '42703', message: `column ${table}.${missing} does not exist` } : null;
  }

  function uniqueViolation(table, candidate, ignore) {
    for (const rule of unique[table] || []) {
      const cols = Array.isArray(rule) ? rule : rule.cols;
      const where = Array.isArray(rule) ? null : rule.where;
      if (where && !where(candidate)) continue;
      if (cols.some(c => candidate[c] == null)) continue;
      const clash = (db[table] || []).some(r => r !== ignore
        && (!where || where(r))
        && cols.every(c => r[c] === candidate[c]));
      if (clash) return { code: '23505', message: `duplicate key value violates unique constraint on ${table}(${cols.join(',')})` };
    }
    return null;
  }

  function builder(table) {
    const state = { op: 'select', columns: '*', filters: [], orders: [], limit: null, single: null, payload: null, returning: false };
    const q = {
      select(columns = '*') {
        if (state.op === 'select') state.columns = columns;
        else state.returning = columns;
        return q;
      },
      insert(payload) { state.op = 'insert'; state.payload = payload; return q; },
      upsert(payload, { onConflict = 'id', ignoreDuplicates = false } = {}) { state.op = 'upsert'; state.payload = payload; state.onConflict = String(onConflict).split(',').map(c => c.trim()); state.ignoreDuplicates = ignoreDuplicates; return q; },
      update(patch) { state.op = 'update'; state.payload = patch; return q; },
      delete() { state.op = 'delete'; return q; },
      eq(col, val) { state.filters.push(r => r[col] === val); return q; },
      neq(col, val) { state.filters.push(r => r[col] !== val); return q; },
      is(col, val) { state.filters.push(r => (val === null ? r[col] == null : r[col] === val)); return q; },
      not(col, op, val) {
        if (op === 'is' && val === null) state.filters.push(r => r[col] != null);
        else state.filters.push(r => r[col] !== val);
        return q;
      },
      in(col, vals) { state.filters.push(r => vals.includes(r[col])); return q; },
      like(col, pattern) { state.filters.push(likeFilter(col, pattern, false)); return q; },
      ilike(col, pattern) { state.filters.push(likeFilter(col, pattern, true)); return q; },
      // PostgREST's or filter, for the eq, is.null and gte terms the server
      // code uses (gte compares the way the gte filter above does).
      or(expr) {
        const terms = String(expr).split(',').map(t => t.trim()).filter(Boolean).map(term => {
          const [col, op, ...rest] = term.split('.');
          const val = rest.join('.');
          if (op === 'eq') return r => r[col] != null && String(r[col]) === val;
          if (op === 'is' && val === 'null') return r => r[col] == null;
          if (op === 'gte') return r => r[col] != null && String(r[col]) >= val;
          if (op === 'gt') return r => r[col] != null && Number(r[col]) > Number(val);
          if (op === 'lt') return r => r[col] != null && Number(r[col]) < Number(val);
          throw new Error(`fake-supabase: or term not supported: ${term}`);
        });
        state.filters.push(r => terms.some(f => f(r)));
        return q;
      },
      gte(col, val) { state.filters.push(r => r[col] != null && String(r[col]) >= String(val)); return q; },
      lt(col, val) { state.filters.push(r => r[col] != null && String(r[col]) < String(val)); return q; },
      lte(col, val) { state.filters.push(r => r[col] != null && String(r[col]) <= String(val)); return q; },
      order(col, { ascending = true } = {}) { state.orders.push({ col, ascending }); return q; },
      limit(n) { state.limit = n; return q; },
      range(from, to) { state.offset = from; state.limit = to - from + 1; return q; },
      single() { state.single = 'single'; return q; },
      maybeSingle() { state.single = 'maybe'; return q; },
      then(resolve, reject) { return Promise.resolve().then(run).then(resolve, reject); },
    };

    function shape(rows) {
      if (state.single === 'single') {
        return rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { code: 'PGRST116', message: `expected one row, got ${rows.length}` } };
      }
      if (state.single === 'maybe') {
        return rows.length > 1 ? { data: null, error: { code: 'PGRST116', message: 'more than one row' } } : { data: rows[0] || null, error: null };
      }
      return { data: rows, error: null };
    }

    function run() {
      if (failOn[table]?.[state.op]) return { data: null, error: failOn[table][state.op] };
      const rows = db[table] || (db[table] = []);
      if (state.op === 'select') {
        const cols = String(state.columns).split(',').map(s => s.trim());
        const missing = missingError(table, cols);
        if (missing) return { data: null, error: missing };
        let out = rows.filter(r => matches(r, state.filters));
        for (const { col, ascending } of [...state.orders].reverse()) {
          out = [...out].sort((a, b) => {
            const av = a[col]; const bv = b[col];
            if (av == null && bv == null) return 0;
            if (av == null) return -1;
            if (bv == null) return 1;
            return (av < bv ? -1 : av > bv ? 1 : 0) * (ascending ? 1 : -1);
          });
        }
        if (state.limit != null) out = out.slice(state.offset || 0, (state.offset || 0) + state.limit);
        log.push({ table, op: 'select', columns: state.columns });
        return shape(out.map(r => ({ ...r })));
      }
      if (state.op === 'insert') {
        const list = Array.isArray(state.payload) ? state.payload : [state.payload];
        const missing = missingError(table, list.flatMap(Object.keys));
        if (missing) return { data: null, error: missing };
        const inserted = [];
        for (const item of list) {
          const row = { id: newId(), created_at: new Date().toISOString(), ...item };
          const clash = uniqueViolation(table, row);
          if (clash) return { data: null, error: clash };
          rows.push(row);
          inserted.push(row);
        }
        log.push({ table, op: 'insert', rows: inserted.map(r => ({ ...r })) });
        return state.returning ? shape(inserted.map(r => ({ ...r }))) : { data: null, error: null };
      }
      if (state.op === 'update') {
        const missing = missingError(table, Object.keys(state.payload || {}));
        if (missing) return { data: null, error: missing };
        const hit = rows.filter(r => matches(r, state.filters));
        for (const r of hit) {
          const next = { ...r, ...state.payload };
          const clash = uniqueViolation(table, next, r);
          if (clash) return { data: null, error: clash };
        }
        for (const r of hit) Object.assign(r, state.payload);
        log.push({ table, op: 'update', patch: { ...state.payload }, ids: hit.map(r => r.id) });
        return state.returning ? shape(hit.map(r => ({ ...r }))) : { data: null, error: null };
      }
      if (state.op === 'upsert') {
        const list = Array.isArray(state.payload) ? state.payload : [state.payload];
        const out = [];
        for (const item of list) {
          const hit = rows.find(r => state.onConflict.every(c => r[c] === item[c]));
          if (hit && state.ignoreDuplicates) continue;
          if (hit) { Object.assign(hit, item); out.push(hit); }
          else { const row = { id: newId(), created_at: new Date().toISOString(), ...item }; rows.push(row); out.push(row); }
        }
        log.push({ table, op: 'upsert', rows: out.map(r => ({ ...r })) });
        return state.returning ? shape(out.map(r => ({ ...r }))) : { data: null, error: null };
      }
      if (state.op === 'delete') {
        const keep = rows.filter(r => !matches(r, state.filters));
        db[table] = keep;
        return { data: null, error: null };
      }
      return { data: null, error: { message: 'unsupported op' } };
    }
    return q;
  }

  return {
    db,
    log,
    from: table => builder(table),
    async rpc(name, args) {
      log.push({ rpc: name, args });
      if (rpc[name]) return rpc[name](args, db);
      return { data: null, error: { message: `rpc ${name} not faked` } };
    },
  };
}

/** The booking lock RPCs, the way migration 092 behaves for one key. */
export const financialLockRpc = {
  reserve_booking_financial_operation(args, db) {
    const b = (db.bookings || []).find(r => r.id === args.p_booking_id);
    if (!b) return { data: null, error: { code: 'P0002', message: 'Booking not found' } };
    if (b.financial_operation_key && b.financial_operation_key !== args.p_operation_key) {
      return { data: null, error: { code: '55P03', message: 'Another financial operation is already in progress' } };
    }
    if (!b.financial_operation_key) {
      b.financial_operation_key = args.p_operation_key;
      b.financial_operation_type = args.p_operation_type;
      b.financial_operation_started_at = new Date().toISOString();
    }
    return { data: [{ id: b.id }], error: null };
  },
  release_booking_financial_operation(args, db) {
    const b = (db.bookings || []).find(r => r.id === args.p_booking_id);
    if (!b || b.financial_operation_key !== args.p_operation_key) return { data: false, error: null };
    b.financial_operation_key = null;
    b.financial_operation_type = null;
    b.financial_operation_started_at = null;
    return { data: true, error: null };
  },
};
