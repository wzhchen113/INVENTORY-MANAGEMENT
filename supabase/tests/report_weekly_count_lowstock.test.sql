-- supabase/tests/report_weekly_count_lowstock.test.sql
--
-- Spec 212 D-3 / D-11 / AC-P1-6..9 — pgTAP coverage for
-- public.report_weekly_count_lowstock
-- (supabase/migrations/20261201120000_weekly_count_summary.sql), the sibling
-- of report_weekly_lowstock fed a weekly count's COUNTED on-hand.
-- report_weekly_lowstock itself is untouched; its own suite
-- (report_weekly_lowstock.test.sql) runs unedited.
--
-- Store L — one weekly count LC on Friday 2026-11-27 15:00Z (10:00 New York).
-- Vendors (order_cutoff_time NULL for all four — parity precondition):
--   Alpha    delivers Monday   → 3 days (2026-11-30)
--   Bravo    delivers Monday   → 3 days (ties Alpha)
--   Charlie  delivers Saturday → 1 day  (2026-11-28)
--   Delta    no order_schedule → A5 fallback 7 days, schedule_known false
-- Items (counted qty = current_stock for the counted ones — parity
-- precondition; no EOD exists for store L):
--   LOW       Alpha+Bravo, counted 5,  par 20, usage 70/7 = 10/day → low
--   OK        Bravo+Charlie, counted 100, par 10, no usage          → not low
--   ZERO      Delta, counted 0, par 5, no usage                     → low (fallback)
--   NOLINK    no vendor link, counted 3                             → absent
--   UNCOUNTED Alpha, not in the count                               → absent
--   NULLROW   Alpha, entry with NULL actual_remaining               → absent
-- Store M — the as-of-instant anchor: vendor Echo delivers every day with
-- order_cutoff_time 12:00; count M1 at 15:00Z (after the cutoff) and M2 at
-- 10:00Z (before it). Kept out of store L so the parity arm keeps its
-- cutoff-NULL precondition.
--
--   Grants / shape (1-2)    anon denied, authenticated granted; STABLE + INVOKER.
--   Gates (3-5)             non-member → 42501; another store's count → 22023;
--                           a spot count → 22023.
--   Parity (6-7)            the D-3 drift guard: every sibling row matches
--                           report_weekly_lowstock(L, {as_of_date: 2026-11-27})
--                           on on_hand, next_delivery_date, days_until,
--                           usage_per_day, projected_on_hand and low_stock.
--   Envelope (8)            count_id echoed; as_of_date = the count's local
--                           date, not today.
--   Rows (9-10)             only counted, vendor-linked items (LOW, OK, ZERO);
--                           on_hand is the counted qty.
--   Low rule (11)           LOW and ZERO low_stock, OK not (AC-P1-6 on the
--                           counted on-hand).
--   D4 additions (12-15)    par_level cross-check; next vendor = Alpha on a
--                           Monday tie (name asc); next vendor = Charlie when
--                           nearer; schedule_known true / false.
--   Instant anchor (16-17)  cutoff compared to the COUNT's counted_at, not
--                           now(): M1 (after cutoff) → 1 day, M2 → 0 days.
--   Read-only (18)          current_stock across store L unchanged.
--
-- RPC calls run under the seed admin JWT (brand admin, sees L and M by
-- brand). No `set role anon` (spec 067). Hermetic: begin; … rollback;.

begin;
create extension if not exists pgtap;

select plan(18);

-- ─── Grants / shape ────────────────────────────────────────────
select ok(
  not has_function_privilege('anon', 'public.report_weekly_count_lowstock(uuid, uuid)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.report_weekly_count_lowstock(uuid, uuid)', 'EXECUTE'),
  '(1) anon lacks EXECUTE; authenticated holds it'
);

select is(
  (select p.provolatile::text || case when p.prosecdef then 'D' else 'I' end
     from pg_proc p
    where p.oid = 'public.report_weekly_count_lowstock(uuid, uuid)'::regprocedure),
  'sI',
  '(2) report_weekly_count_lowstock is STABLE + SECURITY INVOKER'
);

