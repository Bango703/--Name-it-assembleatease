/**
 * Every row a query matches, page by page.
 *
 * One Supabase read stops at 1,000 rows however high .limit() is set. The
 * partner list passed 1,000 on 2026-12-03 (Houston, Dallas-Fort Worth and San
 * Antonio added to Austin's 533), and a single read would have shown the owner
 * 1,000 of 1,196 partners while every count beside it claimed the rest.
 *
 * `build` returns a fresh query (select and filters, no range) for each page;
 * the order passed must end in a unique column so pages never overlap.
 * Returns { data, error }; a failed page fails the whole read rather than
 * returning part of the list as if it were all of it.
 */
export const PAGE_SIZE = 1000;

export async function readAllRows(build, { max = 50_000 } = {}) {
  const rows = [];
  for (let from = 0; from < max; from += PAGE_SIZE) {
    const { data, error } = await build().range(from, from + PAGE_SIZE - 1);
    if (error) return { data: [], error };
    rows.push(...(data || []));
    if ((data || []).length < PAGE_SIZE) return { data: rows, error: null };
  }
  return { data: [], error: { message: `More than ${max} rows; refusing to return a partial list.` } };
}
