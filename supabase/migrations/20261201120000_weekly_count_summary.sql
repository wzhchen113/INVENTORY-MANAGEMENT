-- ============================================================
-- Spec 212 — Phase 1: weekly count summary read RPCs.
--
-- Three new, read-only, SECURITY INVOKER functions. Nothing existing is
-- changed: report_weekly_lowstock, report_reorder_for_counted_onhand,
-- submit_weekly_count, inventory_count_entries, every policy and the
-- realtime publication are untouched (spec 212 D-0). No table is created,
-- so there is no publication change and the
-- `docker restart supabase_realtime_imr-inventory` step does NOT apply.
--
--   (1) public.weekly_count_chain(p_count_id, p_max_depth)          — D-1
--       The ONE owner of the window boundary rule. depth 0 is the count
--       itself (zero rows when it is not an eligible weekly count);
--       depth k >= 1 walks earlier eligible weekly counts of the same
--       store whose America/New_York local date is STRICTLY earlier than
--       depth 0's, keeping one count per local date (latest by
--       counted_at desc, id desc). Previous count = depth 1; window =
--       (prev.local_date, this.local_date].
--
--   (2) public.report_weekly_count_summary(p_store_id, p_count_id)  — D-2
--       Picker list, this / previous count, window, chain depth, per-item
--       entries (this count) with prev_qty + unchanged_streak, and the
--       previous-only items. Quantities only: the client values them at
--       today's cost (OQ-3 A).
--
--   (3) public.report_weekly_count_lowstock(p_store_id, p_count_id) — D-3
--       Sibling of report_weekly_lowstock fed the COUNTED on-hand. See its
--       own header below for the verbatim-copy rule and the four deltas.
--
-- Eligible weekly count: inventory_counts row with kind = 'weekly' AND
-- status = 'submitted'. Single timezone literal 'America/New_York', the
-- same assumption as weekly_count_status
-- (20260622090000_weekly_count_kind_and_cadence.sql).
--
-- Security shape (reports trilogy): security invoker, set search_path =
-- public, auth_can_see_store(p_store_id) as the FIRST statement of each
-- report RPC (42501), per-read RLS under the caller's JWT. Spec 097's
-- default privileges grant EXECUTE on new functions to anon, so every
-- function below states `revoke all … from public, anon` + `grant execute
-- … to authenticated` explicitly.
--
-- Read-only: no INSERT / UPDATE / DELETE anywhere in this file. In
-- particular inventory_items.current_stock is never written (AC-A4).
--
-- Rollback (hand-written, not a migration file, so the drift gate stays
-- green): drop function public.report_weekly_count_lowstock(uuid, uuid);
--           drop function public.report_weekly_count_summary(uuid, uuid);
--           drop function public.weekly_count_chain(uuid, int);
-- ============================================================