-- ─── Fixtures (postgres role) ──────────────────────────────────
insert into public.stores (id, name, address, status, brand_id) values
  ('21230000-0000-0000-0000-00000000000a', 'Spec212 Lowstock L', '1 L St', 'active', '2a000000-0000-0000-0000-000000000001'),
  ('21230000-0000-0000-0000-00000000000b', 'Spec212 Lowstock M', '2 M St', 'active', '2a000000-0000-0000-0000-000000000001');

insert into public.vendors (id, name, brand_id, order_cutoff_time) values
  ('2123e000-0000-0000-0000-00000000000a', 'Spec212 LS Alpha',   '2a000000-0000-0000-0000-000000000001', null),
  ('2123e000-0000-0000-0000-00000000000b', 'Spec212 LS Bravo',   '2a000000-0000-0000-0000-000000000001', null),
  ('2123e000-0000-0000-0000-00000000000c', 'Spec212 LS Charlie', '2a000000-0000-0000-0000-000000000001', null),
  ('2123e000-0000-0000-0000-00000000000d', 'Spec212 LS Delta',   '2a000000-0000-0000-0000-000000000001', null),
  ('2123e000-0000-0000-0000-00000000000e', 'Spec212 LS Echo',    '2a000000-0000-0000-0000-000000000001', '12:00');

insert into public.order_schedule (store_id, day_of_week, vendor_id, vendor_name, delivery_day) values
  ('21230000-0000-0000-0000-00000000000a', 'thursday', '2123e000-0000-0000-0000-00000000000a', 'Spec212 LS Alpha',   'monday'),
  ('21230000-0000-0000-0000-00000000000a', 'thursday', '2123e000-0000-0000-0000-00000000000b', 'Spec212 LS Bravo',   'monday'),
  ('21230000-0000-0000-0000-00000000000a', 'thursday', '2123e000-0000-0000-0000-00000000000c', 'Spec212 LS Charlie', 'saturday');

insert into public.order_schedule (store_id, day_of_week, vendor_id, vendor_name, delivery_day)
select '21230000-0000-0000-0000-00000000000b', d, '2123e000-0000-0000-0000-00000000000e', 'Spec212 LS Echo', d
  from unnest(array['sunday','monday','tuesday','wednesday','thursday','friday','saturday']) d;

insert into public.catalog_ingredients (id, brand_id, name, unit) values
  ('2123c000-0000-0000-0000-000000000001', '2a000000-0000-0000-0000-000000000001', 'Spec212 LS Low',       'ea'),
  ('2123c000-0000-0000-0000-000000000002', '2a000000-0000-0000-0000-000000000001', 'Spec212 LS Ok',        'ea'),
  ('2123c000-0000-0000-0000-000000000003', '2a000000-0000-0000-0000-000000000001', 'Spec212 LS Zero',      'ea'),
  ('2123c000-0000-0000-0000-000000000004', '2a000000-0000-0000-0000-000000000001', 'Spec212 LS NoLink',    'ea'),
  ('2123c000-0000-0000-0000-000000000005', '2a000000-0000-0000-0000-000000000001', 'Spec212 LS Uncounted', 'ea'),
  ('2123c000-0000-0000-0000-000000000006', '2a000000-0000-0000-0000-000000000001', 'Spec212 LS NullRow',   'ea'),
  ('2123c000-0000-0000-0000-000000000007', '2a000000-0000-0000-0000-000000000001', 'Spec212 LS Cut',       'ea');

