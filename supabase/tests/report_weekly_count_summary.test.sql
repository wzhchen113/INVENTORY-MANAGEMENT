-- supabase/tests/report_weekly_count_summary.test.sql
--
-- Spec 212 D-2 / D-11 / AC-G — pgTAP coverage for
-- public.report_weekly_count_summary
-- (supabase/migrations/20261201120000_weekly_count_summary.sql).
--
-- Fixture sizing follows the D-12 prod facts: store K is the Kenyon shape
-- (3 weekly counts, 2026-11-13 / 11-20 / 11-27), store T the Towson shape
-- (1 weekly count), store Z has no weekly count (a spot count only).
--
-- Store K items (qty per count K1 / K2 / K3):
--   STEADY   4 / 4 / 4         → streak 3, prev_qty 4
--   CHANGED  10 / 6 / 6        → streak 2 (breaks on a changed qty at depth 2)
--   GAP      5 / — / 5         → streak 1 (breaks on an absent entry), prev_qty NULL
--   DUP      — / 5 / 2+3       → two K3 rows summed to 5; cases 1+NULL = 1,
--                                each NULL+NULL = NULL; streak 2
--   NULLROW  — / 7 / (NULL)    → K3 row has actual_remaining NULL → not
--                                counted → previous_only (qty 7)
--   PREVONLY — / 9 / —         → previous_only (qty 9)
-- A spot count dated after K3 (with an entry) must be ignored everywhere.
--
--   Grants / shape (1-2)   anon denied, authenticated granted; STABLE + INVOKER.
--   Gates (3-5)            non-member → 42501; another store's count → 22023;
--                          a spot count id → 22023.
--   Resolution (6-11)      null id → latest weekly (K3, not the later spot
--                          count); previous K2; window 11-20 → 11-27, 7 days;
--                          chain_depth 3; picker = 3 weekly counts newest
--                          first; explicit K2 → previous K1, chain_depth 2.
--   Entries (12-19)        DUP summed; DUP cases/each NULL handling; NULLROW
--                          not an entry; STEADY streak 3 + prev 4; CHANGED
--                          streak 2; GAP streak 1 + prev_qty NULL; spot
--                          count's item absent; entry count 4.
--   previous_only (20)     exactly NULLROW (7) and PREVONLY (9).
--   First count (21-22)    Towson shape: previous / window NULL, chain_depth 1,
--                          every prev_qty NULL.
--   No counts (23)         store Z → empty envelope (count NULL, [] arrays,
--                          chain_depth 0), not an error.
--   Read-only (24)         current_stock across store K byte-equal before
--                          and after (AC-A4).
--
-- All RPC calls run under the manager@local.test JWT (role 'user', a store
-- K member) — the staff-tier caller, so RLS on every joined table applies.
-- No `set role anon` (spec 067). Hermetic: begin; … rollback;.

begin;
create extension if not exists pgtap;

select plan(24);

-- ─── Grants / shape ────────────────────────────────────────────
select ok(
  not has_function_privilege('anon', 'public.report_weekly_count_summary(uuid, uuid)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.report_weekly_count_summary(uuid, uuid)', 'EXECUTE'),
  '(1) anon lacks EXECUTE; authenticated holds it'
);

select is(
  (select p.provolatile::text || case when p.prosecdef then 'D' else 'I' end
     from pg_proc p
    where p.oid = 'public.report_weekly_count_summary(uuid, uuid)'::regprocedure),
  'sI',
  '(2) report_weekly_count_summary is STABLE + SECURITY INVOKER'
);

-- ─── Fixtures (postgres role) ──────────────────────────────────
insert into public.stores (id, name, address, status, brand_id) values
  ('21220000-0000-0000-0000-00000000000a', 'Spec212 Summary K (Kenyon shape)', '1 K St', 'active', '2a000000-0000-0000-0000-000000000001'),
  ('21220000-0000-0000-0000-00000000000b', 'Spec212 Summary T (Towson shape)', '2 T St', 'active', '2a000000-0000-0000-0000-000000000001'),
  ('21220000-0000-0000-0000-00000000000c', 'Spec212 Summary Z (no weekly)',    '3 Z St', 'active', '2a000000-0000-0000-0000-000000000001');

-- The manager is a member of K, T and Z. The non-member gate uses the seed
-- store Charles (the manager has no user_stores grant there).
insert into public.user_stores (user_id, store_id) values
  ('22222222-2222-2222-2222-222222222222', '21220000-0000-0000-0000-00000000000a'),
  ('22222222-2222-2222-2222-222222222222', '21220000-0000-0000-0000-00000000000b'),
  ('22222222-2222-2222-2222-222222222222', '21220000-0000-0000-0000-00000000000c');

