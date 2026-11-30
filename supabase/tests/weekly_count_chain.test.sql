-- supabase/tests/weekly_count_chain.test.sql
--
-- Spec 212 D-1 / D-11 — pgTAP coverage for public.weekly_count_chain
-- (supabase/migrations/20261201120000_weekly_count_summary.sql), the one
-- owner of the weekly-count window rule:
--
--   depth 0  = the count itself (zero rows unless kind='weekly' AND
--              status='submitted');
--   depth k  = earlier eligible weekly counts of the SAME store whose
--              America/New_York local date is STRICTLY earlier, one per
--              local date (latest by counted_at desc, id desc), newest first.
--
-- Fixture sizing follows the D-12 prod facts (Kenyon 3 weekly counts,
-- Towson 1, every other store 0): store A is the Kenyon shape (3 weekly
-- counts a week apart), store C is the Towson shape (1 count). Stores D and
-- E exist only to pin the same-day / tie-break and timezone edges, which
-- prod does not have today but the rule must still handle.
--
--   Structure (1-3)   exists; STABLE + SECURITY INVOKER; anon denied /
--                     authenticated granted (has_function_privilege, never
--                     `set role anon` — spec 067 segfault note).
--   Resolution (4-9)  A3 → A2 → A1; previous count of A2 is A1; the first
--                     count (A1) has only depth 0; Towson-shaped store C has
--                     only depth 0; other stores' counts ignored; non-weekly
--                     (spot) and draft weekly counts ignored.
--   Ineligible (10-11) a spot count id and a draft weekly id → zero rows.
--   Max depth (12)    p_max_depth = 1 → depth 0 + depth 1 only.
--   Same day (13-15)  a same-day pair both resolve the prior DATE's count;
--                     the later chain keeps ONE count per date, picking the
--                     latest by (counted_at desc, id desc) — identical
--                     counted_at falls to id desc.
--   Timezone (16-17)  two counts on the same UTC date but different New York
--                     dates chain to each other; local_date is the NY date.
--   Back-date (18-19) inserting a back-dated count B between A2 and A3
--                     re-derives A3's previous count to B, and A2 moves to
--                     depth 2 (windows are derived on read, never stored).
--   RLS (20-21)       INVOKER: a non-member JWT gets zero rows for store A;
--                     a brand admin JWT gets the full chain.
--
-- Timestamps are fixed literals (never now()). Hermetic: begin; … rollback;.

begin;
create extension if not exists pgtap;

select plan(21);

-- ─── Structure ─────────────────────────────────────────────────
select has_function(
  'public', 'weekly_count_chain', array['uuid', 'integer'],
  '(1) public.weekly_count_chain(uuid, int) exists'
);

select is(
  (select p.provolatile::text || case when p.prosecdef then 'D' else 'I' end
     from pg_proc p
    where p.oid = 'public.weekly_count_chain(uuid, int)'::regprocedure),
  'sI',
  '(2) weekly_count_chain is STABLE + SECURITY INVOKER'
);

select ok(
  not has_function_privilege('anon', 'public.weekly_count_chain(uuid, int)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.weekly_count_chain(uuid, int)', 'EXECUTE'),
  '(3) anon lacks EXECUTE; authenticated holds it'
);

-- ─── Fixtures (postgres role; RLS bypassed) ────────────────────
-- Stores in the SEED brand so the seed admin JWT sees them by brand.
insert into public.stores (id, name, address, status, brand_id) values
  ('21210000-0000-0000-0000-00000000000a', 'Spec212 Chain A (Kenyon shape)', '1 A St', 'active', '2a000000-0000-0000-0000-000000000001'),
  ('21210000-0000-0000-0000-00000000000b', 'Spec212 Chain B (other store)',  '2 B St', 'active', '2a000000-0000-0000-0000-000000000001'),
  ('21210000-0000-0000-0000-00000000000c', 'Spec212 Chain C (Towson shape)', '3 C St', 'active', '2a000000-0000-0000-0000-000000000001'),
  ('21210000-0000-0000-0000-00000000000d', 'Spec212 Chain D (same day)',     '4 D St', 'active', '2a000000-0000-0000-0000-000000000001'),
  ('21210000-0000-0000-0000-00000000000e', 'Spec212 Chain E (timezone)',     '5 E St', 'active', '2a000000-0000-0000-0000-000000000001');