insert into public.inventory_items (id, store_id, catalog_id, cost_per_unit, current_stock, par_level, usage_per_portion) values
  ('2123a000-0000-0000-0000-000000000001', '21230000-0000-0000-0000-00000000000a', '2123c000-0000-0000-0000-000000000001', 1, 5,   20, 0),
  ('2123a000-0000-0000-0000-000000000002', '21230000-0000-0000-0000-00000000000a', '2123c000-0000-0000-0000-000000000002', 1, 100, 10, 0),
  ('2123a000-0000-0000-0000-000000000003', '21230000-0000-0000-0000-00000000000a', '2123c000-0000-0000-0000-000000000003', 1, 0,   5,  0),
  ('2123a000-0000-0000-0000-000000000004', '21230000-0000-0000-0000-00000000000a', '2123c000-0000-0000-0000-000000000004', 1, 3,   0,  0),
  ('2123a000-0000-0000-0000-000000000005', '21230000-0000-0000-0000-00000000000a', '2123c000-0000-0000-0000-000000000005', 1, 2,   4,  0),
  ('2123a000-0000-0000-0000-000000000006', '21230000-0000-0000-0000-00000000000a', '2123c000-0000-0000-0000-000000000006', 1, 6,   4,  0),
  ('2123a000-0000-0000-0000-000000000007', '21230000-0000-0000-0000-00000000000b', '2123c000-0000-0000-0000-000000000007', 1, 1,   0,  0);

insert into public.item_vendors (item_id, vendor_id, cost_per_unit, case_price, is_primary) values
  ('2123a000-0000-0000-0000-000000000001', '2123e000-0000-0000-0000-00000000000b', 1, 1, true),
  ('2123a000-0000-0000-0000-000000000001', '2123e000-0000-0000-0000-00000000000a', 1, 1, false),
  ('2123a000-0000-0000-0000-000000000002', '2123e000-0000-0000-0000-00000000000b', 1, 1, true),
  ('2123a000-0000-0000-0000-000000000002', '2123e000-0000-0000-0000-00000000000c', 1, 1, false),
  ('2123a000-0000-0000-0000-000000000003', '2123e000-0000-0000-0000-00000000000d', 1, 1, true),
  ('2123a000-0000-0000-0000-000000000005', '2123e000-0000-0000-0000-00000000000a', 1, 1, true),
  ('2123a000-0000-0000-0000-000000000006', '2123e000-0000-0000-0000-00000000000a', 1, 1, true),
  ('2123a000-0000-0000-0000-000000000007', '2123e000-0000-0000-0000-00000000000e', 1, 1, true);

-- Usage for LOW only: 70 portions sold on the count date, 1 ea per portion
-- → pos_daily_per_item = 70 / 7 = 10 per day.
insert into public.recipes (id, brand_id, menu_item, sell_price)
  values ('2123d000-0000-0000-0000-000000000001', '2a000000-0000-0000-0000-000000000001', 'Spec212 LS Menu', 0);
insert into public.recipe_ingredients (recipe_id, catalog_id, quantity, unit)
  values ('2123d000-0000-0000-0000-000000000001', '2123c000-0000-0000-0000-000000000001', 1, 'ea');
insert into public.pos_imports (id, store_id, filename, import_date)
  values ('2123f000-0000-0000-0000-000000000001', '21230000-0000-0000-0000-00000000000a', 'spec-212-ls.csv', '2026-11-27');
insert into public.pos_import_items (import_id, menu_item, qty_sold, recipe_id, recipe_mapped)
  values ('2123f000-0000-0000-0000-000000000001', 'Spec212 LS Menu', 70, '2123d000-0000-0000-0000-000000000001', true);

insert into public.inventory_counts (id, store_id, counted_at, kind, status) values
  ('2123b000-0000-0000-0000-0000000000a1', '21230000-0000-0000-0000-00000000000a', '2026-11-27 15:00:00+00', 'weekly', 'submitted'),
  ('2123b000-0000-0000-0000-0000000000f1', '21230000-0000-0000-0000-00000000000a', '2026-11-26 15:00:00+00', 'spot',   'submitted'),
  ('2123b000-0000-0000-0000-0000000000b1', '21230000-0000-0000-0000-00000000000b', '2026-11-27 15:00:00+00', 'weekly', 'submitted'),
  ('2123b000-0000-0000-0000-0000000000b2', '21230000-0000-0000-0000-00000000000b', '2026-11-20 10:00:00+00', 'weekly', 'submitted');