insert into public.catalog_ingredients (id, brand_id, name, unit) values
  ('2122c000-0000-0000-0000-000000000001', '2a000000-0000-0000-0000-000000000001', 'Spec212 S1 Steady',   'ea'),
  ('2122c000-0000-0000-0000-000000000002', '2a000000-0000-0000-0000-000000000001', 'Spec212 S2 Changed',  'ea'),
  ('2122c000-0000-0000-0000-000000000003', '2a000000-0000-0000-0000-000000000001', 'Spec212 S3 Gap',      'ea'),
  ('2122c000-0000-0000-0000-000000000004', '2a000000-0000-0000-0000-000000000001', 'Spec212 S4 Dup',      'ea'),
  ('2122c000-0000-0000-0000-000000000005', '2a000000-0000-0000-0000-000000000001', 'Spec212 S5 NullRow',  'ea'),
  ('2122c000-0000-0000-0000-000000000006', '2a000000-0000-0000-0000-000000000001', 'Spec212 S6 PrevOnly', 'ea'),
  ('2122c000-0000-0000-0000-000000000007', '2a000000-0000-0000-0000-000000000001', 'Spec212 S7 SpotOnly', 'ea'),
  ('2122c000-0000-0000-0000-000000000008', '2a000000-0000-0000-0000-000000000001', 'Spec212 S8 Towson',   'ea');

insert into public.inventory_items (id, store_id, catalog_id, cost_per_unit, current_stock, par_level, usage_per_portion) values
  ('2122a000-0000-0000-0000-000000000001', '21220000-0000-0000-0000-00000000000a', '2122c000-0000-0000-0000-000000000001', 1, 11, 0, 0),
  ('2122a000-0000-0000-0000-000000000002', '21220000-0000-0000-0000-00000000000a', '2122c000-0000-0000-0000-000000000002', 1, 12, 0, 0),
  ('2122a000-0000-0000-0000-000000000003', '21220000-0000-0000-0000-00000000000a', '2122c000-0000-0000-0000-000000000003', 1, 13, 0, 0),
  ('2122a000-0000-0000-0000-000000000004', '21220000-0000-0000-0000-00000000000a', '2122c000-0000-0000-0000-000000000004', 1, 14, 0, 0),
  ('2122a000-0000-0000-0000-000000000005', '21220000-0000-0000-0000-00000000000a', '2122c000-0000-0000-0000-000000000005', 1, 15, 0, 0),
  ('2122a000-0000-0000-0000-000000000006', '21220000-0000-0000-0000-00000000000a', '2122c000-0000-0000-0000-000000000006', 1, 16, 0, 0),
  ('2122a000-0000-0000-0000-000000000007', '21220000-0000-0000-0000-00000000000a', '2122c000-0000-0000-0000-000000000007', 1, 17, 0, 0),
  ('2122a000-0000-0000-0000-000000000008', '21220000-0000-0000-0000-00000000000b', '2122c000-0000-0000-0000-000000000008', 1, 18, 0, 0);

insert into public.inventory_counts (id, store_id, counted_at, kind, status) values
  ('2122b000-0000-0000-0000-0000000000a1', '21220000-0000-0000-0000-00000000000a', '2026-11-13 15:00:00+00', 'weekly', 'submitted'),
  ('2122b000-0000-0000-0000-0000000000a2', '21220000-0000-0000-0000-00000000000a', '2026-11-20 15:00:00+00', 'weekly', 'submitted'),
  ('2122b000-0000-0000-0000-0000000000a3', '21220000-0000-0000-0000-00000000000a', '2026-11-27 15:00:00+00', 'weekly', 'submitted'),
  ('2122b000-0000-0000-0000-0000000000f1', '21220000-0000-0000-0000-00000000000a', '2026-11-28 15:00:00+00', 'spot',   'submitted'),
  ('2122b000-0000-0000-0000-0000000000b1', '21220000-0000-0000-0000-00000000000b', '2026-07-02 15:00:00+00', 'weekly', 'submitted'),
  ('2122b000-0000-0000-0000-0000000000c1', '21220000-0000-0000-0000-00000000000c', '2026-11-26 15:00:00+00', 'spot',   'submitted');