-- ─── (1) weekly_count_chain ──────────────────────────────────
-- Index: the same-store / kind / counted_at filter is served by the
-- existing inventory_counts_store_kind_counted_at_idx. The "local date
-- strictly earlier" test is written in its sargable form
--   c.counted_at < (this.local_date::timestamp at time zone 'America/New_York')
-- which is exactly "local_date(c) < this.local_date" (local midnight of
-- this count's date, DST-correct via `at time zone`).
--
-- INVOKER, so the chain is clipped by inventory_counts RLS for the caller.
-- Every column is alias-qualified so the RETURNS TABLE names can never be
-- read as anything else.
create or replace function public.weekly_count_chain(
  p_count_id  uuid,
  p_max_depth int default 52
) returns table (
  depth      int,
  count_id   uuid,
  counted_at timestamptz,
  local_date date
)
language sql
stable
security invoker
set search_path = public
as $$
  with this_count as (
    select c.id,
           c.store_id,
           c.counted_at,
           (c.counted_at at time zone 'America/New_York')::date as local_date
      from public.inventory_counts c
     where c.id     = p_count_id
       and c.kind   = 'weekly'
       and c.status = 'submitted'
  ),
  -- One count per earlier local date: the latest by (counted_at desc,
  -- id desc). DISTINCT ON keeps the first row per local date under that
  -- order; LIMIT then caps the chain at p_max_depth dates.
  earlier as (
    select distinct on (x.local_date)
           c.id,
           c.counted_at,
           x.local_date
      from this_count t
      join public.inventory_counts c
        on c.store_id   = t.store_id
       and c.kind       = 'weekly'
       and c.status     = 'submitted'
       and c.counted_at < (t.local_date::timestamp at time zone 'America/New_York')
      cross join lateral (
        select (c.counted_at at time zone 'America/New_York')::date as local_date
      ) x
     order by x.local_date desc, c.counted_at desc, c.id desc
     limit greatest(coalesce(p_max_depth, 52), 0)
  ),
  ranked as (
    select (row_number() over (order by e.local_date desc))::int as depth,
           e.id,
           e.counted_at,
           e.local_date
      from earlier e
  )
  select u.depth, u.id, u.counted_at, u.local_date
    from (
      select 0 as depth, t.id, t.counted_at, t.local_date
        from this_count t
      union all
      select r.depth, r.id, r.counted_at, r.local_date
        from ranked r
    ) u
   order by u.depth;
$$;

revoke all     on function public.weekly_count_chain(uuid, int) from public, anon;
grant  execute on function public.weekly_count_chain(uuid, int) to authenticated;

comment on function public.weekly_count_chain(uuid, int) is
  'spec 212 D-1: the weekly-count window rule. depth 0 = the count (no rows unless kind=weekly and status=submitted); depth k>=1 = earlier eligible weekly counts of the same store with an America/New_York local date strictly earlier, one per local date (latest by counted_at desc, id desc), newest first, capped at p_max_depth. Previous count = depth 1; window = (prev.local_date, this.local_date]. security invoker (RLS-clipped).';

-- ─── (2) report_weekly_count_summary ─────────────────────────
-- Envelope (snake_case):
--   { store_id,
--     weekly_counts: [ {id, counted_at, local_date} ]  -- picker, newest first, limit 104
--     count:    {id, counted_at, local_date} | null,
--     previous: {id, counted_at, local_date} | null,
--     window:   {start_exclusive, end_inclusive, days} | null,
--     chain_depth: int,       -- rows in weekly_count_chain(count, 52) incl. this one
--     entries: [ {item_id, item_name, qty, cases, each, prev_qty, unchanged_streak} ],
--     previous_only: [ {item_id, item_name, qty} ] }
--
-- Per-item aggregation (no unique key on (count_id, item_id)): rows with a
-- NULL actual_remaining are NOT counted; qty = sum(actual_remaining);
-- cases / each = sums (NULL when every input is NULL). prev_qty is NULL
-- when the item is not in the previous count (never 0).
--
-- unchanged_streak = number of leading chain rows, from depth 0, whose
-- entry for the item has qty numerically equal to this count's qty; it
-- breaks at the first chain count where the entry is absent or differs.
-- Capped at 52. Because the chain keeps one count per local date, the
-- streak counts weeks (dates), not submissions.
create or replace function public.report_weekly_count_summary(
  p_store_id uuid,
  p_count_id uuid default null
) returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v_count_id      uuid;
  v_weekly_counts jsonb;
  v_chain_depth   int;
  v_count         jsonb;
  v_previous      jsonb;
  v_window        jsonb;
  v_entries       jsonb;
  v_previous_only jsonb;
begin
  -- (1) AUTH GATE — first statement. Mirrors report_weekly_lowstock.
  if not public.auth_can_see_store(p_store_id) then
    raise exception 'Not authorized for store %', p_store_id
      using errcode = '42501';
  end if;

  -- Picker list: every eligible weekly count of the store, newest first.
  -- Same-day duplicates are listed (each is a real count with its own
  -- summary). local_date is the server's, so labels match the window math
  -- whatever the browser's timezone.
  select coalesce(jsonb_agg(
           jsonb_build_object(
             'id',         wc.id,
             'counted_at', wc.counted_at,
             'local_date', to_char(wc.local_date, 'YYYY-MM-DD')
           )
           order by wc.counted_at desc, wc.id desc
         ), '[]'::jsonb)
    into v_weekly_counts
    from (
      select c.id,
             c.counted_at,
             (c.counted_at at time zone 'America/New_York')::date as local_date
        from public.inventory_counts c
       where c.store_id = p_store_id
         and c.kind     = 'weekly'
         and c.status   = 'submitted'
       order by c.counted_at desc, c.id desc
       limit 104
    ) wc;

  -- (2) COUNT RESOLUTION.
  if p_count_id is null then
    -- Latest eligible weekly count by (counted_at desc, id desc).
    select c.id into v_count_id
      from public.inventory_counts c
     where c.store_id = p_store_id
       and c.kind     = 'weekly'
       and c.status   = 'submitted'
     order by c.counted_at desc, c.id desc
     limit 1;

    if v_count_id is null then
      -- No weekly counts yet: the empty envelope, not an error.
      return jsonb_build_object(
        'store_id',      p_store_id,
        'weekly_counts', v_weekly_counts,
        'count',         null,
        'previous',      null,
        'window',        null,
        'chain_depth',   0,
        'entries',       '[]'::jsonb,
        'previous_only', '[]'::jsonb
      );
    end if;
  else
    -- (3) A supplied id must be an eligible weekly count of THIS store.
    select c.id into v_count_id
      from public.inventory_counts c
     where c.id       = p_count_id
       and c.store_id = p_store_id
       and c.kind     = 'weekly'
       and c.status   = 'submitted';

    if v_count_id is null then
      raise exception 'count % is not a weekly count of store %', p_count_id, p_store_id
        using errcode = '22023';
    end if;
  end if;

  with chain as (
    select ch.depth, ch.count_id, ch.counted_at, ch.local_date
      from public.weekly_count_chain(v_count_id, 52) ch
  ),
  -- Per (chain count, item): NULL actual_remaining rows are not counted.
  chain_entries as (
    select ch.depth,
           e.item_id,
           sum(e.actual_remaining)::numeric       as qty,
           sum(e.actual_remaining_cases)::numeric as cases,
           sum(e.actual_remaining_each)::numeric  as each_qty
      from chain ch
      join public.inventory_count_entries e on e.count_id = ch.count_id
     where e.actual_remaining is not null
     group by ch.depth, e.item_id
  ),
  this_e as (
    select ce.item_id, ce.qty, ce.cases, ce.each_qty
      from chain_entries ce
     where ce.depth = 0
  ),
  prev_e as (
    select ce.item_id, ce.qty
      from chain_entries ce
     where ce.depth = 1
  ),
  -- Chain depths are contiguous 0..N-1, so the streak is the smallest
  -- depth with no equal-qty entry, or N when none breaks.
  streak as (
    select t.item_id,
           least(
             coalesce(min(ch.depth) filter (where m.item_id is null), count(*)::int),
             52
           ) as unchanged_streak
      from this_e t
      cross join chain ch
      left join chain_entries m
        on m.depth   = ch.depth
       and m.item_id = t.item_id
       and m.qty     = t.qty
     group by t.item_id
  ),
  -- Catalog name; NULL when the item no longer resolves to a store item.
  names as (
    select ii.id as item_id, ci.name as item_name
      from public.inventory_items ii
      left join public.catalog_ingredients ci on ci.id = ii.catalog_id
     where ii.store_id = p_store_id
  )
  select
    (select count(*)::int from chain),
    (select jsonb_build_object(
              'id',         ch.count_id,
              'counted_at', ch.counted_at,
              'local_date', to_char(ch.local_date, 'YYYY-MM-DD'))
       from chain ch where ch.depth = 0),
    (select jsonb_build_object(
              'id',         ch.count_id,
              'counted_at', ch.counted_at,
              'local_date', to_char(ch.local_date, 'YYYY-MM-DD'))
       from chain ch where ch.depth = 1),
    (select jsonb_build_object(
              'start_exclusive', to_char(p.local_date, 'YYYY-MM-DD'),
              'end_inclusive',   to_char(t.local_date, 'YYYY-MM-DD'),
              'days',            (t.local_date - p.local_date))
       from chain t
       join chain p on p.depth = 1
      where t.depth = 0),
    (select coalesce(jsonb_agg(
              jsonb_build_object(
                'item_id',          t.item_id,
                'item_name',        n.item_name,
                'qty',              t.qty,
                'cases',            t.cases,
                'each',             t.each_qty,
                'prev_qty',         p.qty,
                'unchanged_streak', s.unchanged_streak
              )
              order by n.item_name asc nulls last, t.item_id asc
            ), '[]'::jsonb)
       from this_e t
       left join prev_e p on p.item_id = t.item_id
       left join streak s on s.item_id = t.item_id
       left join names  n on n.item_id = t.item_id),
    (select coalesce(jsonb_agg(
              jsonb_build_object(
                'item_id',   p.item_id,
                'item_name', n.item_name,
                'qty',       p.qty
              )
              order by n.item_name asc nulls last, p.item_id asc
            ), '[]'::jsonb)
       from prev_e p
       left join names n on n.item_id = p.item_id
      where not exists (select 1 from this_e t where t.item_id = p.item_id))
    into v_chain_depth, v_count, v_previous, v_window, v_entries, v_previous_only;

  return jsonb_build_object(
    'store_id',      p_store_id,
    'weekly_counts', v_weekly_counts,
    'count',         v_count,
    'previous',      v_previous,
    'window',        v_window,
    'chain_depth',   coalesce(v_chain_depth, 0),
    'entries',       coalesce(v_entries, '[]'::jsonb),
    'previous_only', coalesce(v_previous_only, '[]'::jsonb)
  );
end;
$$;

revoke all     on function public.report_weekly_count_summary(uuid, uuid) from public, anon;
grant  execute on function public.report_weekly_count_summary(uuid, uuid) to authenticated;

comment on function public.report_weekly_count_summary(uuid, uuid) is
  'spec 212 D-2: weekly count summary inputs. Resolves the count (null = latest eligible weekly count of the store), its previous count and window via weekly_count_chain, and returns per-item quantities (qty / cases / each, prev_qty null when not in the previous count, unchanged_streak) plus previous-only items and a picker list. Quantities only; the client values them at today''s cost. Read-only. security invoker; auth_can_see_store gate (42501); 22023 for a count that is not a weekly count of the store. GRANTed to authenticated, REVOKEd from anon/public.';

-- ─── (3) report_weekly_count_lowstock ────────────────────────
-- Sibling of report_weekly_lowstock (spec 102,
-- 20260630000300_report_weekly_lowstock.sql), the same fork spec 105 took
-- with report_reorder_for_counted_onhand. report_weekly_lowstock itself is
-- NOT touched, so its staff WeeklyCount output and pgTAP suite cannot
-- change (AC-P1-7).
--
-- VERBATIM-COPY RULE. The body below is copied from the CURRENT on-disk
-- report_weekly_lowstock (20260630000300_report_weekly_lowstock.sql, the
-- only definition). A future edit to report_weekly_lowstock MUST mirror
-- here, or the two silently diverge. The parity arm of
-- supabase/tests/report_weekly_count_lowstock.test.sql is the drift guard:
-- on a fixture with no EOD on the count date, current_stock equal to each
-- counted qty and order_cutoff_time NULL, both functions must agree on
-- on_hand, next_delivery_date, days_until, usage_per_day,
-- projected_on_hand and low_stock for every item.
--
-- EXACTLY FOUR deltas versus the copied body. Everything else (direct_ri /
-- recursive_prep / prep_leaves / all_ri / pos_daily_per_item /
-- vendor_delivery_offsets / vendor_delivery / item_next_delivery, the
-- days_until / projected_on_hand / low_stock formulae, the output order)
-- is byte-for-byte identical:
--
--   Two declaration-level differences are deliberate, NOT drift; do not
--   "correct" either function to match the other in a future mirror edit:
--     * Volatility: this sibling is declared `stable` (spec 212 D-3 asked
--       for it; it only reads). report_weekly_lowstock has no volatility
--       clause, so it is the default `volatile`.
--     * ACL: this sibling uses `revoke all … from public, anon`; the
--       original uses `revoke execute`. On a function the two revoke the
--       same privilege (EXECUTE is the only one), so the effect is equal.
--
--   D1 — ON-HAND SOURCE. scoped_items / item_eod / item_on_hand are
--        replaced by one item_on_hand CTE over THIS count's entries, using
--        report_weekly_count_summary's per-item aggregation (NULL
--        actual_remaining not counted; qty = sum). It is inner-joined to
--        inventory_items (this store) and requires >= 1 item_vendors link.
--        No EOD, no current_stock, no caller-supplied map: the count id is
--        authoritative. Items not in the count produce no row. The CTE also
--        carries ii.par_level for D4.
--   D2 — AS-OF ANCHOR. v_as_of_date := the count's America/New_York local
--        date; v_today_time := (count.counted_at at time zone 'utc')::time.
--        The original uses now(); the cutoff comparison keeps its UTC
--        convention but anchors on the count's own instant, so a
--        historical count's result is deterministic.
--   D3 — GATE. auth_can_see_store(p_store_id) first (as the original);
--        then 22023 when p_count_id is not an eligible weekly count
--        (kind = 'weekly', status = 'submitted') of p_store_id.
--   D4 — OUTPUT ADDITIONS. Per item: par_level; next_vendor_id /
--        next_vendor_name = the vendor whose next_delivery_date is the
--        item's minimum, tie-broken by vendors.name asc (then id);
--        schedule_known = true iff >= 1 of the item's vendors has a usable
--        order_schedule delivery_day for this store (same definition as
--        spec 105's schedule_known: days_offset is not null). Envelope adds
--        count_id. All original keys and semantics are kept.
--
-- Known approximation (documented, out of scope): usage_per_day is the
-- pos_daily_per_item rate, with no recipe-unit conversion and no prep
-- yield division. AC-P1-6 deliberately reuses that rule.
create or replace function public.report_weekly_count_lowstock(
  p_store_id uuid,
  p_count_id uuid
) returns jsonb
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v_counted_at    timestamptz;
  v_as_of_date    date;
  v_today_dow_num int;
  v_today_time    time;
  v_items         jsonb;
begin
  -- (1) AUTH GATE — first statement. Mirrors report_reorder_list.
  if not public.auth_can_see_store(p_store_id) then
    raise exception 'Not authorized for store %', p_store_id
      using errcode = '42501';
  end if;

  -- (D3) The count must be an eligible weekly count of this store.
  select c.counted_at into v_counted_at
    from public.inventory_counts c
   where c.id       = p_count_id
     and c.store_id = p_store_id
     and c.kind     = 'weekly'
     and c.status   = 'submitted';

  if v_counted_at is null then
    raise exception 'count % is not a weekly count of store %', p_count_id, p_store_id
      using errcode = '22023';
  end if;

  -- (D2) AS-OF ANCHOR — the count's own local date and instant, not now().
  v_as_of_date    := (v_counted_at at time zone 'America/New_York')::date;
  v_today_dow_num := extract(dow from v_as_of_date)::int; -- 0=Sun..6=Sat
  v_today_time    := (v_counted_at at time zone 'utc')::time;

  with recursive
  -- (a) Direct (non-prep) ingredients per recipe. Copied from the reorder
  -- runner's all_ri chain — needed for the per-day usage rate (d).
  direct_ri as (
    select ri.recipe_id, ri.catalog_id, ri.quantity::numeric as qty
      from public.recipe_ingredients ri
     where ri.catalog_id is not null
  ),
  recursive_prep as (
    select
      rpi.recipe_id, pri.catalog_id, pri.sub_recipe_id,
      (rpi.quantity * pri.quantity)::numeric as qty,
      array[rpi.prep_recipe_id]              as visited,
      1                                       as depth
    from public.recipe_prep_items rpi
    join public.prep_recipe_ingredients pri
      on pri.prep_recipe_id = rpi.prep_recipe_id
    union all
    select rp.recipe_id, pri.catalog_id, pri.sub_recipe_id,
           (rp.qty * pri.quantity)::numeric,
           rp.visited || rp.sub_recipe_id, rp.depth + 1
      from recursive_prep rp
      join public.prep_recipe_ingredients pri
        on pri.prep_recipe_id = rp.sub_recipe_id
     where rp.sub_recipe_id is not null
       and not (rp.sub_recipe_id = any (rp.visited))
       and rp.depth < 5
  ),
  prep_leaves as (
    select recipe_id, catalog_id, qty
      from recursive_prep
     where catalog_id is not null
  ),
  all_ri as (
    select recipe_id, catalog_id, sum(qty)::numeric as qty
      from (
        select * from direct_ri
        union all
        select recipe_id, catalog_id, qty from prep_leaves
      ) u
     group by recipe_id, catalog_id
  ),
  -- (b)+(c) [D1] On-hand = THIS count's entries, item-grained. Replaces
  -- the original's scoped_items / item_eod / item_on_hand. Same per-item
  -- aggregation as report_weekly_count_summary (NULL actual_remaining not
  -- counted; qty = sum). Inner-joined to this store's inventory_items and
  -- restricted to items with >= 1 vendor link. Carries par_level for D4.
  item_on_hand as (
    select
      ii.id                     as item_id,
      ii.store_id,
      ii.catalog_id,
      ii.par_level,
      ce.qty                    as on_hand
      from (
        select e.item_id, sum(e.actual_remaining)::numeric as qty
          from public.inventory_count_entries e
         where e.count_id = p_count_id
           and e.actual_remaining is not null
         group by e.item_id
      ) ce
      join public.inventory_items ii
        on ii.id       = ce.item_id
       and ii.store_id = p_store_id
     where exists (
       select 1 from public.item_vendors iv
        where iv.item_id = ii.id
     )
  ),
  -- (d) Per-day usage rate — identical to the reorder runner's
  -- pos_daily_per_item (trailing 7d window ÷ 7). Items not in any recipe
  -- yield no row → degrade to 0 below.
  pos_daily_per_item as (
    select
      ii.id                                                  as item_id,
      sum(pii.qty_sold::numeric * ari.qty)::numeric / 7.0    as qty_per_day
      from public.pos_imports pi
      join public.pos_import_items pii on pii.import_id = pi.id
      join all_ri ari                  on ari.recipe_id = pii.recipe_id
      join public.inventory_items ii   on ii.catalog_id = ari.catalog_id
                                      and ii.store_id   = p_store_id
     where pi.store_id    = p_store_id
       and pi.import_date >  (v_as_of_date - 7)
       and pi.import_date <= v_as_of_date
       and pii.recipe_id is not null
       and pii.recipe_mapped = true
     group by ii.id
  ),
  -- (e) Per-vendor next-delivery offset — copied verbatim from the
  -- reorder runner's vendor_delivery_offsets, EXCEPT the existence filter
  -- joins item_vendors (a vendor is in scope iff it is LINKED to a store
  -- item, matching the reorder rewrite's (4i)). Same DOW/cutoff math.
  vendor_delivery_offsets as (
    select
      v.id            as vendor_id,
      os.days_offset  as days_offset
      from public.vendors v
      cross join lateral (
        select min(per_day.distance) as days_offset
          from (
            select
              case
                when per_dow.dow is null then null
                when per_dow.dow = v_today_dow_num then
                  case
                    when v.order_cutoff_time is not null
                     and v_today_time > v.order_cutoff_time::time
                    then 7
                    else 0
                  end
                else
                  ((per_dow.dow - v_today_dow_num + 7) % 7)
              end as distance
              from (
                select distinct
                  case lower(os2.delivery_day)
                    when 'sunday'    then 0
                    when 'monday'    then 1
                    when 'tuesday'   then 2
                    when 'wednesday' then 3
                    when 'thursday'  then 4
                    when 'friday'    then 5
                    when 'saturday'  then 6
                    else null
                  end as dow
                  from public.order_schedule os2
                 where os2.store_id  = p_store_id
                   and os2.vendor_id = v.id
                   and os2.delivery_day is not null
              ) per_dow
             where per_dow.dow is not null
          ) per_day
      ) os
     where exists (
       select 1
         from public.inventory_items ii
         join public.item_vendors iv on iv.item_id = ii.id
        where ii.store_id  = p_store_id
          and iv.vendor_id = v.id
     )
  ),
  -- (f) Per-vendor next_delivery_date (A5 fallback to 7 days, same as the
  -- reorder runner's vendor_delivery).
  vendor_delivery as (
    select
      vdo.vendor_id,
      v_as_of_date + coalesce(vdo.days_offset, 7) as next_delivery_date
      from vendor_delivery_offsets vdo
  ),
  -- (g) NEAREST next-delivery across the item's vendors (OQ-4). MIN of
  -- the per-vendor next_delivery_date over the item's links.
  item_next_delivery as (
    select
      iv.item_id,
      min(vd.next_delivery_date) as next_delivery_date
      from public.item_vendors iv
      join public.inventory_items ii on ii.id = iv.item_id
      join vendor_delivery vd        on vd.vendor_id = iv.vendor_id
     where ii.store_id = p_store_id
     group by iv.item_id
  ),
  -- (g2) [D4] The vendor behind the item's nearest delivery: the linked
  -- vendor whose next_delivery_date is the item's minimum, tie-broken by
  -- vendors.name asc (then id, for determinism). schedule_known is true
  -- iff ANY of the item's vendors has a usable delivery_day for this store
  -- (spec 105's definition: days_offset is not null).
  item_next_vendor as (
    select distinct on (iv.item_id)
      iv.item_id,
      v.id   as next_vendor_id,
      v.name as next_vendor_name
      from public.item_vendors iv
      join public.inventory_items ii on ii.id = iv.item_id
      join vendor_delivery vd        on vd.vendor_id = iv.vendor_id
      join public.vendors v          on v.id = iv.vendor_id
     where ii.store_id = p_store_id
     order by iv.item_id, vd.next_delivery_date asc, v.name asc, v.id asc
  ),
  item_schedule_known as (
    select
      iv.item_id,
      bool_or(vdo.days_offset is not null) as schedule_known
      from public.item_vendors iv
      join public.inventory_items ii      on ii.id = iv.item_id
      join vendor_delivery_offsets vdo    on vdo.vendor_id = iv.vendor_id
     where ii.store_id = p_store_id
     group by iv.item_id
  ),
  -- (h) Assemble per-item rows. days_until / projected_on_hand /
  -- low_stock per the contract. next_delivery_date may be NULL only if a
  -- linked vendor produced no delivery row, which cannot happen here
  -- (vendor_delivery always emits a row per linked vendor via the A5
  -- fallback) — but coalesce days_until to NULL-safe just in case.
  rows_out as (
    select
      ioh.item_id,
      ci.name                                            as item_name,
      coalesce(ci.unit, '')                              as unit,
      ioh.on_hand,
      ind.next_delivery_date,
      (ind.next_delivery_date - v_as_of_date)            as days_until,
      coalesce(pos.qty_per_day, 0)::numeric              as usage_per_day,
      (ioh.on_hand
        - coalesce(pos.qty_per_day, 0)::numeric
          * greatest(0, (ind.next_delivery_date - v_as_of_date)))::numeric
                                                         as projected_on_hand,
      case
        when coalesce(pos.qty_per_day, 0) > 0 then
          (ioh.on_hand
            - pos.qty_per_day
              * greatest(0, (ind.next_delivery_date - v_as_of_date))) < 0
        else ioh.on_hand <= 0
      end                                                as low_stock,
      -- [D4] additions
      ioh.par_level,
      inv.next_vendor_id,
      inv.next_vendor_name,
      coalesce(isk.schedule_known, false)                as schedule_known
      from item_on_hand ioh
      join public.catalog_ingredients ci on ci.id = ioh.catalog_id
      join item_next_delivery ind        on ind.item_id = ioh.item_id
      left join pos_daily_per_item pos    on pos.item_id = ioh.item_id
      left join item_next_vendor inv      on inv.item_id = ioh.item_id
      left join item_schedule_known isk   on isk.item_id = ioh.item_id
  )
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'item_id',            ro.item_id,
      'item_name',          ro.item_name,
      'unit',               ro.unit,
      'on_hand',            ro.on_hand,
      'next_delivery_date', to_char(ro.next_delivery_date, 'YYYY-MM-DD'),
      'days_until',         ro.days_until,
      'usage_per_day',      ro.usage_per_day,
      'projected_on_hand',  ro.projected_on_hand,
      'low_stock',          ro.low_stock,
      -- [D4] additions
      'par_level',          ro.par_level,
      'next_vendor_id',     ro.next_vendor_id,
      'next_vendor_name',   ro.next_vendor_name,
      'schedule_known',     ro.schedule_known
    )
    order by ro.low_stock desc, ro.item_name asc
  ), '[]'::jsonb) into v_items
    from rows_out ro;

  return jsonb_build_object(
    'count_id',   p_count_id,                              -- [D4]
    'as_of_date', to_char(v_as_of_date, 'YYYY-MM-DD'),
    'items',      coalesce(v_items, '[]'::jsonb)
  );
end;
$$;

revoke all     on function public.report_weekly_count_lowstock(uuid, uuid) from public, anon;
grant  execute on function public.report_weekly_count_lowstock(uuid, uuid) to authenticated;

comment on function public.report_weekly_count_lowstock(uuid, uuid) is
  'spec 212 D-3: sibling of report_weekly_lowstock fed the COUNTED on-hand of one weekly count. Per counted store item with >=1 vendor link: on_hand (this count), par_level, nearest next_delivery_date and its vendor (next_vendor_id / next_vendor_name, tie-break vendor name), days_until, usage_per_day (trailing-7d / 7), projected_on_hand, low_stock, schedule_known. As-of = the count''s America/New_York local date and its counted_at instant, not now(). Body copied verbatim from report_weekly_lowstock with four documented deltas; a future edit there MUST mirror here. Read-only. security invoker; auth_can_see_store gate (42501); 22023 for a count that is not a weekly count of the store. GRANTed to authenticated, REVOKEd from anon/public.';