insert into public.inventory_counts (id, store_id, counted_at, kind, status) values
  -- Store A: three weekly counts a week apart (15:00Z = 10:00 New York).
  ('2121a000-0000-0000-0000-0000000000a1', '21210000-0000-0000-0000-00000000000a', '2026-11-13 15:00:00+00', 'weekly', 'submitted'),
  ('2121a000-0000-0000-0000-0000000000a2', '21210000-0000-0000-0000-00000000000a', '2026-11-20 15:00:00+00', 'weekly', 'submitted'),
  ('2121a000-0000-0000-0000-0000000000a3', '21210000-0000-0000-0000-00000000000a', '2026-11-27 15:00:00+00', 'weekly', 'submitted'),
  -- Store A noise: a spot count and a DRAFT weekly count between A2 and A3.
  ('2121a000-0000-0000-0000-0000000000f1', '21210000-0000-0000-0000-00000000000a', '2026-11-24 15:00:00+00', 'spot',   'submitted'),
  ('2121a000-0000-0000-0000-0000000000f2', '21210000-0000-0000-0000-00000000000a', '2026-11-25 15:00:00+00', 'weekly', 'draft'),
  -- Store B: a weekly count between A2 and A3 (must not leak into A).
  ('2121b000-0000-0000-0000-0000000000b1', '21210000-0000-0000-0000-00000000000b', '2026-11-22 15:00:00+00', 'weekly', 'submitted'),
  -- Store C: one weekly count (Towson shape → first count).
  ('2121c000-0000-0000-0000-0000000000c1', '21210000-0000-0000-0000-00000000000c', '2026-07-02 15:00:00+00', 'weekly', 'submitted'),
  -- Store D: D1, then a same-day trio on 2026-11-17 (D2a earlier; D2b and
  -- D2c share counted_at, D2c has the greater id), then D3.
  ('2121d000-0000-0000-0000-0000000000d1', '21210000-0000-0000-0000-00000000000d', '2026-11-10 14:00:00+00', 'weekly', 'submitted'),
  ('2121d000-0000-0000-0000-0000000000a2', '21210000-0000-0000-0000-00000000000d', '2026-11-17 14:00:00+00', 'weekly', 'submitted'),
  ('2121d000-0000-0000-0000-0000000000b2', '21210000-0000-0000-0000-00000000000d', '2026-11-17 20:00:00+00', 'weekly', 'submitted'),
  ('2121d000-0000-0000-0000-0000000000c2', '21210000-0000-0000-0000-00000000000d', '2026-11-17 20:00:00+00', 'weekly', 'submitted'),
  ('2121d000-0000-0000-0000-0000000000d3', '21210000-0000-0000-0000-00000000000d', '2026-11-24 14:00:00+00', 'weekly', 'submitted'),
  -- Store E: same UTC date 2026-11-20, different New York dates.
  -- 04:30Z = 2026-11-19 23:30 EST; 15:00Z = 2026-11-20 10:00 EST.
  ('2121e000-0000-0000-0000-0000000000e1', '21210000-0000-0000-0000-00000000000e', '2026-11-20 04:30:00+00', 'weekly', 'submitted'),
  ('2121e000-0000-0000-0000-0000000000e2', '21210000-0000-0000-0000-00000000000e', '2026-11-20 15:00:00+00', 'weekly', 'submitted');

-- ─── Resolution ────────────────────────────────────────────────
select is(
  (select string_agg(ch.depth || ':' || ch.count_id || ':' || ch.local_date, ',' order by ch.depth)
     from public.weekly_count_chain('2121a000-0000-0000-0000-0000000000a3') ch),
  '0:2121a000-0000-0000-0000-0000000000a3:2026-11-27,'
  || '1:2121a000-0000-0000-0000-0000000000a2:2026-11-20,'
  || '2:2121a000-0000-0000-0000-0000000000a1:2026-11-13',
  '(4) A3 chain = A3 (depth 0) → A2 → A1, local dates in New York; spot, draft and store-B counts ignored'
);

select is(
  (select ch.count_id from public.weekly_count_chain('2121a000-0000-0000-0000-0000000000a2') ch where ch.depth = 1),
  '2121a000-0000-0000-0000-0000000000a1'::uuid,
  '(5) previous count of A2 is A1'
);

select is(
  (select count(*)::int from public.weekly_count_chain('2121a000-0000-0000-0000-0000000000a1')),
  1,
  '(6) the first weekly count (A1) has only depth 0 — no previous count'
);

select is(
  (select string_agg(ch.depth || ':' || ch.count_id, ',')
     from public.weekly_count_chain('2121c000-0000-0000-0000-0000000000c1') ch),
  '0:2121c000-0000-0000-0000-0000000000c1',
  '(7) Towson-shaped store with one weekly count: depth 0 only'
);

select ok(
  not exists (
    select 1 from public.weekly_count_chain('2121a000-0000-0000-0000-0000000000a3') ch
     where ch.count_id = '2121b000-0000-0000-0000-0000000000b1'
  ),
  '(8) another store''s weekly count (B1, dated inside A''s window) never enters A''s chain'
);

select ok(
  not exists (
    select 1 from public.weekly_count_chain('2121a000-0000-0000-0000-0000000000a3') ch
     where ch.count_id in ('2121a000-0000-0000-0000-0000000000f1', '2121a000-0000-0000-0000-0000000000f2')
  ),
  '(9) a spot count and a draft weekly count in the same store are not chain members'
);