insert into public.inventory_count_entries (count_id, item_id, actual_remaining, actual_remaining_cases, actual_remaining_each) values
  -- K1
  ('2122b000-0000-0000-0000-0000000000a1', '2122a000-0000-0000-0000-000000000001', 4,  null, null),
  ('2122b000-0000-0000-0000-0000000000a1', '2122a000-0000-0000-0000-000000000002', 10, null, null),
  ('2122b000-0000-0000-0000-0000000000a1', '2122a000-0000-0000-0000-000000000003', 5,  null, null),
  -- K2
  ('2122b000-0000-0000-0000-0000000000a2', '2122a000-0000-0000-0000-000000000001', 4,  null, null),
  ('2122b000-0000-0000-0000-0000000000a2', '2122a000-0000-0000-0000-000000000002', 6,  null, null),
  ('2122b000-0000-0000-0000-0000000000a2', '2122a000-0000-0000-0000-000000000004', 5,  null, null),
  ('2122b000-0000-0000-0000-0000000000a2', '2122a000-0000-0000-0000-000000000005', 7,  null, null),
  ('2122b000-0000-0000-0000-0000000000a2', '2122a000-0000-0000-0000-000000000006', 9,  null, null),
  -- K3
  ('2122b000-0000-0000-0000-0000000000a3', '2122a000-0000-0000-0000-000000000001', 4,    null, null),
  ('2122b000-0000-0000-0000-0000000000a3', '2122a000-0000-0000-0000-000000000002', 6,    null, null),
  ('2122b000-0000-0000-0000-0000000000a3', '2122a000-0000-0000-0000-000000000003', 5,    null, null),
  ('2122b000-0000-0000-0000-0000000000a3', '2122a000-0000-0000-0000-000000000004', 2,    1,    null),
  ('2122b000-0000-0000-0000-0000000000a3', '2122a000-0000-0000-0000-000000000004', 3,    null, null),
  ('2122b000-0000-0000-0000-0000000000a3', '2122a000-0000-0000-0000-000000000005', null, 2,    null),
  -- Spot count after K3: must never surface in the weekly summary.
  ('2122b000-0000-0000-0000-0000000000f1', '2122a000-0000-0000-0000-000000000007', 99,   null, null),
  -- T1 (first weekly count of store T).
  ('2122b000-0000-0000-0000-0000000000b1', '2122a000-0000-0000-0000-000000000008', 3,    null, null);

create temp table _stock_before on commit drop as
select md5(string_agg(id::text || ':' || coalesce(current_stock::text, 'null'), ',' order by id)) as h
  from public.inventory_items
 where store_id = '21220000-0000-0000-0000-00000000000a';

-- ─── Switch to the store-member staff JWT ──────────────────────
set local role authenticated;
select set_config(
  'request.jwt.claims',
  jsonb_build_object(
    'sub',          '22222222-2222-2222-2222-222222222222',
    'role',         'authenticated',
    'app_metadata', jsonb_build_object('role', 'user')
  )::text,
  true
);

-- ─── Gates ─────────────────────────────────────────────────────
select throws_ok(
  $q$select public.report_weekly_count_summary('1ea549bb-8b50-4078-9301-479311d9fdec'::uuid, null)$q$,
  '42501',
  null,
  '(3) non-member store (Charles) refused by the auth_can_see_store gate (42501)'
);

select throws_ok(
  $q$select public.report_weekly_count_summary('21220000-0000-0000-0000-00000000000a'::uuid,
                                               '2122b000-0000-0000-0000-0000000000b1'::uuid)$q$,
  '22023',
  null,
  '(4) another store''s weekly count id → 22023'
);

select throws_ok(
  $q$select public.report_weekly_count_summary('21220000-0000-0000-0000-00000000000a'::uuid,
                                               '2122b000-0000-0000-0000-0000000000f1'::uuid)$q$,
  '22023',
  null,
  '(5) a non-weekly (spot) count id → 22023'
);

-- ─── Resolution: latest ────────────────────────────────────────
create temp table _k on commit drop as
select public.report_weekly_count_summary('21220000-0000-0000-0000-00000000000a'::uuid, null) as env;

select is(
  (select env->'count'->>'id' from _k),
  '2122b000-0000-0000-0000-0000000000a3',
  '(6) null count id → the latest WEEKLY count (K3), not the later spot count'
);

select is(
  (select env->'previous'->>'id' from _k),
  '2122b000-0000-0000-0000-0000000000a2',
  '(7) previous count = K2'
);

select is(
  (select env->'window' from _k),
  '{"start_exclusive": "2026-11-20", "end_inclusive": "2026-11-27", "days": 7}'::jsonb,
  '(8) window = (2026-11-20, 2026-11-27], 7 days'
);

select is(
  (select (env->>'chain_depth')::int from _k),
  3,
  '(9) chain_depth = 3 (K3, K2, K1)'
);

select is(
  (select string_agg(wc->>'id' || '@' || (wc->>'local_date'), ',' order by ord)
     from _k, jsonb_array_elements(env->'weekly_counts') with ordinality as t(wc, ord)),
  '2122b000-0000-0000-0000-0000000000a3@2026-11-27,'
  || '2122b000-0000-0000-0000-0000000000a2@2026-11-20,'
  || '2122b000-0000-0000-0000-0000000000a1@2026-11-13',
  '(10) picker lists the 3 weekly counts newest first with server local dates; the spot count is absent'
);