insert into public.inventory_count_entries (count_id, item_id, actual_remaining) values
  ('2123b000-0000-0000-0000-0000000000a1', '2123a000-0000-0000-0000-000000000001', 5),
  ('2123b000-0000-0000-0000-0000000000a1', '2123a000-0000-0000-0000-000000000002', 100),
  ('2123b000-0000-0000-0000-0000000000a1', '2123a000-0000-0000-0000-000000000003', 0),
  ('2123b000-0000-0000-0000-0000000000a1', '2123a000-0000-0000-0000-000000000004', 3),
  ('2123b000-0000-0000-0000-0000000000a1', '2123a000-0000-0000-0000-000000000006', null),
  ('2123b000-0000-0000-0000-0000000000f1', '2123a000-0000-0000-0000-000000000005', 1),
  ('2123b000-0000-0000-0000-0000000000b1', '2123a000-0000-0000-0000-000000000007', 1),
  ('2123b000-0000-0000-0000-0000000000b2', '2123a000-0000-0000-0000-000000000007', 1);

create temp table _stock_before on commit drop as
select md5(string_agg(id::text || ':' || coalesce(current_stock::text, 'null'), ',' order by id)) as h
  from public.inventory_items
 where store_id = '21230000-0000-0000-0000-00000000000a';

-- ─── Gate: non-member (manager@local.test has no grant on L) ───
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

select throws_ok(
  $q$select public.report_weekly_count_lowstock('21230000-0000-0000-0000-00000000000a'::uuid,
                                                '2123b000-0000-0000-0000-0000000000a1'::uuid)$q$,
  '42501',
  null,
  '(3) non-member refused by the auth_can_see_store gate (42501)'
);

-- ─── Switch to the brand admin JWT ─────────────────────────────
select set_config(
  'request.jwt.claims',
  jsonb_build_object(
    'sub',          '11111111-1111-1111-1111-111111111111',
    'role',         'authenticated',
    'app_metadata', jsonb_build_object('role', 'admin')
  )::text,
  true
);

select throws_ok(
  $q$select public.report_weekly_count_lowstock('21230000-0000-0000-0000-00000000000a'::uuid,
                                                '2123b000-0000-0000-0000-0000000000b1'::uuid)$q$,
  '22023',
  null,
  '(4) another store''s weekly count → 22023'
);

select throws_ok(
  $q$select public.report_weekly_count_lowstock('21230000-0000-0000-0000-00000000000a'::uuid,
                                                '2123b000-0000-0000-0000-0000000000f1'::uuid)$q$,
  '22023',
  null,
  '(5) a spot count → 22023'
);

create temp table _sib on commit drop as
select public.report_weekly_count_lowstock('21230000-0000-0000-0000-00000000000a'::uuid,
                                           '2123b000-0000-0000-0000-0000000000a1'::uuid) as env;

create temp table _orig on commit drop as
select public.report_weekly_lowstock('21230000-0000-0000-0000-00000000000a'::uuid,
                                     '{"as_of_date": "2026-11-27"}'::jsonb) as env;

create temp table _s on commit drop as
select x->>'item_id' as item_id, x from _sib, jsonb_array_elements(env->'items') x;

create temp table _o on commit drop as
select x->>'item_id' as item_id, x from _orig, jsonb_array_elements(env->'items') x;

-- ─── Parity (the D-3 drift guard) ──────────────────────────────
select is(
  (select count(*)::int
     from _s
     join _o using (item_id)
    where (_s.x->>'on_hand')::numeric           = (_o.x->>'on_hand')::numeric
      and (_s.x->>'next_delivery_date')         = (_o.x->>'next_delivery_date')
      and (_s.x->>'days_until')::int            = (_o.x->>'days_until')::int
      and (_s.x->>'usage_per_day')::numeric     = (_o.x->>'usage_per_day')::numeric
      and (_s.x->>'projected_on_hand')::numeric = (_o.x->>'projected_on_hand')::numeric
      and (_s.x->>'low_stock')::boolean         = (_o.x->>'low_stock')::boolean),
  3,
  '(6) parity: all 3 sibling rows equal report_weekly_lowstock on on_hand, next_delivery_date, days_until, usage_per_day, projected_on_hand, low_stock'
);