-- ─── Ineligible input ──────────────────────────────────────────
select is(
  (select count(*)::int from public.weekly_count_chain('2121a000-0000-0000-0000-0000000000f1')),
  0,
  '(10) a spot count id returns zero rows'
);

select is(
  (select count(*)::int from public.weekly_count_chain('2121a000-0000-0000-0000-0000000000f2')),
  0,
  '(11) a draft weekly count id returns zero rows'
);

-- ─── Max depth ─────────────────────────────────────────────────
select is(
  (select string_agg(ch.depth || ':' || ch.count_id, ',' order by ch.depth)
     from public.weekly_count_chain('2121a000-0000-0000-0000-0000000000a3', 1) ch),
  '0:2121a000-0000-0000-0000-0000000000a3,1:2121a000-0000-0000-0000-0000000000a2',
  '(12) p_max_depth = 1 returns depth 0 and depth 1 only'
);

-- ─── Same day ──────────────────────────────────────────────────
select is(
  (select ch.count_id from public.weekly_count_chain('2121d000-0000-0000-0000-0000000000a2') ch where ch.depth = 1),
  '2121d000-0000-0000-0000-0000000000d1'::uuid,
  '(13) same-day pair, earlier submission (D2a): previous count is the prior DATE''s count D1'
);

select is(
  (select ch.count_id from public.weekly_count_chain('2121d000-0000-0000-0000-0000000000b2') ch where ch.depth = 1),
  '2121d000-0000-0000-0000-0000000000d1'::uuid,
  '(14) same-day pair, later submission (D2b): previous count is also D1, never its same-day sibling'
);

select is(
  (select string_agg(ch.depth || ':' || ch.count_id, ',' order by ch.depth)
     from public.weekly_count_chain('2121d000-0000-0000-0000-0000000000d3') ch),
  '0:2121d000-0000-0000-0000-0000000000d3,'
  || '1:2121d000-0000-0000-0000-0000000000c2,'
  || '2:2121d000-0000-0000-0000-0000000000d1',
  '(15) D3 chain keeps one count per date: 2026-11-17 resolves to D2c (latest counted_at, tie broken by id desc over D2b)'
);

-- ─── Timezone ──────────────────────────────────────────────────
select is(
  (select ch.count_id from public.weekly_count_chain('2121e000-0000-0000-0000-0000000000e2') ch where ch.depth = 1),
  '2121e000-0000-0000-0000-0000000000e1'::uuid,
  '(16) same UTC date, different New York dates: E2''s previous count is E1'
);

select is(
  (select ch.local_date from public.weekly_count_chain('2121e000-0000-0000-0000-0000000000e2') ch where ch.depth = 1),
  '2026-11-19'::date,
  '(17) local_date is the America/New_York date (04:30Z on 11-20 is 11-19 locally)'
);

-- ─── Back-dated insert ─────────────────────────────────────────
insert into public.inventory_counts (id, store_id, counted_at, kind, status) values
  ('2121a000-0000-0000-0000-0000000000bd', '21210000-0000-0000-0000-00000000000a', '2026-11-23 15:00:00+00', 'weekly', 'submitted');

select is(
  (select ch.count_id from public.weekly_count_chain('2121a000-0000-0000-0000-0000000000a3') ch where ch.depth = 1),
  '2121a000-0000-0000-0000-0000000000bd'::uuid,
  '(18) a back-dated count B between A2 and A3 becomes A3''s previous count on the next read'
);

select is(
  (select ch.count_id from public.weekly_count_chain('2121a000-0000-0000-0000-0000000000a3') ch where ch.depth = 2),
  '2121a000-0000-0000-0000-0000000000a2'::uuid,
  '(19) A2 moves to depth 2 after the back-dated insert'
);

-- ─── RLS (security invoker) ────────────────────────────────────
set local role authenticated;

-- manager@local.test (role user) has no user_stores row for store A.
select set_config(
  'request.jwt.claims',
  jsonb_build_object(
    'sub',          '22222222-2222-2222-2222-222222222222',
    'role',         'authenticated',
    'app_metadata', jsonb_build_object('role', 'user')
  )::text,
  true
);

select is(
  (select count(*)::int from public.weekly_count_chain('2121a000-0000-0000-0000-0000000000a3')),
  0,
  '(20) a non-member JWT gets zero rows (inventory_counts RLS clips the invoker helper)'
);

-- admin@local.test: seed-brand admin, sees the brand's stores.
select set_config(
  'request.jwt.claims',
  jsonb_build_object(
    'sub',          '11111111-1111-1111-1111-111111111111',
    'role',         'authenticated',
    'app_metadata', jsonb_build_object('role', 'admin')
  )::text,
  true
);

select is(
  (select count(*)::int from public.weekly_count_chain('2121a000-0000-0000-0000-0000000000a3')),
  4,
  '(21) the brand admin JWT sees the full chain (A3, B, A2, A1)'
);

select * from finish();
rollback;