select is(
  (select (e->'previous'->>'id') || '|' || (e->>'chain_depth')
     from (select public.report_weekly_count_summary('21220000-0000-0000-0000-00000000000a'::uuid,
                                                     '2122b000-0000-0000-0000-0000000000a2'::uuid) as e) s),
  '2122b000-0000-0000-0000-0000000000a1|2',
  '(11) explicit count id K2 → previous K1, chain_depth 2'
);

-- ─── Entries ───────────────────────────────────────────────────
create temp table _e on commit drop as
select x->>'item_id' as item_id, x as entry
  from _k, jsonb_array_elements(env->'entries') x;

select is(
  (select (entry->>'qty')::numeric from _e where item_id = '2122a000-0000-0000-0000-000000000004'),
  5::numeric,
  '(12) duplicate entry rows for one item are summed (2 + 3 = 5)'
);

select is(
  (select trim_scale((entry->>'cases')::numeric) || '|' || coalesce(entry->>'each', 'null') from _e
    where item_id = '2122a000-0000-0000-0000-000000000004'),
  '1|null',
  '(13) cases = sum of non-null inputs (1); each = null when every input is null'
);

select is(
  (select count(*)::int from _e where item_id = '2122a000-0000-0000-0000-000000000005'),
  0,
  '(14) an entry row with NULL actual_remaining is not counted (NULLROW is not an entry)'
);

select is(
  (select (entry->>'unchanged_streak') || '|' || trim_scale((entry->>'prev_qty')::numeric) || '|' || (entry->>'item_name')
     from _e where item_id = '2122a000-0000-0000-0000-000000000001'),
  '3|4|Spec212 S1 Steady',
  '(15) STEADY: unchanged_streak 3, prev_qty 4, catalog item_name'
);

select is(
  (select (entry->>'unchanged_streak')::int from _e where item_id = '2122a000-0000-0000-0000-000000000002'),
  2,
  '(16) CHANGED: streak breaks on a different qty at depth 2 → 2'
);

select is(
  (select (entry->>'unchanged_streak') || '|' || jsonb_typeof(entry->'prev_qty')
     from _e where item_id = '2122a000-0000-0000-0000-000000000003'),
  '1|null',
  '(17) GAP: streak breaks on the absent K2 entry → 1; prev_qty is JSON null (not 0)'
);

select is(
  (select count(*)::int from _e where item_id = '2122a000-0000-0000-0000-000000000007'),
  0,
  '(18) the spot count''s item never appears in entries'
);

select is(
  (select count(*)::int from _e),
  4,
  '(19) entries = STEADY, CHANGED, GAP, DUP'
);

-- ─── previous_only ─────────────────────────────────────────────
select is(
  (select string_agg(p->>'item_id' || ':' || trim_scale((p->>'qty')::numeric), ',' order by p->>'item_name')
     from _k, jsonb_array_elements(env->'previous_only') p),
  '2122a000-0000-0000-0000-000000000005:7,2122a000-0000-0000-0000-000000000006:9',
  '(20) previous_only = NULLROW (7) and PREVONLY (9)'
);

-- ─── First count (Towson shape) ────────────────────────────────
create temp table _t on commit drop as
select public.report_weekly_count_summary('21220000-0000-0000-0000-00000000000b'::uuid, null) as env;

select is(
  (select jsonb_typeof(env->'previous') || '|' || jsonb_typeof(env->'window') || '|' || (env->>'chain_depth')
     from _t),
  'null|null|1',
  '(21) first weekly count: previous and window are null, chain_depth 1'
);

select is(
  (select count(*)::int from _t, jsonb_array_elements(env->'entries') x where jsonb_typeof(x->'prev_qty') = 'null'),
  1,
  '(22) first weekly count: its entry has prev_qty null'
);

-- ─── No weekly counts ──────────────────────────────────────────
select is(
  public.report_weekly_count_summary('21220000-0000-0000-0000-00000000000c'::uuid, null) - 'store_id',
  '{"weekly_counts": [], "count": null, "previous": null, "window": null,
    "chain_depth": 0, "entries": [], "previous_only": []}'::jsonb,
  '(23) a store with no weekly count (only a spot count) returns the empty envelope, not an error'
);

-- ─── Read-only ─────────────────────────────────────────────────
reset role;

select is(
  (select md5(string_agg(id::text || ':' || coalesce(current_stock::text, 'null'), ',' order by id))
     from public.inventory_items
    where store_id = '21220000-0000-0000-0000-00000000000a'),
  (select h from _stock_before),
  '(24) inventory_items.current_stock across the store is unchanged by the summary reads (AC-A4)'
);

select * from finish();
rollback;