select is(
  (select count(*)::int from _s),
  3,
  '(7) parity denominator: the sibling returned exactly 3 rows (no row escaped the comparison)'
);

-- ─── Envelope ──────────────────────────────────────────────────
select is(
  (select (env->>'count_id') || '|' || (env->>'as_of_date') from _sib),
  '2123b000-0000-0000-0000-0000000000a1|2026-11-27',
  '(8) envelope echoes count_id; as_of_date is the count''s local date, not today'
);

-- ─── Rows ──────────────────────────────────────────────────────
select is(
  (select string_agg(item_id, ',' order by item_id) from _s),
  '2123a000-0000-0000-0000-000000000001,2123a000-0000-0000-0000-000000000002,2123a000-0000-0000-0000-000000000003',
  '(9) only counted, vendor-linked items: LOW, OK, ZERO (no NOLINK, UNCOUNTED or NULL-qty row)'
);

select is(
  (select string_agg(trim_scale((x->>'on_hand')::numeric)::text, ',' order by item_id) from _s),
  '5,100,0',
  '(10) on_hand is the counted qty'
);

-- ─── Low rule on the counted on-hand ───────────────────────────
select is(
  (select string_agg(x->>'low_stock', ',' order by item_id) from _s),
  'true,false,true',
  '(11) LOW (5 − 10×3 < 0) and ZERO (0, no usage) are low; OK is not'
);

-- ─── D4 additions ──────────────────────────────────────────────
select is(
  (select trim_scale((x->>'par_level')::numeric) from _s where item_id = '2123a000-0000-0000-0000-000000000001'),
  20::numeric,
  '(12) par_level cross-check: LOW carries its inventory par (20)'
);

select is(
  (select (x->>'next_vendor_id') || '|' || (x->>'next_vendor_name') || '|' || (x->>'next_delivery_date')
     from _s where item_id = '2123a000-0000-0000-0000-000000000001'),
  '2123e000-0000-0000-0000-00000000000a|Spec212 LS Alpha|2026-11-30',
  '(13) Monday tie between Alpha and Bravo → next vendor Alpha (vendors.name asc)'
);

select is(
  (select (x->>'next_vendor_name') || '|' || (x->>'days_until')
     from _s where item_id = '2123a000-0000-0000-0000-000000000002'),
  'Spec212 LS Charlie|1',
  '(14) the nearer vendor wins: OK → Charlie (Saturday, 1 day) over Bravo (Monday)'
);

select is(
  (select string_agg(x->>'schedule_known', ',' order by item_id) from _s),
  'true,true,false',
  '(15) schedule_known: true for LOW / OK, false for ZERO (Delta has no order_schedule → 7-day fallback)'
);

-- ─── As-of instant anchor ──────────────────────────────────────
select is(
  (select (x->>'days_until')::int
     from jsonb_array_elements(
            public.report_weekly_count_lowstock('21230000-0000-0000-0000-00000000000b'::uuid,
                                                '2123b000-0000-0000-0000-0000000000b1'::uuid)->'items') x),
  1,
  '(16) count at 15:00Z with a 12:00 cutoff: today''s delivery is past cutoff → next day (1)'
);

select is(
  (select (e->>'as_of_date') || '|' || (e->'items'->0->>'days_until')
     from (select public.report_weekly_count_lowstock('21230000-0000-0000-0000-00000000000b'::uuid,
                                                      '2123b000-0000-0000-0000-0000000000b2'::uuid) as e) s),
  '2026-11-20|0',
  '(17) count at 10:00Z before the 12:00 cutoff: as_of 2026-11-20, delivery today (0) — anchored on counted_at, not now()'
);

-- ─── Read-only ─────────────────────────────────────────────────
reset role;

select is(
  (select md5(string_agg(id::text || ':' || coalesce(current_stock::text, 'null'), ',' order by id))
     from public.inventory_items
    where store_id = '21230000-0000-0000-0000-00000000000a'),
  (select h from _stock_before),
  '(18) inventory_items.current_stock across the store is unchanged (AC-A4)'
);

select * from finish();
rollback;
