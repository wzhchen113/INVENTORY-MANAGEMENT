# Spec 212: Weekly count summary (value on hand, food cost, restock, overstock, $ gaps)

Status: READY_FOR_REVIEW

> **Owner sign-off complete.** All ten open questions are resolved (see "Open
> questions resolved"). The owner picked **OQ-2 C**: purchases are pre-filled
> from recorded orders, and the manager can override each vendor's $ total with
> the real invoice figure. That adds one small table (section E2). The owner
> picked **OQ-3 A**: both counts are valued at today's cost, so there is no
> count-entry migration and no change to the staff submit path. Every other
> question took the recommended default.

---

## PM summary (plain language, for the owner)

Your staff already do a weekly full count. Today that count is a list of
numbers and nothing more. This spec turns each submitted weekly count into a
one-page report that compares it with the store's previous weekly count and
answers five questions:

1. **How much money is sitting on my shelves?** The count total in dollars, and
   how much it went up or down since last week's count.
2. **How much food did I actually use, and what % of sales was it?**
   Last week's count $ + what I bought since then − this week's count $ =
   what I used. Divide that by sales for the same days to get food cost %.
3. **What do I need to order right now?** Items below par that will run out
   before that vendor's next truck.
4. **What am I sitting on?** Items far above par, or items whose count hasn't
   moved in weeks. This is cash you've tied up, and stock that may go bad.
5. **Where is money leaking?** For each item: what you actually used, compared
   with what your recipes say you should have used given what you sold plus
   what you logged as waste. The page shows the items with the biggest dollar
   gaps.

**"What I bought" works like this.** The app fills in each vendor's total from
the orders it recorded: exports, FILL CART and Approve. Those are order totals
at catalog price, not invoices. When the invoice arrives, you can type the real
total for that vendor and it replaces the recorded figure. The page always shows
both figures side by side, so you can see which numbers came from invoices.
The per-item "$ gaps" panel still uses recorded order quantities, because an
invoice total can't tell you which items it covered.

It ships in three steps: (1) value, restock and overstock; (2) food cost with
invoice overrides; (3) $ gaps. The weekly count stays a **record only**: opening
the summary never changes your stock numbers.

---

## User stories

- **US-1 (value on hand).** As a store manager, after my weekly count is
  submitted I want to see the total dollar value of what we counted and how it
  changed since the last weekly count, so I know whether cash is piling up on
  the shelves.
- **US-2 (actual food cost).** As a store manager, I want the app to work out how
  many dollars of product we used between two weekly counts and what % of sales
  that was, so I can tell whether food cost is in a healthy range without doing
  the arithmetic myself.
- **US-2b (invoice override).** As a store manager holding a vendor's invoice, I
  want to replace that vendor's pre-filled order total with the invoice total,
  so food cost reflects what I actually paid. I want to see both numbers so I
  know which totals are confirmed.
- **US-3 (urgent restock).** As a store manager, I want a short list of items
  that are below par and will run out before their vendor's next delivery, so I
  can fix those orders first.
- **US-4 (overstock / not moving).** As a store manager, I want to see items
  counted far above par, or whose count hasn't changed across recent weekly
  counts, so I stop over-ordering them and can use them up before they spoil.
- **US-5 (biggest $ gaps).** As a store manager, I want the items where actual
  usage was furthest from what recipes, sales and logged waste predict, ranked by
  dollars, so I know where to look for over-portioning, unlogged waste, theft or
  bad recipe data.
- **US-6 (no false precision).** As a store manager who is not an inventory
  expert, I want every number to say what it is based on and when it can't be
  trusted (missing sales days, items with no cost, first-ever count, recorded vs
  invoice purchases), so I don't act on a wrong number.

---

## Background (current state, investigated this session)

### The weekly count (spec 098 + spec 144)
- Weekly counts are rows in `inventory_counts` with `kind = 'weekly'` plus
  `inventory_count_entries` (`supabase/migrations/20260622090000_weekly_count_kind_and_cadence.sql`).
  `counted_at` is a `timestamptz`. The store's due weekday is
  `stores.weekly_count_due_dow`. `weekly_count_status()` uses one fixed timezone
  (America/New_York).
- Written by `submit_weekly_count` (staff `src/screens/staff/screens/WeeklyCount.tsx`
  and admin phone `src/screens/cmd/sections/phone/PhoneWeeklyCount.tsx`). It is an
  **advisory snapshot**: it never writes `inventory_items.current_stock`
  (spec 098 Q1-A).
- **Entry units.** `actual_remaining = cases × caseQty + loose units`
  (`WeeklyCount.tsx:793-808`), so `actual_remaining` is in **counted units**
  (the item's `unit`), the same basis as `par_level` and `po_items.ordered_qty`.
  `actual_remaining_cases` and `actual_remaining_each` keep the raw split.
- **Blank items are skipped.** An item left blank on the count gets no entry row.
  A weekly count can therefore be partial, and two consecutive weekly counts can
  cover different item sets.
- Admin surface: `src/screens/cmd/sections/InventoryCountSection.tsx` has three
  tabs: `count.tsx`, `history.tsx`, `weekly.tsx`. The `weekly.tsx` tab shows
  completed/overdue status and the due-day setting. The history detail
  (`DetailFrame`) already shows par ✓/red and a counted-on-hand reorder
  suggestion (spec 105, `countHistoryPar.ts`, `fetchReorderForCountedOnHand`).

### Cost basis (spec 104 / 207)
- `inventory_items.cost_per_unit` is **per each**. A counted unit costs
  `costPerUnit × subUnitSize`. This is the same bridge
  `ReconciliationSection.tsx:86-89` uses for inventory value.
- Count entries do **not** snapshot cost. Per OQ-3 A, both counts are valued at
  **today's** cost. Since spec 138 costs change only when someone edits them by
  hand.
- `po_items.cost_per_unit` and `waste_log.cost_per_unit` **are** snapshots, both
  per **counted** unit.

### "Received / purchased $": nothing records deliveries
- Spec 138 retired the admin Receiving section and the staff Receiving tab.
  `receive_purchase_order`, cost-on-receipt (spec 109) and auto-receive (spec 125)
  are dormant. **No table records what actually arrived, or what it cost on the
  invoice.**
- What *is* recorded:
  - **Draft POs from exports and FILL CART** (specs 138/156):
    `purchase_orders` (`status='draft'`, keyed per `(store, vendor, reference_date)`,
    `total_cost`) plus `po_items` (`ordered_qty` in counted units, `cost_per_unit`
    per counted unit snapshotted from the catalog cost). `expected_delivery` is
    **deliberately left NULL** (`db.ts:1802-1805`). Re-exporting on the same day
    overwrites the draft, so there is no double count.
  - **`sent` POs**: a human MARK-SENT, or the extension/auto-place moving a draft to
    `sent`.
  - **`order_approvals`** (spec 149): one row per `(store, vendor, business_date)`
    with `channel`, `status` pending/approved/ordered, `est_total_cost` and a
    `lines` snapshot (`qty_base` in counted units, `cost_per_counted_unit`). The
    `manual`, `instacart` and `webstaurant` channels write **only** this row and
    no PO. The `extension` channel writes both.
- These records show what was **ordered, at catalog price**. They do not show
  what was **delivered, at invoice price**. The per-vendor override (OQ-2 C)
  fills that gap for store totals.

### Sales, recipes, waste
- POS: `pos_imports` (`import_date`) plus `pos_import_items` (`qty_sold`,
  `revenue`, `recipe_id`, `recipe_mapped`). Nothing guarantees one import per day.
- Waste: `waste_log` (`logged_at`, `quantity`, `unit`, `cost_per_unit` per
  counted unit).
- **Existing server-side usage math is not $-grade.** The `pos_daily_per_item`
  CTE shared by `report_reorder_list`, `report_reorder_for_counted_onhand` and
  `report_weekly_lowstock`:
  - multiplies `qty_sold × recipe quantity` **with no recipe-unit → counted-unit
    conversion**, although the client's `getIngredientLineCost`
    (`useStore.ts:5293-5313`) does convert units;
  - flattens prep recipes as `rpi.quantity × pri.quantity` **without dividing by
    `prep_recipes.yield_quantity`**.

  It is good enough for an advisory reorder rate. It is **not** good enough to put
  a dollar "gap" on an item. Dashboard `computeCogsTheoretical` / `computeCogsActual`
  (`src/lib/cmdSelectors.ts:417-497`) have the same gaps and also skip the
  `× subUnitSize` bridge. The dashboard's "AVG FOOD COST" sparkline is partly a
  mock (`cmdSelectors.ts:1035-1040`). `report_run_cogs`
  (`20260511120000_report_run_cogs.sql`) predates spec 104 and also multiplies
  `qty × cost_per_unit` with no sub-unit bridge. These are pre-existing and out of
  scope to fix here. The consequence for this spec: **Phase 3 must not reuse any
  of them as-is** (AC-P3-2).
- `TARGET_FOOD_COST_PCT_DEFAULT = 30` already exists (`cmdSelectors.ts:591`) as a
  hard-coded target.

### Low-stock vs next delivery (spec 102)
- `report_weekly_lowstock(p_store_id, p_params)`
  (`20260630000300_report_weekly_lowstock.sql`) returns, per item with ≥1 vendor
  link: `on_hand`, nearest `next_delivery_date` across the item's vendors,
  `days_until`, `usage_per_day` (trailing 7 days of POS ÷ 7), `projected_on_hand`
  and `low_stock`.
- **Its on-hand is EOD-first / `current_stock`, not a weekly count.** It cannot be
  fed the counted value as-is. It also does not test par. The question-3 math is
  reusable, but the on-hand source is not. Spec 105 hit the same fork and solved it
  with a sibling RPC.

### Reports templates
- `src/screens/cmd/sections/reports/templates.ts`: variance, waste, cogs, vendor,
  velocity, custom. Each is a saved, tabular, single-RPC report. It is not the
  home for this page (OQ-5 A).

---

## Phasing (OQ-1: three phases)

| Phase | Answers | New data needed |
|---|---|---|
| **P1** | Q1 value on hand + Δ; Q3 urgent restock; Q4 overstock / not moving | None. Read-only RPC(s) |
| **P2** | Q2 actual usage $, food cost %, store-level days of usage on hand; per-vendor invoice override | Recorded orders (existing) + new override table |
| **P3** | Q5 biggest $ gaps (actual vs theoretical) | P2's recorded order lines, plus a unit-correct theoretical usage calc |

Each phase is shippable alone. Until a phase ships, the page reserves its
panels and labels them "coming soon". Hiding them is also acceptable (FE
choice). The architect may design all three contracts at once and mark which
pieces each phase builds.

---

## Acceptance criteria

Terms used below:
- **This count**: the weekly count the manager has open.
- **Previous count**: the most recent `kind='weekly'` count for the same store
  with `counted_at` strictly earlier than this count. Only weekly counts are
  compared (OQ-6). Spot, open, mid-shift and close counts are never used.
- **Window**: the store-local dates from the previous count's date (exclusive)
  to this count's date (inclusive). The architect pins the exact boundary rule,
  including two counts on the same day, and documents it.
- **Both-counted items**: items with an entry in both this count and the previous
  count (OQ-4).
- **Line value** of an entry = `actual_remaining × costPerUnit × subUnitSize`,
  using **today's** `inventory_items.cost_per_unit` (OQ-3 A). `subUnitSize`
  defaults to 1.

### A. Placement and navigation (all phases)
- [ ] **AC-A1.** The summary is a new **`summary.tsx` tab in
      `InventoryCountSection`**, placed after `weekly.tsx` (OQ-5 A). It opens on
      the store's **latest** weekly count. A picker lists that store's weekly
      counts, newest first, by local date. A history-detail row for a weekly
      count links to its summary.
- [ ] **AC-A2.** With "All stores" (or no store) selected, the tab shows a
      "select a store" prompt and fires no summary RPC (OQ-8: one store at a
      time).
- [ ] **AC-A3.** The header shows this count's date, the previous count's date,
      and the window length in days (e.g. "Nov 23 → Nov 30 · 7 days"). If no
      previous count exists, it shows "First weekly count: no comparison yet".
      Every "vs last week", usage, food cost and gap figure renders as `—`, and
      the override inputs are hidden. No error toast.
- [ ] **AC-A4.** Opening or reading the summary writes nothing. The only write
      on this page is the P2 vendor override (section E2).
      `inventory_items.current_stock` is never changed by any RPC in this spec,
      and pgTAP asserts this.
- [ ] **AC-A5.** Every figure carries a one-line basis caption, e.g. "valued at
      today's catalog cost", "3 of 5 vendors from invoices", "POS covers 6 of 7
      days".
- [ ] **AC-A6 (web + native, phone).** One shared component renders on web and
      native (OQ-9). At the phone breakpoint (`useIsPhone`) the panels stack in
      a single column. No separate phone screen, no web-only API. The override
      input is a numeric `TextInput` that works on native.

### B. Phase 1: value on hand (Q1)
- [ ] **AC-P1-1.** **Value on hand** = Σ line value over **all** of this count's
      entries, shown in $ to the cent. A pure helper computes it. A jest test
      pins it against a fixture that includes a `subUnitSize > 1` item: value
      equals `actual_remaining × costPerUnit × subUnitSize`, not
      `actual_remaining × costPerUnit`.
- [ ] **AC-P1-2.** **Change vs last week** = Σ line value over **both-counted
      items** in this count − Σ line value over the same items in the previous
      count, shown as signed $ and %. Both sides use today's cost. A note reads
      "N items counted in only one week ($X), left out of the comparison", with
      $X valued from whichever count contains the item. The note is omitted
      when N = 0.
- [ ] **AC-P1-3.** Entries whose item has no cost (`costPerUnit` null or 0) are
      excluded from $ totals and listed as "N items have no cost". They are not
      valued at $0.
- [ ] **AC-P1-4.** Entries whose `item_id` no longer resolves to a current
      `inventory_items` row (item deleted since the count) are excluded from $
      and counted in the same "can't value" note. No crash.
- [ ] **AC-P1-5.** A by-category breakdown of value on hand is shown, sorted by $
      descending, using the item's current category. `''` → "Uncategorized".

### C. Phase 1: urgent restock (Q3)
- [ ] **AC-P1-6.** An item is **urgent** iff all of:
      (a) current `par_level > 0`;
      (b) this count's `actual_remaining < par_level`;
      (c) it runs out before its next delivery: when `usage_per_day > 0`,
          `actual_remaining − usage_per_day × days_until < 0`; when there is no
          usage signal, `actual_remaining <= 0`. This is the same rule as
          `report_weekly_lowstock.low_stock`, applied to the **counted** on-hand.
- [ ] **AC-P1-7.** On-hand for this test is **this count's `actual_remaining`**,
      not EOD and not `current_stock`. `days_until` and `next_delivery_date` use
      the nearest delivery across the item's linked vendors (spec 102 OQ-4
      rule), computed **as of this count's local date**. The architect picks
      the mechanism (parameterize `report_weekly_lowstock` with a supplied
      on-hand map, add a sibling RPC as spec 105 did, or something else). The
      chosen mechanism must not change `report_weekly_lowstock`'s existing
      output for its existing caller (staff WeeklyCount); its existing pgTAP
      suite keeps passing unchanged.
- [ ] **AC-P1-8.** Each urgent row shows: item, counted on-hand (cases + loose
      when `caseQty > 1`, same display as the history detail), par, days left
      (`actual_remaining ÷ usage_per_day`, 1 dp; "no usage data" when the rate
      is 0), next delivery date + vendor name, and the spec 105 suggested order
      quantity. Rows are sorted by days left ascending, then name.
- [ ] **AC-P1-9.** Items with no vendor link, or no par, never appear as urgent.
      Below-par items that are not urgent are not listed here; the history
      detail's ✓/red already covers them.

### D. Phase 1: overstock / not moving (Q4)
- [ ] **AC-P1-10.** **Overstock**: `par_level > 0` and `actual_remaining >
      2 × par_level` (OQ-7). The row shows counted, par, the multiple (e.g.
      "3.4× par"), and the $ above par:
      `(actual_remaining − par_level) × costPerUnit × subUnitSize`. No category
      is excluded.
- [ ] **AC-P1-11.** **Not moving**: the item has an entry in each of the store's
      **last 3** weekly counts, including this one (OQ-7). `actual_remaining` is
      identical across all 3, and > 0. The row shows the unchanged quantity,
      "3 weeks unchanged" (or more, if more consecutive weekly counts match),
      and its $ value. When the store has fewer than 3 weekly counts up to and
      including this one, the panel shows "needs 3 weekly counts" instead of an
      empty list.
- [ ] **AC-P1-12.** An item can appear in both lists. Both lists are sorted by $
      descending.

### E. Phase 2: actual usage and food cost % (Q2)

#### E1. Recorded purchases (the pre-fill)
- [ ] **AC-P2-1 (recorded order sources).** For each vendor, **recorded $** in
      the window is the sum of:
      (a) `po_items.ordered_qty × po_items.cost_per_unit` for `purchase_orders`
          of this store with `status in ('draft','sent')` (never cancelled or
          any other status) and `reference_date` in the window; plus
      (b) for `order_approvals` of this store with `channel in
          ('manual','instacart','webstaurant')` and `business_date` in the
          window: Σ `lines[].qty_base × lines[].cost_per_counted_unit`.
- [ ] **AC-P2-2 (de-dup).** An `order_approvals` row is skipped when a counted
      `purchase_orders` row exists for the same `(store_id, vendor_id)` and its
      `reference_date` equals the approval's `business_date`, so the same order
      is never counted twice. `extension`-channel approvals are always skipped,
      because their PO is already counted in (a). pgTAP pins a fixture with
      one PO, one manual approval on a different day, and one approval that
      duplicates a PO. Only the PO and the non-duplicate approval count.
- [ ] **AC-P2-3 (per-item recorded qty).** The same de-duped sources also yield
      **recorded purchased qty per item** (counted units) and its $. P2's
      per-item math and P3's gaps use these. Lines whose `item_id` is not a
      current store item are excluded and counted in a "can't match" note.

#### E2. Per-vendor invoice override (OQ-2 C)
- [ ] **AC-P2-4 (storage).** A new table stores **at most one override per
      (weekly count, vendor)**. The working name is
      `weekly_count_purchase_overrides`; the architect finalizes it. Columns:
      `store_id`, `count_id` (FK → `inventory_counts.id`, must be
      `kind='weekly'` and belong to `store_id`), `vendor_id` (FK → `vendors`),
      `invoice_total numeric(12,2) not null check (>= 0)`, optional `note text`,
      `updated_by` (server-set `auth.uid()`, never client-supplied), and
      `created_at` / `updated_at`. Unique on `(count_id, vendor_id)`. The
      override applies to the window **ending at that count**. It never applies
      to any other count's summary.
- [ ] **AC-P2-5 (who can edit).** Writes go through one RPC (working name
      `set_weekly_purchase_override(p_count_id, p_vendor_id, p_invoice_total,
      p_note)`). The caller must pass **`auth_is_privileged()` AND
      `auth_can_see_store(<count's store>)`**; otherwise it raises `42501`.
      Staff (`profiles.role` non-privileged) cannot write even via direct
      PostgREST. Passing `p_invoice_total = null` **clears** the override, and
      the vendor falls back to recorded $. The architect picks delete-row vs
      a nullable column, and records the choice. A negative or non-numeric
      amount raises `22023`. A `count_id` that is not a weekly count, or is the
      store's first weekly count (it has no window), raises `22023`.
      `updated_by = auth.uid()` is enforced server-side; pgTAP asserts that a
      forged value is ignored. Revoked from public/anon, granted to
      authenticated.
- [ ] **AC-P2-6 (read access + RLS).** Any caller who can see the store can read
      overrides. The SELECT policy uses the spec 205 InitPlan form
      (`(select public.auth_is_super_admin()) or store_id = any ((select
      public.auth_visible_store_ids())::uuid[])`). No permissive policy is
      trivially wide, so the spec 053 lint passes with no allowlist entry.
      Direct INSERT/UPDATE/DELETE policies are either absent (RPC-only, with
      the RPC as SECURITY DEFINER doing the gate) or gated by the same
      privileged + store check. The architect decides, and pgTAP asserts that a
      non-privileged store member's direct write fails.
- [ ] **AC-P2-7 (display).** The P2 panel has a per-vendor table with columns:
      vendor · recorded $ · invoice $ · used for totals. The table lists every
      vendor with recorded $ > 0 in the window, or with an override.
      - With no override: invoice $ is an empty input with placeholder
        "enter invoice total". "Used for totals" shows recorded $, tagged
        **RECORDED**.
      - With an override: invoice $ shows the amount. "Used for totals" shows it,
        tagged **INVOICE**. Recorded $ stays visible in secondary text, with the
        difference (e.g. "+$42.10 vs recorded"). Hovering or pressing the tag
        shows who set it and when (`updated_by` name, `updated_at`).
      - An "add vendor" control lets the manager add an override for a store
        vendor that has **no** recorded orders in the window, for a delivery
        the app never saw.
      - A footer total (**purchased $**) = Σ "used for totals". The caption
        reads "N of M vendors from invoices; the rest are recorded orders at
        catalog price".
- [ ] **AC-P2-8 (save behavior).** Saving an override is optimistic-then-revert:
      on RPC failure the previous value is restored and the error goes through
      `notifyBackendError`. Used $, food cost % and days on hand recompute right
      after a save, with no full page reload. A clear (null) behaves the same.
- [ ] **AC-P2-9 (overrides never touch per-item math).** Overrides change only
      store-level totals (purchased $, used $, food cost %, days on hand). They
      are never spread across items. P3 per-item gaps (section F) always use
      AC-P2-3's recorded order quantities, whether or not an override exists,
      and the P3 panel caption says so: "per-item gaps use recorded order
      quantities; invoice totals adjust store totals only".

#### E3. Usage, sales, food cost
- [ ] **AC-P2-10 (used $).** Store **used $** =
      Σ over both-counted items of (previous count line value − this count line
      value), at today's cost, **+ purchased $**. For purchased $, each vendor
      contributes:
      - its override, if set;
      - otherwise its recorded $ restricted to **both-counted items** (AC-P2-3).

      Recorded lines for items counted in only one week are excluded, in line
      with OQ-4. Because an override is a whole-invoice figure, it cannot be
      restricted that way. The caption notes "invoice totals may include items
      left out of the comparison" whenever an override exists **and** the
      OQ-4 exclusion note is non-empty. A jest or pgTAP fixture pins the
      arithmetic on 3 items (one counted in only one week) × 2 vendors (one
      overridden).
- [ ] **AC-P2-11 (sales).** **Sales $** = Σ `pos_import_items.revenue` across
      **all** POS lines (OQ-10: all revenue, not just recipe-mapped) of the
      store's `pos_imports` with `import_date` in the window.
- [ ] **AC-P2-12 (POS coverage).** The page shows "POS covers X of Y days". X
      is the number of distinct window dates with ≥1 import. If X < Y, food cost
      % is still shown but marked "incomplete". If X = 0, food cost % renders
      `—` with "no POS imports in this window".
- [ ] **AC-P2-13 (food cost %).** **Food cost %** = used $ ÷ sales $ × 100, 1 dp.
      Coloured with `useCmdColors()` tokens (no hex): **ok ≤ 30%, warn > 30% and
      ≤ 35%, danger > 35%** (OQ-10). The 30 comes from the existing
      `TARGET_FOOD_COST_PCT_DEFAULT`, not a new literal. The band edges are
      pinned in jest.
- [ ] **AC-P2-14 (days of usage on hand).** Store-level = value on hand ÷
      (used $ ÷ window days), 1 dp. Renders `—` when used $ ≤ 0.
- [ ] **AC-P2-15 (negative used $).** When used $ < 0 it is shown as-is, not
      clamped, with the note "more stock counted than can be explained by
      purchases: check for missing orders or invoices, or counting errors".

### F. Phase 3: biggest $ gaps (Q5)
- [ ] **AC-P3-1.** For each both-counted item:
      - **Actual usage qty** = `prev_qty + recorded_purchased_qty − this_qty`.
        The purchased qty comes from AC-P2-3; overrides are never used
        (AC-P2-9).
      - **Theoretical usage qty** = Σ over POS lines in the window of
        `qty_sold × recipe quantity`, flattened through prep recipes, plus
        Σ `waste_log.quantity` logged in the window.
      - **Gap qty** = actual − theoretical.
      - **Gap $** = gap qty × costPerUnit × subUnitSize, at today's cost.
- [ ] **AC-P3-2 (data-quality guard).** Theoretical usage converts each recipe
      line's unit to the item's counted unit, using the same conversion rules as
      `getIngredientLineCost`. Prep-recipe quantities are scaled by
      `÷ yield_quantity`. Any item with at least one recipe or prep line whose
      unit **cannot** be converted is **excluded from the ranking** and listed
      under "can't compare: recipe unit doesn't match" with the offending
      recipe name. It is not given a number. pgTAP or jest pins both the
      conversion and the yield scaling on a fixture where recipe unit ≠ counted
      unit and `yield_quantity ≠ 1`.
- [ ] **AC-P3-3.** Waste quantities logged in a unit other than the item's
      counted unit follow the same convert-or-exclude rule.
- [ ] **AC-P3-4.** The panel shows the top 10 items by |gap $|. Each row shows
      actual qty, theoretical qty, gap qty, and gap $, signed: + means more was
      used than expected. A footer gives the total |gap $| across all ranked
      items. Items with no recipe usage and no waste are still ranked: all of
      their actual usage is gap.
- [ ] **AC-P3-5.** The panel shows the same POS-coverage warning as AC-P2-12,
      plus the AC-P2-9 caption.

### G. Tests (tracks per spec 022 / `tests/README.md`)
- [ ] **jest**: pure helpers for value on hand (incl. the sub-unit bridge),
      change vs last week with the OQ-4 exclusion, overstock (2×) and
      not-moving (3 counts) classification, urgent classification given RPC
      rows, food cost band edges (30.0 / 30.1 / 35.0 / 35.1), used $ with and
      without overrides (AC-P2-10 fixture), and the empty states (first count,
      no POS, fewer than 3 counts). Component tests:
      - the "All stores" prompt fires no RPC;
      - the override row shows RECORDED vs INVOICE tagging and secondary recorded $;
      - a failed override save reverts.
- [ ] **pgTAP**:
      - every new or changed read RPC: the `auth_can_see_store()` gate
        (non-member → 42501), anon/public revoke, read-only (no `current_stock`
        change), and previous-count resolution (correct prior, none for the
        first count, other stores' counts ignored, non-weekly counts ignored);
      - the P1 urgent rule fed a counted on-hand;
      - the AC-P2-2 de-dup fixture;
      - the override RPC: privileged + store gate (staff member → 42501,
        non-member admin → 42501), `22023` cases, server-set `updated_by`,
        clear-to-null fallback, and the unique `(count_id, vendor_id)` upsert
        behavior;
      - the override table's RLS: a store-visible read is allowed, and a direct
        write by a non-privileged member fails;
      - the permissive-policy lint and the RLS per-row-helper lint stay green;
      - the existing `report_weekly_lowstock` suite still passes unchanged;
      - P3 unit/yield conversion fixtures.
- [ ] **shell smoke**: none (no edge function).

---

## In scope
- A weekly count summary for **one store at a time** in a new `summary.tsx` tab
  of `InventoryCountSection`, built from a weekly count and that store's previous
  weekly count.
- P1: value on hand + change, category breakdown, urgent restock (counted
  on-hand vs par vs next delivery), overstock (> 2× par) and not moving (3 weekly
  counts unchanged).
- P2: per-vendor recorded purchases from POs + no-PO approvals (de-duped), a
  per-vendor invoice override (new table + RPC, privileged + store-gated), used $,
  sales $, POS coverage, food cost % with a 30/35 band, store-level days of usage
  on hand.
- P3: per-item actual vs theoretical usage gap in $, using recorded order
  quantities and a unit/yield-correct theoretical calc, with an explicit
  "can't compare" list.
- Read RPC(s) + the override RPC via `src/lib/db.ts`; a thin `useStore` action
  for the optimistic override save; jest + pgTAP coverage.

## Out of scope (explicitly)
- **Writing stock from the weekly count.** It stays advisory (spec 098 Q1-A). The
  summary reads `inventory_count_entries` directly.
- **Snapshotting cost on count entries** (OQ-3 B rejected). No change to
  `inventory_count_entries` or `submit_weekly_count`.
- **Per-item invoice entry / bringing back Receiving.** Overrides are per-vendor
  $ totals only (OQ-2 C). Line-level invoice capture and "mark delivered" (OQ-2 D)
  are not built. Rationale: spec 138 retired receiving on purpose; the owner chose
  vendor-level totals.
- **Overrides writing back anywhere else.** An override does not change PO rows,
  order approvals, item costs or the reorder engine. Rationale: it is a
  summary-only correction.
- **Fixing the existing usage/COGS math elsewhere**: `pos_daily_per_item` in the
  reorder and low-stock engines, dashboard `computeCogs*`, the dashboard
  food-cost mock, and `report_run_cogs`'s pre-spec-104 basis. This spec builds a
  correct calc for its own panels. Rationale: each is a behavior change to a
  shipped surface. Recommend a follow-up spec.
- **Brand-wide / multi-store roll-up** (OQ-8). Rationale: stores count on
  different days, so their windows don't line up.
- **Comparing against non-weekly counts or an arbitrary pair** (OQ-6).
- **Per-store configurable thresholds** (overstock 2×, not-moving 3, food cost
  band). Hard-coded in v1.
- **Excluding categories from overstock** (OQ-7 alternative not chosen).
- **Ordering from the summary.** No "add to order" or export. Reorder stays the
  single ordering surface (spec 138).
- **Staff-app changes.** The staff WeeklyCount screen and its submit path are
  untouched.
- **Saving / exporting / scheduling the summary**, and push on new counts.
- **A dashboard teaser card** (OQ-5 C). Possible follow-up.
- **Per-store timezone.** Same single-TZ assumption as `weekly_count_status`.
- **`app.json` identity.** Not touched.

## Open questions resolved
- **OQ-1 Phasing → three phases** (P1 value/restock/overstock; P2 food cost +
  overrides; P3 $ gaps).
- **OQ-2 Source of purchased $ → C: recorded orders + per-vendor manager
  override.** Pre-fill from draft/sent POs (not cancelled) in the window, plus
  `order_approvals` lines for no-PO channels, de-duped. The manager can override
  each vendor's $ total from the real invoice. Overrides affect store totals
  only. P3 per-item gaps keep using recorded order lines. (AC-P2-1 … AC-P2-10.)
- **OQ-3 Cost basis → A: today's cost for both counts.** No migration on count
  entries, no change to the staff submit path.
- **OQ-4 Items counted in only one week → compare only both-counted items**, and
  show an "N items ($X) left out" note. Value on hand still counts everything in
  this count.
- **OQ-5 Placement → A: new `summary.tsx` tab in `InventoryCountSection`.**
- **OQ-6 Comparison → weekly-to-weekly only, previous count picked
  automatically.**
- **OQ-7 Thresholds → overstock > 2× par; not moving = identical count across the
  last 3 weekly counts.**
- **OQ-8 Scope → one store at a time;** "All stores" shows a pick-a-store prompt.
- **OQ-9 Platforms → one shared component on web + native**, stacked on the
  phone breakpoint; no separate phone screen.
- **OQ-10 Food cost → ≤ 30% ok, 30–35% warn, > 35% danger** (reuses
  `TARGET_FOOD_COST_PCT_DEFAULT = 30`); **sales = all POS revenue**.
- From the request: admin Cmd UI in this repo (not staff app, not PWA); the weekly
  count stays advisory; the five questions are as pinned in the AC.

## Dependencies
- `inventory_counts` / `inventory_count_entries` (spec 098), read only.
- `inventory_items` (`par_level`, `cost_per_unit`, `category`, `unit`) + catalog
  `sub_unit_size`, `case_qty`.
- `report_weekly_lowstock` (spec 102) and `report_reorder_for_counted_onhand`
  (spec 105) for urgent-restock math and suggested order qty.
- `item_vendors` + `order_schedule` (next delivery); `vendors` (names, override
  FK).
- `purchase_orders` / `po_items` (specs 138/156) and `order_approvals`
  (spec 149) for recorded purchases.
- `pos_imports` / `pos_import_items`; recipe tables (`recipe_ingredients`,
  `recipe_prep_items`, `prep_recipes.yield_quantity`, `prep_recipe_ingredients`);
  `waste_log`.
- Unit conversion rules from `getIngredientLineCost` / `getConversionFactor`
  (P3). The architect decides whether to port them server-side or keep the gap
  calc client-side.
- Auth helpers: `auth_can_see_store`, `auth_is_privileged`,
  `auth_is_super_admin`, `auth_visible_store_ids`.
- **Migrations:** read RPC(s) (P1, P2, P3) + one new table + override RPC (P2).
  All additive.

## Project-specific notes
- **Cmd UI section / legacy:** `src/screens/cmd/sections/InventoryCountSection.tsx`,
  new `summary.tsx` tab. No legacy surface (spec 025).
- **Per-store or admin-global:** Per-store. Read RPCs are `security invoker` with
  an `auth_can_see_store(p_store_id)` first-statement gate, revoked from
  public/anon and granted to authenticated. Override writes require
  `auth_is_privileged()` AND `auth_can_see_store()`. The new table's read policy
  uses the spec 205 InitPlan form and must pass both the permissive-policy lint
  (spec 053) and the per-row-helper lint.
- **Realtime channels touched:** None subscribed. The summary computes on open
  and re-focus, and after an override save. `inventory_counts` is already
  published. **Publication gotcha:** the new override table joins the
  `FOR ALL TABLES` `supabase_realtime` publication automatically. A local stack
  that was already running needs `docker restart supabase_realtime_imr-inventory`
  to re-snapshot the slot. No client listens to it in v1, so this affects
  correctness only if a later spec subscribes. The architect confirms whether it
  should be excluded from the publication instead.
- **Migrations needed:** Yes (new table + RPCs). Prod apply is via MCP plus a
  `schema_migrations` insert; otherwise the `db-migrations-applied` gate goes red.
- **Edge functions touched:** None. All PostgREST RPCs via `src/lib/db.ts`,
  JWT-protected.
- **Web/native scope:** Both (OQ-9), stacked on phone.
- **Tests:** jest + pgTAP (section G). No shell smoke.
- **Retention (spec 186):** No age-based deletion. Overrides are business records:
  clearing one is a deliberate user action through the RPC, not a purge target.
- **Self/last-of-role guards:** N/A (not a profile-targeting destructive path).

## Risks
- **Recorded orders vs reality.** When no override is entered, food cost % is
  only as good as the habit of exporting, cart-filling or approving every order.
  The RECORDED/INVOICE tagging and the "N of M vendors from invoices" caption
  make this visible.
- **Override vs OQ-4 exclusion mismatch.** An invoice total can include items
  that were counted in only one week. Those purchases then sit in used $ without
  their count. AC-P2-10's caption flags it. The effect is small unless many
  items are skipped.
- **Per-item gaps ignore invoice corrections.** By design (AC-P2-9). A vendor
  short or substitution still shows up as a P3 gap. That is arguably the right
  signal, but the caption must say so.
- **Order-vs-delivery timing.** Orders are attributed by `reference_date` /
  `business_date` (order day), because `expected_delivery` is intentionally
  NULL. A delivery that lands after the count is attributed to the earlier week.
  An override lets the manager correct the store total. The architect may refine
  attribution with `order_schedule` if it's cheap, but must document the rule.
- **Count windows can shift.** `submit_weekly_count` accepts a client-supplied
  `counted_at`. A late, back-dated weekly count can split an existing window, and
  that count's override then covers a shorter window. Accepted. The override stays
  keyed to its count.
- **Recipe data quality (P3).** On day one the "can't compare" list may be long.
  That is a useful to-do list for the owner, not a bug.
- **POS gaps.** Missing import days understate sales and inflate food cost %.
  AC-P2-12 surfaces it.
- **Count-date framing (P1 urgent).** Urgent restock is "as of the count".
  Ordering stays the live source.
- **Not enough history.** The summary needs ≥2 weekly counts for comparisons and
  ≥3 for "not moving". Prod weekly-count volume was not checked. The architect
  should check it before sizing fixtures.
- **Divergent usage calcs.** This spec adds a correct calc next to several
  approximate ones, and they will disagree. File a follow-up to converge them.
- **Single timezone.** Same America/New_York assumption as `weekly_count_status`.

## Backend design

Architect, 2026-11-30. Line numbers are pointers, not contracts. The SQL and TS
below show shapes for the developers. They are not committed code.

### D-0. Summary and phase map

There are three additive migrations, one per phase. Each sorts after the latest
migration on disk (`20261123130000_recompute_costs_on_pack_size_change.sql`).
If a phase ships on a later day, re-date its file so it still sorts last at
push time.

| Phase | Migration | Objects | db.ts | Store / UI |
|---|---|---|---|---|
| **P1** | `supabase/migrations/20261201120000_weekly_count_summary.sql` | `weekly_count_chain()` helper; `report_weekly_count_summary()`; `report_weekly_count_lowstock()` (sibling of `report_weekly_lowstock`, spec 105 style) | `fetchWeeklyCountSummary`, `fetchWeeklyCountLowStock`; reuse `fetchReorderForCountedOnHand` | `weeklySummary` slice (base, lowStock, suggestions); `summary.tsx` tab with P1 panels and P2/P3 "coming soon"; history-detail link; `weeklySummaryMath.ts` (P1 helpers) |
| **P2** | `supabase/migrations/20261201130000_weekly_count_purchase_overrides.sql` | table `weekly_count_purchase_overrides` + guard trigger + RLS; `set_weekly_purchase_override()` (DEFINER); `report_weekly_count_purchases()` | `fetchWeeklyCountPurchases`, `setWeeklyPurchaseOverride` | slice `purchases` + `saveWeeklyPurchaseOverride` (optimistic); P2 panel; P2 helpers in `weeklySummaryMath.ts` |
| **P3** | `supabase/migrations/20261201140000_weekly_count_usage_inputs.sql` | `report_weekly_count_usage_inputs()` | `fetchWeeklyCountUsageInputs` | slice `usageInputs`; `theoreticalUsage.ts` (client-side, unit- and yield-correct); P3 panel |

Nothing in this spec changes `report_weekly_lowstock`,
`report_reorder_for_counted_onhand`, `submit_weekly_count`,
`inventory_count_entries`, any existing policy, or the realtime publication.
No edge function is involved. Every RPC is a PostgREST RPC behind the JWT.

**Where the math lives (governing split).**
- The **server** resolves *which rows* belong to the comparison: the previous
  count, the window, the de-duplicated purchase sources, POS and waste in the
  window. It does this in SQL, and pgTAP pins it.
- The **client** turns those rows into **dollars and classifications** with
  pure helpers, using today's `costPerUnit` / `subUnitSize` / `parLevel` /
  `category` from the Zustand `inventory` slice. The spec 105 history detail
  already works this way (`countHistoryPar.ts`), and AC-G asks for jest
  coverage of exactly these helpers.
- One consequence is that a catalog cost edit arriving on the `store-{id}`
  channel re-values the summary with no refetch. That matches OQ-3 A.

---

### D-1. The window boundary rule (decision 2)

One SQL helper owns the rule, so every read RPC and the override RPC agree.

```
public.weekly_count_chain(p_count_id uuid, p_max_depth int default 52)
  returns table (depth int, count_id uuid, counted_at timestamptz, local_date date)
  language sql stable security invoker set search_path = public
```

**Definitions** (TZ is the literal `'America/New_York'`, the same as
`weekly_count_status` in `20260622090000_weekly_count_kind_and_cadence.sql:244-246`):
- **Eligible count**: `inventory_counts` row with `kind = 'weekly'` and
  `status = 'submitted'`. All weekly writes are `submitted` today; the filter
  is defensive.
- `local_date(c) = (c.counted_at at time zone 'America/New_York')::date`.
- **depth 0** is the count itself. If it is not an eligible count, the helper
  returns zero rows.
- **depth k ≥ 1**: take the eligible counts of the same store whose
  `local_date` is **strictly earlier** than depth 0's `local_date`. Keep **one
  count per local date**: the latest by `(counted_at desc, id desc)`. Order
  them by `local_date desc` and stop at `p_max_depth`.
- **Previous count** = depth 1. **Window** = `(prev.local_date, this.local_date]`,
  i.e. previous date exclusive and this date inclusive.
  `window_days = this.local_date − prev.local_date`, which is always ≥ 1.

**Architect refinement of the "Previous count" term (PM to acknowledge,
non-blocking).** The AC says "counted_at strictly earlier". The rule above is
**local-date strictly earlier**. The reasons:
1. Every purchase, POS and waste source is keyed by **date**. A same-day
   predecessor would give a 0-day window, so used $, food cost % and days on
   hand would all be undefined. The override RPC would also have to refuse a
   count the manager sees as normal.
2. Two weekly counts on one day are in practice a re-count or a split count.
   Comparing either one against the prior day's count is the useful
   comparison.
3. Because "one count per date" holds along the chain, the "not moving" streak
   (AC-P1-11) counts **weeks (dates)**, not submissions. A same-day double
   submit cannot inflate "3 weeks unchanged".

Consequences, all documented in the UI basis captions:
- **Same-day counts.** Both counts resolve the same previous count and the
  same window. Each has its own summary, and each can have its own overrides.
  Purchases in that window appear in both summaries, but never twice within
  one.
- **Partition property.** Consecutive dated counts give windows that partition
  the dates, so a purchase or sale date belongs to exactly one window along a
  chain.
- **Back-dated count splitting a window (risk accepted).** Windows are derived
  **on read**, never stored. When a count B is back-dated between A and C,
  C's next summary resolves B as its previous count, and its window shrinks
  from `(A,C]` to `(B,C]` automatically. Overrides stay keyed to C (AC-P2-4).
  To make the shrink visible, each override snapshots the previous count id
  at save time (`prev_count_id_at_save`, D-5). The read RPC returns
  `window_changed = true` when that id no longer matches. The FE shows "window
  changed since this invoice total was entered (now starts {date})" on the
  INVOICE tag. Nothing is auto-corrected.
- **Tie-break.** `(counted_at, id)` gives a deterministic order when two
  submissions share a timestamp.

Index: the chain filter `(store_id, kind, counted_at)` is served by the
existing `inventory_counts_store_kind_counted_at_idx`. No new index is needed.

ACL: `revoke all on function … from public, anon; grant execute … to authenticated;`.
Spec 097's default privileges grant EXECUTE on future functions to anon, so
this revoke must be explicit. The same applies to every function in this
spec. The helper is INVOKER, so it is RLS-clipped. Inside the DEFINER override
RPC it runs as the owner, after the RPC's own gates.

---

### D-2. P1: `report_weekly_count_summary` (value, change, overstock, not moving)

```
public.report_weekly_count_summary(p_store_id uuid, p_count_id uuid default null)
  returns jsonb
  language plpgsql stable security invoker set search_path = public
```

**Gates, in order:**
1. **First statement:** if `not auth_can_see_store(p_store_id)`, raise `42501`
   ("Not authorized for store %"). This matches `report_weekly_lowstock:76-79`.
2. `p_count_id` null means **the store's latest eligible weekly count** by
   `(counted_at desc, id desc)`. If there is none, return the empty envelope
   (`count: null`, empty arrays). This is not an error, and the FE shows
   "No weekly counts yet".
3. If `p_count_id` is given but is not an eligible weekly count of
   `p_store_id`, raise `22023` ("count % is not a weekly count of store %").

**Envelope** (all keys snake_case):
```
{
  "store_id": uuid,
  "weekly_counts": [ { "id", "counted_at", "local_date" } ],   -- picker list, newest first, limit 104
  "count":    { "id", "counted_at", "local_date" } | null,
  "previous": { "id", "counted_at", "local_date" } | null,
  "window":   { "start_exclusive": date, "end_inclusive": date, "days": int } | null,
  "chain_depth": int,       -- rows in weekly_count_chain(count, 52), including this one
  "entries": [ {
      "item_id", "item_name" (catalog name, null if unresolvable),
      "qty", "cases", "each",                 -- this count
      "prev_qty",                             -- null when not in previous count
      "unchanged_streak"                      -- ≥1; see below
  } ],
  "previous_only": [ { "item_id", "item_name", "qty" } ]   -- in previous, not in this (OQ-4 note)
}
```
- **Per-item aggregation.** There is no unique key on
  `(count_id, item_id)` (`20260513000000_inventory_counts.sql`). Rows are
  aggregated per item: `qty = sum(actual_remaining)`, and `cases` / `each` are
  sums that are null when all inputs are null. Rows with null
  `actual_remaining` are treated as **not counted**. Sum is the correct
  reading if a future layout ever counts one item in two places. Today's
  writers send one row per item (`WeeklyCount.tsx:794-812`).
- **`unchanged_streak`** is the number of leading chain rows, starting from
  depth 0, that have an entry for the item with `qty` equal (numeric
  equality) to this count's `qty`. The streak breaks at the first chain count
  where the entry is absent or differs. The cap is 52.
- The picker list uses the server's `local_date`, so labels match the window
  math whatever the browser's timezone.
- The picker list includes same-day duplicates. Each is a real count with its
  own summary.

**Client helpers** (`src/screens/cmd/sections/weeklySummary/weeklySummaryMath.ts`,
pure, jest-pinned). `item` resolves from `inventory` by `id === entry.itemId`
and `storeId === summary storeId`.
- `lineValue(qty, item) = qty × item.costPerUnit × (item.subUnitSize || 1)`.
  Returns `null` when the item is unresolved (AC-P1-4) or
  `costPerUnit` is null or ≤ 0 (AC-P1-3).
- `valueOnHand(entries, inventory) → { total, byCategory[], cantValue: { count, itemIds } }`
  (AC-P1-1/3/4/5). Category is `item.category || 'Uncategorized'`, sorted by
  $ descending.
- `changeVsLast(entries, previousOnly, inventory) → { delta, pct, bothCountedPrev, bothCountedThis, excluded: { count, value } }`
  (AC-P1-2). Both-counted means `prevQty != null`. Excluded items are
  `entries` with `prevQty == null` plus `previousOnly`, each valued from the
  count that contains it. `pct` is null when the previous side is 0.
- `classifyOverstock(entries, inventory)` (AC-P1-10): `parLevel > 0 && qty > 2 × parLevel`.
  The row carries `multiple = qty / par` and
  `aboveParValue = (qty − par) × costPerUnit × subUnitSize`.
- `classifyNotMoving(entries, chainDepth, inventory)` (AC-P1-11): returns
  `{ needsMoreCounts: chainDepth < 3, rows }`, where rows have
  `unchangedStreak ≥ 3 && qty > 0`, sorted by $ descending.
- `classifyUrgent(lowStockRows, entries, inventory)`: see D-3.

**Read-only.** No DML. pgTAP asserts that `current_stock` across the store is
byte-equal before and after the call (AC-A4).

---

### D-3. P1: urgent restock on the counted on-hand (decision 1)

**Mechanism: a sibling RPC**, the same fork spec 105 took.
`report_weekly_lowstock` is **not touched**, so its staff output and pgTAP
suite cannot change (AC-P1-7). Two alternatives were rejected:
- **Adding a defaulted `p_on_hand` parameter to `report_weekly_lowstock`.**
  That creates a second overload. A 2-argument call from the staff screen then
  matches both, and PostgREST fails with "could not choose the best candidate
  function". Avoiding that means a drop and re-create, which touches the
  staff path.
- **Using `report_reorder_for_counted_onhand` alone.** It does not expose the
  `usage_per_day` that the low-stock rule uses. Its `usage_forecasted`
  multiplies by `usage_per_portion`, a different rate. It also returns no
  vendor name.

```
public.report_weekly_count_lowstock(p_store_id uuid, p_count_id uuid)
  returns jsonb
  language plpgsql stable security invoker set search_path = public
```

The body is copied **verbatim** from
`20260630000300_report_weekly_lowstock.sql:61-327`. The header must carry the
same "a future edit to report_weekly_lowstock MUST mirror here" rule that spec
105's header carries. There are **exactly four deltas**:

| # | Delta | Detail |
|---|---|---|
| D1 | On-hand source | `scoped_items` / `item_eod` / `item_on_hand` are replaced by one CTE over **this count's** entries. It uses the same per-item aggregation as D-2 and is inner-joined to `inventory_items` (store) and `item_vendors` (≥1 link). There are no EOD, `current_stock` or caller-supplied map reads: the count id is authoritative. Items not in the count produce no row. |
| D2 | As-of anchor | `v_as_of_date := local_date(count)` and `v_today_time := (count.counted_at at time zone 'utc')::time`. The original uses `now()`; the cutoff comparison keeps its existing UTC convention but anchors on the count's own instant. The result for a historical count is then deterministic. It does not change with the time of day the summary is opened. |
| D3 | Gate | `auth_can_see_store(p_store_id)` comes first, as in the original. Then, if the count is not an eligible weekly count of this store, raise `22023`. |
| D4 | Output additions | Per item, add `par_level`, `next_vendor_id` and `next_vendor_name`. The vendor is the one whose `next_delivery_date` is the item's minimum, tie-broken by `vendors.name asc`. Also add `schedule_known` (true iff ≥1 of the item's vendors has an `order_schedule` row). The envelope adds `count_id`. All original keys and their semantics are kept. |

**Urgent classification (client, AC-P1-6/9).** Given a lowStock row and the
item, the item is urgent iff all of:
- `item.parLevel > 0`;
- `row.on_hand < item.parLevel`;
- `row.low_stock === true`.

Par comes from today's `inventory` slice, the same source as the other P1
panels. The RPC's `par_level` is used only as a cross-check in tests. Items
with no vendor link have no row, so they are never urgent (AC-P1-9).

`daysLeft = usage_per_day > 0 ? on_hand / usage_per_day : null`, where null
renders "no usage data". Sort by `daysLeft` ascending with nulls last, then by
name (AC-P1-8).

**Suggested order quantity (AC-P1-8).** Reuse spec 105 unchanged: call
`fetchReorderForCountedOnHand(storeId, { [itemId]: qty for urgent items }, count.localDate)`.
Pass the **count's** local date, not `todayIso()`, so the suggestion is "as of
the count", the same framing as the rest of the page. Skip the call when the
urgent list is empty. On failure, degrade silently with no toast, the same as
spec 105: the urgent rows still render, with "—" for the suggestion.

**Known approximation (documented, out of scope):** `usage_per_day` uses the
`pos_daily_per_item` CTE, which has no unit conversion and no yield division.
AC-P1-6 deliberately reuses that rule, and the caption reads "usage rate is
the reorder engine's 7-day estimate".

**Parity test.** In the `report_weekly_count_lowstock` pgTAP suite, the
fixture has no EOD on the count date, `current_stock` equal to each counted
qty, and vendors with `order_cutoff_time` null. With that fixture,
`report_weekly_lowstock(store, {as_of_date: count date})` and the sibling must
agree on `on_hand`, `next_delivery_date`, `days_until`, `usage_per_day`,
`projected_on_hand` and `low_stock` for every item. This is the drift guard.

---

### D-4. P2: recorded purchases and de-duplication (decision 3)

```
public.report_weekly_count_purchases(p_store_id uuid, p_count_id uuid)
  returns jsonb
  language plpgsql stable security invoker set search_path = public
```

**Gates:**
1. `auth_can_see_store(p_store_id)` first → `42501`.
2. `auth_is_privileged()` → otherwise `42501`. This is **stricter than the
   AC's store-only gate, on purpose.** `order_approvals` is privileged-read
   (`privileged_store_read_order_approvals`). A store-member staff caller
   would otherwise silently get PO-only totals, which is a false-precision
   failure (US-6). The Cmd UI is admin-only, so no real caller loses access.
3. If the count is not an eligible weekly count of this store → `22023`.
4. If the count has no previous count (first in chain) → return
   `{ count_id, window: null, vendors: [], lines: [], sales: null }`. This is
   not an error (AC-A3).

**Source (a): POs.** `purchase_orders po` with:
- `po.store_id = p_store_id`;
- `po.status in ('draft','sent')`;
- `po.reference_date > window.start_exclusive and po.reference_date <= window.end_inclusive`
  (served by the existing `idx_purchase_orders_store_reference_date`).

Join `po_items pit` and take `qty = coalesce(pit.ordered_qty,0)` and
`line_total = qty × coalesce(pit.cost_per_unit,0)`. POs with a null
`reference_date` are excluded: these are legacy rows from before spec 138, and
they cannot be dated.

**Source (b): approvals.** `order_approvals oa` with:
- `oa.store_id = p_store_id`;
- `oa.channel in ('manual','instacart','webstaurant')`;
- `oa.status in ('approved','ordered')`;
- `oa.business_date` in the window;
- **and** `not exists` a source-(a)-qualifying PO with the same
  `(store_id, vendor_id)` and `reference_date = oa.business_date` (AC-P2-2).

The lines are expanded with
`jsonb_array_elements(oa.lines) → item_id, qty_base, cost_per_counted_unit`.

**Architect refinement (PM to acknowledge, non-blocking): `pending`
approvals are excluded.** A `pending` row means the order never left the app.
The Instacart link failed to mint, or the share sheet was dismissed: see
`useStore.ts:4546-4551`, where a dismissed share does not advance the row.
This matches `report_last_order_context`, which also excludes pending.

`extension`-channel approvals are always skipped, because their PO is
counted in (a). An approval whose `channel` was moved down to `manual` while
pending, under the spec 149 fallback, is a real no-PO order. It counts unless
a same-day PO exists, and the de-dup handles that.

**Item matching (AC-P2-3).** A line is *matched* iff
`exists inventory_items where id = item_id and store_id = p_store_id`.
Unmatched lines still count toward the vendor's `recorded_total`
(AC-P2-1). They are excluded from `lines` and summarized per vendor.

**Envelope:**
```
{
  "count_id", "window": {…} | null,
  "vendors": [ {
     "vendor_id", "vendor_name",
     "recorded_total",                 -- (a)+(b), all lines incl. unmatched
     "po_count", "approval_count", "duplicate_approvals_skipped",
     "unmatched_line_count", "unmatched_total",
     "override": null | { "invoice_total", "note", "updated_by_name", "updated_at", "window_changed" }
  } ],                                  -- every vendor with ≥1 source row OR an override for this count
  "lines": [ { "vendor_id", "item_id", "qty", "recorded_total" } ],   -- matched, aggregated per (vendor,item)
  "sales": { "revenue_total", "window_days", "covered_days", "multi_import_days" }
}
```
- **Sales (AC-P2-11/12):** `Σ pos_import_items.revenue` over every line of
  `pos_imports` for the store with `import_date` in the window, whether or not
  the line is recipe-mapped (OQ-10).
  - `covered_days` = the number of distinct `import_date` values.
  - `multi_import_days` = the number of dates with more than one import.
    Nothing prevents a double import, so the FE may caption "N days have more
    than one POS import; sales may be double-counted". **Optional caption, PM
    to accept.**
- **Override** is a left join on `weekly_count_purchase_overrides` for
  `count_id = p_count_id`, read under the caller's RLS.
  `window_changed = (prev_count_id_at_save is distinct from <current previous id>)`.
- **Prod facts gate one AC choice** (see D-12 items 4-5). AC-P2-1 excludes
  `partial` and `received` POs. Receiving is retired and auto-receive is
  starved, because `expected_delivery` is NULL on drafts. Partial or received
  POs in a recent window should therefore be zero. If prod shows otherwise,
  the PM decides whether they count.

**Client P2 helpers** (`weeklySummaryMath.ts`):
- `bothCountedSet(entries)` = item ids with `prevQty != null`.
- `vendorUsedForTotals(vendor, lines, bothCounted)`: returns
  `override.invoiceTotal` when an override exists, otherwise Σ of that
  vendor's `lines.recordedTotal` where the item is both-counted.
- **Architect pin (resolves an internal inconsistency; PM to acknowledge).**
  AC-P2-7 says "used for totals shows recorded $", while AC-P2-10 requires
  used $ to use recorded $ **restricted to both-counted items**. The footer
  "purchased $ = Σ used for totals" has to equal the figure that feeds used $.
  The pin is:
  - the **recorded $** column shows the full `recorded_total` (AC-P2-1);
  - **used for totals** for a RECORDED vendor shows the restricted figure;
  - when the two differ, the secondary text reads "$X is for items counted in
    only one week".
- `usedDollars(...)` = Σ over both-counted items of (prev line value − this
  line value), at today's cost, + Σ `vendorUsedForTotals`. Items without a
  cost are dropped on both sides and counted in the can't-value note.
- `foodCostPct(used, sales)` = `sales > 0 ? round1(used / sales × 100) : null`.
  When `covered_days === 0` it renders "—".
- `foodCostBand(pct)`: `≤ TARGET_FOOD_COST_PCT_DEFAULT` → ok, `≤ 35` → warn,
  otherwise danger. Import the 30 from `src/lib/cmdSelectors.ts:591`. Add
  **one** named constant for 35 next to it (`FOOD_COST_DANGER_PCT = 35`) so
  that no bare literal sits in the component.
- `daysOnHand(valueOnHand, used, windowDays)` = `used > 0 ? round1(valueOnHand / (used / windowDays)) : null`.
- The AC-P2-10 fixture (3 items × 2 vendors, one item counted in only one
  week, one vendor overridden) is pinned in **jest** against these helpers.

**Attribution rule (risk "order vs delivery").** Orders are attributed by
order date: `reference_date` / `business_date`. `order_schedule` is not used
to shift them to a delivery date. That refinement would need a
per-vendor delivery offset at order time, which is not stored, and a
back-computation would be a guess. The basis caption reads "orders counted by
the day they were placed". The override is the correction tool.

---

### D-5. P2: the override table, trigger and RLS (decision 4)

**Table `public.weekly_count_purchase_overrides`** (the working name is
final):

| Column | Type | Notes |
|---|---|---|
| `id` | `uuid pk default gen_random_uuid()` | |
| `store_id` | `uuid not null references stores(id) on delete cascade` | Denormalized for RLS. The trigger enforces that it equals the count's store. |
| `count_id` | `uuid not null references inventory_counts(id) on delete cascade` | Counts have no client DELETE (`20260513120000_inventory_counts_consistency.sql:124-131`). Only a store cascade removes them. |
| `vendor_id` | `uuid not null references vendors(id) on delete restrict` | Same as `order_approvals.vendor_id`. It keeps a business record from vanishing with a vendor delete (spec 186). |
| `invoice_total` | `numeric(12,2) not null check (invoice_total >= 0)` | |
| `note` | `text null check (note is null or char_length(note) <= 500)` | |
| `updated_by` | `uuid null references profiles(id) on delete set null` | Server-set. `set null` keeps `delete-user` working (spec 187 precedent). |
| `updated_by_name` | `text null` | Server snapshot of `profiles.name`, trimmed. It survives the profile delete and feeds the AC-P2-7 hover. |
| `prev_count_id_at_save` | `uuid null` | **No FK.** Server snapshot of the depth-1 chain id at the last save, used for `window_changed` (D-1). |
| `created_at` / `updated_at` | `timestamptz not null default now()` | |
| | `unique (count_id, vendor_id)` | AC-P2-4. It also serves the per-count lookup, so no extra index is needed. |

**Guard trigger** `weekly_count_purchase_overrides_guard`, BEFORE INSERT OR
UPDATE, function `tg_weekly_count_purchase_overrides_guard()`.
- Posture: `security definer`, `set search_path = public`, and
  `revoke execute … from public, anon, authenticated`. This follows the
  `tg_order_approvals_guard` posture.
- The count must exist, be `kind = 'weekly'`, and have
  `store_id = new.store_id`. Otherwise raise `22023`.
- On UPDATE, `store_id`, `count_id`, `vendor_id` and `created_at` are
  immutable. A change raises `22023`.
- **Stamping (forged values ignored):**
  - when `auth.uid()` is not null, `new.updated_by := auth.uid()` and
    `new.updated_by_name := trimmed profiles.name`;
  - `new.updated_at := now()`;
  - on INSERT, `new.created_at := now()`.

  This is the `inventory_counts_set_submitted_by_trg` pattern. It makes
  `updated_by` server-truth for **every** writer, not only the RPC.

**RLS (AC-P2-6).** Enable RLS and create exactly **one** policy:
```
create policy "store_member_read_weekly_count_purchase_overrides"
  on public.weekly_count_purchase_overrides for select to authenticated
  using ((select public.auth_is_super_admin())
         or store_id = any ((select public.auth_visible_store_ids())::uuid[]));
```
- **No INSERT, UPDATE or DELETE policy** (RPC-only writes). Every direct
  client write is denied for every role, admins included. INSERT raises
  `42501` (RLS violation). UPDATE and DELETE match 0 rows with no error,
  because that is how Postgres RLS behaves.
- pgTAP asserts all three. For UPDATE and DELETE it asserts the row is
  unchanged.
- The choice of DEFINER RPC-only over INVOKER + write policies is
  deliberate. With write policies, a privileged caller could PATCH through
  PostgREST and skip the RPC's has-window and vendor-brand checks. RPC-only
  leaves one path and one error contract.
- **Lints:**
  - permissive lint (spec 053): passes with no allowlist row. The predicate
    is not trivially wide and has no OR-tail of a wide token.
  - per-row-helper lint (spec 205): passes. InitPlan form, `::uuid[]` cast,
    and the super-admin arm present.
  - permissive-OR audit: this is a new table, so there are no pre-existing
    policies to consolidate.
- **Read scope note for security-auditor:** staff store members can read
  invoice totals through PostgREST. The AC chose this (AC-P2-6), and it is
  consistent with `purchase_orders` / `po_items`, which are store-member
  readable with totals.

**Grants (spec 097).** The table inherits
`20260618000000_public_grants_explicit.sql`'s ALTER DEFAULT PRIVILEGES. That
gives anon and authenticated `select, insert, update, delete, references,
trigger`, with no TRUNCATE since spec 197. **Do not add a table-level REVOKE.**
- `public_grants_explicit.test.sql` asserts SELECT is present for all three
  roles on every public table. A revoke would need an allowlist row and a
  negative arm, and it buys nothing because RLS is the gate. This is the same
  posture as `order_approvals` (`20260801000100_order_approvals.sql:235-237`).
- anon holds SELECT but the policy is `to authenticated`, so anon sees 0 rows.

**Realtime (corrects the spec's project note).** The `supabase_realtime`
publication has been an **explicit table list** since
`20260514140000_realtime_publication_tighten.sql:42-53`, not
`FOR ALL TABLES`. The new table therefore does **not** join it. Do not add
it, because no client subscribes in v1.
- There is **no publication change** in any migration of this spec, so the
  `docker restart supabase_realtime_imr-inventory` step does **not** apply.
- If a later spec subscribes to the table, that spec adds
  `alter publication … add table` and carries the restart note.

---

### D-6. P2: `set_weekly_purchase_override` (decision 4)

```
public.set_weekly_purchase_override(
  p_count_id uuid, p_vendor_id uuid, p_invoice_total numeric, p_note text default null
) returns jsonb
language plpgsql volatile security definer set search_path = public
```
ACL: `revoke all … from public, anon; grant execute … to authenticated;`.

**Order of checks.** Every refusal happens before any write.

| # | Check | Error |
|---|---|---|
| 1 | `not auth_is_privileged()` | `42501` 'not authorized to set purchase overrides' |
| 2 | `p_count_id` or `p_vendor_id` null | `22023` 'count and vendor are required' |
| 3 | Count row not found (definer read) | `42501` 'Not authorized for count %'. The same code as #4, so a stranger cannot probe whether an id exists. |
| 4 | `not auth_can_see_store(count.store_id)` | `42501` 'Not authorized for count %' |
| 5 | `count.kind <> 'weekly'` or `status <> 'submitted'` | `22023` 'count % is not a weekly count' |
| 6 | No depth-1 row in `weekly_count_chain(p_count_id, 1)` | `22023` 'first weekly count has no comparison window' |
| 7 | Vendor not found, or `vendors.brand_id <> stores.brand_id` of the count's store | `22023` 'vendor % is not in this store''s brand' |
| 8 | `p_invoice_total` is not null and is `< 0`, `NaN`, `±Infinity`, or `> 9999999999.99` | `22023` 'invoice_total must be a finite amount between 0 and 9999999999.99' |
| 9 | `p_note` longer than 500 characters after trimming | `22023` 'note must be 500 characters or fewer' |

**AC wording correction (PM to acknowledge).** AC-P2-5 says a *non-numeric*
amount raises `22023`. With a `numeric` parameter, PostgREST and the type
system reject a non-numeric value with `22P02` before the function body runs.
- The client validates the input as a finite number first, so the user never
  sees this.
- pgTAP covers the `22023` cases in row 8.
- Taking `text` to force `22023` would be an unusual contract for no user
  benefit.

**Writes:**
- **Set** (`p_invoice_total` not null):
  `insert … (store_id = count.store_id, count_id, vendor_id, invoice_total = round(p_invoice_total, 2), note = nullif(btrim(p_note), ''), prev_count_id_at_save = <depth-1 id>) on conflict (count_id, vendor_id) do update set invoice_total, note, prev_count_id_at_save`.
  The trigger stamps `updated_by` and `updated_at`. The insert is a single
  statement, so it is race-safe. The function returns the row as
  `{ count_id, vendor_id, invoice_total, note, updated_by_name, updated_at, window_changed: false, cleared: false }`.
- **Clear** (`p_invoice_total` null) **deletes the row**, so the vendor falls
  back to recorded $. It returns `{ count_id, vendor_id, cleared: true }`.
  Clearing when no row exists is an idempotent no-op that returns the same
  shape.
  - **Why delete rather than a nullable column:** AC-P2-4 fixes
    `invoice_total not null`. A null-valued row would also make "has an
    override" a two-field test everywhere.
- **Trail for set and clear.** Spec 186 treats overrides as business records,
  and a delete loses the prior figure. The RPC therefore writes one
  `audit_log` row per set and per clear:
  - `store_id` = the count's store, `user_id = auth.uid()`;
  - `action` = `'Weekly purchase override set'` or
    `'Weekly purchase override cleared'`;
  - `item_ref` = vendor name, `value` = new total (or empty);
  - `detail` = count local date and previous total.

  The dev confirms the `audit_log` column types and that neither action
  string collides with spec 170's restrictive `audit_log` action lists. This
  trail lives inside the existing 90-day `audit_log` horizon, which spec 186
  accepted.

Self-guard and last-of-role guard do not apply: the RPC targets no profile.

---

### D-7. P3: theoretical usage (decision 5)

**Decision: the unit- and yield-correct calculation lives on the client**, in
a new pure module `src/screens/cmd/sections/weeklySummary/theoreticalUsage.ts`.
The server supplies only the window's raw inputs. The reasons:
1. AC-P3-2 demands "the same conversion rules as `getIngredientLineCost`".
   Those rules are TypeScript:
   - `getConversionFactor` / `smartToBase` in `src/utils/unitConversion.ts:106,155`;
   - the `ingredient_conversions` fallback;
   - prep-recipe **version resolution** through `getPrepRecipe`
     (`isCurrent` / `parentId`, `useStore.ts:5203-5215`), which no SQL path
     does today.

   Porting all of that to SQL would create a second copy that drifts, which
   is exactly the problem this spec documents in `pos_daily_per_item`.
   Calling the same TS primitives is the only way to make "same rules" hold
   by construction.
2. Recipes, prep recipes, conversions and the store's inventory are already in
   the Zustand store for the selected store and brand. There is no extra
   fetch.
3. Volume is trivial: on the order of 10² recipes × 10² items per window.

**Server input RPC (P3 migration):**
```
public.report_weekly_count_usage_inputs(p_store_id uuid, p_count_id uuid)
  returns jsonb   -- stable, security invoker, set search_path = public
```
Gates: `auth_can_see_store` first → `42501`; not an eligible weekly count →
`22023`; first count → `window: null` and empty arrays. Envelope:
```
{ "count_id", "window": {…} | null,
  "recipes_sold": [ { "recipe_id", "qty_sold" } ],      -- Σ qty_sold, recipe_id not null AND recipe_mapped, import_date in window
  "unmapped":     { "line_count", "qty_sold", "revenue" },
  "waste":        [ { "item_id", "unit", "quantity" } ] -- Σ per (item_id, unit), store-local logged date in window
}
```
**Waste window (sargable form).** `logged_at >= ((start_exclusive + 1)::timestamp at time zone 'America/New_York')`
and `logged_at < ((end_inclusive + 1)::timestamp at time zone 'America/New_York')`.

**Client algorithm (pure, jest-pinned).**

`resolveCountedQty(qty, unit, item, conversions) → number | { unconvertible: reason }`
mirrors the branches of `getIngredientLineCost` (`useStore.ts:5293-5333`):

| Branch | Condition | Counted qty |
|---|---|---|
| B1 | `unit === item.unit` | `qty` |
| B2a | `item.subUnitUnit` set and `f = getConversionFactor(unit, subUnitUnit)` ≠ null | `qty × f ÷ subUnitSize` |
| B2b | `item.subUnitUnit` empty and `f = getConversionFactor(unit, item.unit)` ≠ null | `qty × f` |
| B2c | `subUnitUnit` set, first factor null, `f = getConversionFactor(unit, item.unit)` ≠ null | `qty × f` |
| B3 | `ingredient_conversions` row for `item.catalogId` or `item.id` with `conversionFactor > 0` | `smartToBase(qty, unit).quantity ÷ conversionFactor` |
| — | none of the above | `unconvertible` |

- Item resolution follows `getIngredientLineCost`'s order exactly:
  1. `catalogId` + store;
  2. `id`;
  3. name + store.
- **Parity jest test (the drift guard).** For branches B1, B2a, B2b, B2c and B3:
  `resolveCountedQty × costPerUnit × subUnitSize === getIngredientLineCost(ing)`,
  within float tolerance.
- **B2c (and B2b with `subUnitSize > 1`) fixed by spec 213 (2026-12-01).**
  `getIngredientLineCost` used to price the counted quantity in these branches
  at the per-each cost without `× subUnitSize`. It now bridges, so no parity
  exception is needed. See [specs/213-recipe-line-cost-counted-unit-bridge.md](213-recipe-line-cost-counted-unit-bridge.md).

**Per-portion flattening** of a menu recipe `r` (from `recipes` in the store):
- **Raw lines:** each line's `resolveCountedQty` is credited to the item.
- **Prep items:** resolve `sub = getPrepRecipe(prep.prepRecipeId)`.
  - `portions = prep.unit === sub.yieldUnit ? prep.quantity : prep.quantity × getConversionFactor(prep.unit, sub.yieldUnit)`.
  - If the factor is null → unconvertible ("prep unit doesn't match yield
    unit").
  - If `!(sub.yieldQuantity > 0)` → unconvertible ("prep recipe has no
    yield"). This is **stricter than `getRecipeCost`**, which silently
    assumes the units match and has a legacy yield fallback. AC-P3-2 requires
    convert-or-exclude.
  - `multiplier = portions ÷ sub.yieldQuantity`.
  - Each raw ingredient of `sub` contributes
    `multiplier × resolveCountedQty(ing)`.
  - Each `type === 'prep'` ingredient recurses with the same rule. The walk
    has a cycle guard and a depth cap of 5, matching the SQL engines.
- **Theoretical(item)** = Σ over `recipes_sold` of `qty_sold × perPortion(recipe, item)`,
  plus Σ over the item's `waste` rows of `resolveCountedQty(quantity, unit)`.
  An unconvertible waste unit sends the item to "can't compare" (AC-P3-3).

**"Can't compare" scope (architect pin, PM to acknowledge).** An item is
excluded when an unconvertible line sits in a recipe that **sold in the
window** (`qty_sold > 0`), or in one of the item's waste rows. An
unconvertible line in a recipe that did not sell cannot affect the number, so
it does not exclude the item. The list shows the offending recipe or prep
name (AC-P3-2).

**Per-item gap (AC-P3-1/4):**
- `actual = prevQty + Σ lines(item).qty − qty`. The P2 `lines` are recorded
  quantities across all vendors, and overrides are never used (AC-P2-9).
- `gapQty = actual − theoretical`.
- `gap$ = gapQty × costPerUnit × subUnitSize`.
- Only both-counted items are ranked. Items with no cost go to the
  can't-value note.
- Rank by `|gap$|`, take the top 10, and add a footer with Σ `|gap$|` over
  all ranked items.

P3 depends on the P2 `fetchWeeklyCountPurchases` payload for `lines` and
`sales` (coverage caption, AC-P3-5), so **P3 cannot ship before P2**.

**Extra captions (US-6).**
- Sold lines whose `recipe_id` is not in the loaded `recipes`: "N sold items
  use a recipe that isn't loaded".
- Unmapped POS lines: "$X of sales isn't mapped to a recipe, so its usage
  is missing from 'expected'".
- Theoretical uses **today's** recipe and current prep versions, the same as
  "today's cost". This goes in the basis caption.

---

### D-8. `src/lib/db.ts` surface

Add these in a new `// ─── WEEKLY COUNT SUMMARY (Spec 212) ───` block next to
`fetchReorderForCountedOnHand`. Every helper goes through
`useInflight.getState().track(..., { kind, label })`, uses `.abortSignal(signal)`,
and **throws** on error. These are reads where an empty result would be a
false statement, the same posture as `fetchItemsLastCounted` (`db.ts:1486-1495`).
Mapping is snake → camel through local `mapWeekly*` helpers. The types go in
`src/types/index.ts`.

```ts
// P1
fetchWeeklyCountSummary(storeId: string, countId?: string | null): Promise<WeeklyCountSummaryPayload>
fetchWeeklyCountLowStock(storeId: string, countId: string): Promise<WeeklyCountLowStockRow[]>
// (reuse) fetchReorderForCountedOnHand(storeId, onHandByItemId, count.localDate)

// P2
fetchWeeklyCountPurchases(storeId: string, countId: string): Promise<WeeklyCountPurchasesPayload>
setWeeklyPurchaseOverride(input: {
  countId: string; vendorId: string; invoiceTotal: number | null; note?: string | null;
}): Promise<WeeklyPurchaseOverride | null>          // null ⇔ cleared; kind: 'write'

// P3
fetchWeeklyCountUsageInputs(storeId: string, countId: string): Promise<WeeklyCountUsageInputs>
```
Type sketch (camelCase of the D-2, D-3, D-4 and D-7 envelopes):
- `WeeklyCountRef { id; countedAt; localDate }`.
- `WeeklyCountWindow { startExclusive; endInclusive; days }`.
- `WeeklyCountSummaryEntry { itemId; itemName: string | null; qty; cases: number | null; each: number | null; prevQty: number | null; unchangedStreak }`.
  **Never** write `prevQty ?? 0`. `null` means "not counted last week",
  which is semantically different from 0, the same hazard spec 151 R-10 names
  (`db.ts:5062-5066`).
- `WeeklyCountLowStockRow { itemId; itemName; unit; onHand; parLevel; nextDeliveryDate; daysUntil; usagePerDay; projectedOnHand; lowStock; nextVendorId: string | null; nextVendorName: string | null; scheduleKnown }`.
- `WeeklyPurchaseOverride { countId; vendorId; invoiceTotal; note: string | null; updatedByName: string | null; updatedAt; windowChanged }`.
- `WeeklyCountPurchaseVendor`, `WeeklyCountPurchaseLine`, `WeeklyCountSales`,
  `WeeklyCountPurchasesPayload`, `WeeklyCountUsageInputs`.

The `setWeeklyPurchaseOverride` client pre-check rejects a non-finite or
negative number before calling. It also passes `p_note: note ?? null`.

No component calls `supabase` directly. The new code is not in any CLAUDE.md
carve-out.

---

### D-9. Frontend store impact (`src/store/useStore.ts`)

A new slice, with all derived numbers computed in components through the pure
helpers (`useMemo`) and never stored:
```ts
weeklySummary: {
  storeId: string | null; countId: string | null;
  status: 'idle' | 'loading' | 'ready' | 'error';
  base: WeeklyCountSummaryPayload | null;                    // P1
  lowStock: WeeklyCountLowStockRow[] | null;                 // P1
  suggestions: Record<string, CountedReorderItem> | null;    // P1 (spec 105)
  purchases: WeeklyCountPurchasesPayload | null;             // P2
  usageInputs: WeeklyCountUsageInputs | null;                // P3
  panelErrors: { lowStock?: true; purchases?: true; usageInputs?: true };
  savingVendorIds: string[];
};
loadWeeklySummary(storeId: string, countId?: string | null): Promise<void>;
saveWeeklyPurchaseOverride(vendorId: string, invoiceTotal: number | null, note?: string | null): Promise<boolean>;
clearWeeklySummary(): void;   // called on store switch
```
- **Load order.**
  1. `base` is fetched first, because it resolves the count id when none is
     given.
  2. Then `lowStock`, `purchases` (P2) and `usageInputs` (P3) run in
     parallel.
  3. `suggestions` runs after `lowStock` and only when the urgent set is
     non-empty.
  - Failure handling: a `base` failure sets `status: 'error'` and calls
    `notifyBackendError('Load weekly summary', e)` once. A panel failure sets
    that panel's `panelErrors` flag and calls `notifyBackendError` once. A
    `suggestions` failure is silent (spec 105 posture).
- **Stale-landing guard.** Use a module-level `weeklySummaryGen` counter,
  following the spec 176 / 209-211 discipline. Each load captures the
  generation. After every `await`, it drops the result if the generation, the
  `storeId` or the `countId` has moved on. Switching the picker or the store
  must never let an older count's payload land.
- **AC-A2.** With "All stores" (`__all__`) or no store selected, the tab
  renders the prompt and never calls `loadWeeklySummary`. Assert in a
  component test that no db mock is called.
- **Optimistic-then-revert (AC-P2-8).** `saveWeeklyPurchaseOverride`:
  1. snapshots the vendor's current `override`, or the vendor's absence for
     "add vendor";
  2. writes the optimistic value immediately:
     `{ invoiceTotal, note, updatedByName: currentUser.name, updatedAt: now, windowChanged: false }`,
     or `null` for a clear, inserting a `recordedTotal: 0` vendor row if it
     was absent;
  3. calls `db.setWeeklyPurchaseOverride`;
  4. on success, replaces the value with the server row, if the summary still
     shows the same `countId`;
  5. on failure, restores the snapshot, again only if it is the same
     `countId`, and calls `notifyBackendError('Save invoice total', e)`;
  6. returns `false`.

  Used $, food cost % and days on hand recompute automatically, because they
  are derived from `purchases`. There is no page reload.
- **Re-focus.** The tab reloads on focus and when the section's existing
  `refreshTick` bumps (D-10).
- **Placement.**
  - The tab body goes in `src/screens/cmd/sections/weeklySummary/WeeklyCountSummary.tsx`,
    mounted as `summary.tsx` after `weekly.tsx` in
    `InventoryCountSection.tsx` (tab lists near lines 1371 and 1397).
  - The `isAllOrEmpty` guard near line 1364 must let the tab render its own
    "select a store" prompt rather than the generic block.
  - The history-detail link appears only for `kind === 'weekly'` rows.
  - One component serves both platforms, stacked under `useIsPhone()`
    (AC-A6). The override input is a `TextInput` with
    `keyboardType="decimal-pad"`.
  - Colors come from `useCmdColors()` tokens only.

---

### D-10. Realtime impact

- **No new subscription and no publication change** (D-5). The publication
  restart step does not apply to any of the three migrations.
- **New weekly count:** `inventory_counts` is already published, and
  `InventoryCountSection` already subscribes on its section-local
  `store-{id}-inv-counts` channel (`InventoryCountSection.tsx:461-482`),
  bumping `refreshTick`. The summary tab reuses that tick: it reloads the
  picker, and reloads the summary if it is showing "latest". It is not on the
  `store-{id}` / `brand-{id}` channels.
- **Cost, par and category edits:** `inventory_items` / `catalog_ingredients`
  changes replay on `store-{id}` / `brand-{id}` through `useRealtimeSync` into
  the `inventory` slice. The summary re-values without a refetch, because $ is
  computed client-side.
- **POs, approvals, POS imports and waste** do not live-update the summary.
  They are picked up on the next focus or reload. That is acceptable for a
  week-in-review page.

---

### D-11. pgTAP and jest plan (maps to section G)

New suites under `supabase/tests/`:
- `weekly_count_chain.test.sql`. Previous-count resolution:
  - the correct prior count;
  - none for the first count;
  - other stores ignored;
  - non-weekly kinds ignored;
  - a **same-day pair** resolving to the prior date;
  - a **back-dated insert** re-deriving C's previous count to B;
  - the `(counted_at, id)` tie-break.
- `report_weekly_count_summary.test.sql`:
  - gates: non-member → `42501`, wrong store or non-weekly → `22023`;
  - null count id → latest; no counts → empty envelope;
  - duplicate-entry sum and null `actual_remaining` skipped;
  - `unchanged_streak` breaking on absent and changed entries;
  - `previous_only`;
  - `current_stock` unchanged;
  - `has_function_privilege` false for anon.
- `report_weekly_count_lowstock.test.sql`:
  - the D-3 parity fixture against `report_weekly_lowstock`;
  - the as-of anchor on the count date, not `now()`;
  - only counted items present;
  - next vendor name and tie-break;
  - gates, read-only and anon revoke.
- `weekly_count_purchase_overrides.test.sql`:
  - RPC gates: staff member → `42501`, non-member admin → `42501`, unknown
    count → `42501`;
  - every `22023` row in D-6 (non-weekly, first count, foreign-brand vendor,
    negative, NaN, Infinity, overflow, long note);
  - `updated_by` and `updated_by_name` server-set: a forged `updated_by` in
    a postgres-role direct insert run under JWT claims is overwritten by the
    trigger;
  - upsert on `(count_id, vendor_id)` leaves one row with the second value;
  - a clear deletes the row, and a repeat clear is a no-op;
  - `prev_count_id_at_save` snapshot;
  - one `audit_log` row per set and per clear;
  - RLS: a store member can SELECT; a non-member cannot; a direct INSERT by
    staff and by admin → `42501`; a direct UPDATE or DELETE leaves the row
    unchanged.
- `report_weekly_count_purchases.test.sql`:
  - the **AC-P2-2 fixture**: one PO, one manual approval on a different day,
    and one approval duplicating the PO's `(store, vendor, date)`. Only the PO
    and the non-duplicate approval count;
  - extension channel skipped, pending skipped, cancelled PO excluded;
  - window edges: a source on the previous count's date excluded, one on this
    count's date included;
  - unmatched-line accounting, sales and coverage, `multi_import_days`;
  - the `window_changed` flag;
  - the privileged gate (staff → `42501`).
- `report_weekly_count_usage_inputs.test.sql`:
  - POS and waste window edges, including the America/New_York midnight
    boundary for `logged_at`;
  - unmapped bucket;
  - gates and read-only.
- **Unchanged and must stay green:** `report_weekly_lowstock.test.sql`,
  `report_reorder_for_counted_onhand.test.sql`,
  `permissive_policy_lint.test.sql`, `rls_per_row_helper_lint.test.sql`,
  `public_grants_explicit.test.sql`, `public_no_client_truncate.test.sql`.

jest:
- `weeklySummaryMath.test.ts`:
  - sub-unit bridge;
  - OQ-4 exclusion;
  - overstock at 2×;
  - not-moving with `chainDepth < 3`;
  - urgent classification;
  - band edges 30.0 / 30.1 / 35.0 / 35.1;
  - the AC-P2-10 fixture;
  - the restricted "used for totals";
  - days on hand ≤ 0 → null.
- `theoreticalUsage.test.ts`:
  - each resolver branch;
  - the **parity test** against `getIngredientLineCost` across every branch
    (B2c is fixed by spec 213, so it has no exception);
  - prep `yield_quantity ≠ 1` and recipe unit ≠ counted unit (AC-P3-2);
  - unconvertible → can't-compare with the recipe name;
  - waste in another unit (AC-P3-3);
  - unsold unconvertible recipe does not exclude.
- Component tests:
  - "All stores" fires no RPC;
  - RECORDED vs INVOICE tag plus secondary recorded $;
  - failed save reverts and toasts;
  - first-count state hides the inputs.
- Per MEMORY: also run `npm run typecheck:test` and the full `npx jest`.

---

### D-12. Prod facts for main Claude to check before fixtures are sized (read-only, via MCP)

1. Weekly counts per store: count, min/max `counted_at`, and how many stores
   have ≥2 and ≥3.
2. Same-local-date pairs of weekly counts per store. This sizes the D-1
   refinement.
3. Back-dated weekly counts: rows where `counted_at` differs from
   `submitted_at` / `created_at` by more than 1 day.
4. `inventory_count_entries` duplicates per `(count_id, item_id)` on weekly
   counts, and rows with null `actual_remaining`.
5. `purchase_orders` with `status in ('partial','received')` and
   `reference_date` ≥ the earliest weekly count date. **If any exist, the PM
   decides whether AC-P2-1 should count them** (D-4).
6. `purchase_orders` with a null `reference_date` created after the earliest
   weekly count.
7. More than one non-cancelled PO per `(store_id, vendor_id, reference_date)`.
   This is a double-count risk that the AC's source (a) would not de-dup.
8. `order_approvals` by `channel` × `status`, and how many would be de-duped
   against a same-day PO.
9. `pos_imports` with more than one import per `(store_id, import_date)`.
   This decides whether the optional `multi_import_days` caption is worth
   showing.
10. `prep_recipes` (current versions) with `yield_quantity <= 0`.
11. `waste_log` rows whose `unit` differs from the item's catalog `unit`.
12. Confirm prod's `supabase_realtime` membership still matches the explicit
    list. This confirms the D-5 / D-10 claim.

**Results (main Claude, prod read-only, 2026-11-30; local dates in America/New_York):**
1. Only two stores have any weekly counts. Kenyon has 3 (2026-11-14 → 2026-11-27) and Towson has 1 (2026-07-02). The other five stores have 0. Every one is `status = submitted`. So Kenyon is the only store with a comparison today. It is also the only store where "not moving" can show anything.
2. No same-day pairs.
3. No back-dated counts (all within 1 day of `submitted_at` / `created_at`).
4. No duplicate `(count_id, item_id)` entries. 597 weekly entries in total, with 0 null `actual_remaining`.
5. No `partial` / `received` POs since the first weekly count. The only POs created since then are 11, all `draft`, each with a `reference_date`.
6. None with a null `reference_date`.
7. No store / vendor / date has more than one non-cancelled PO.
8. There is one `order_approvals` row (`manual` / `ordered`), and it has no same-day PO to de-dup against.
9. No store has more than one POS import on the same day, so the `multi_import_days` caption is not needed for current data.
10. No current prep recipe has `yield_quantity <= 0` or null.
11. Every `waste_log.unit` matches its catalog unit.
12. The realtime publication is the explicit 12-table list (catalog_ingredients, eod_submissions, ingredient_conversions, inventory_counts, inventory_items, item_vendors, notifications, prep_recipes, purchase_orders, recipes, vendors, waste_log). This confirms D-10: the new table is not added.

---

### D-13. Risks and tradeoffs

- **Verbatim-copy drift (P1).** `report_weekly_count_lowstock` copies
  `report_weekly_lowstock`. A future edit to one must be mirrored in the
  other. The header comment and the D-3 parity test are the guard. Spec 105
  accepted the same cost.
- **Two usage calculations disagree by design.** P1 urgent uses the
  approximate `pos_daily_per_item` rate (AC-P1-6). P3 uses the correct
  client calculation, so the two will differ visibly on the same page. The
  P1 caption names its basis. A follow-up spec should converge
  `pos_daily_per_item`, `computeCogs*` and `report_run_cogs`, and fix the B2c
  costing bug (D-7).
- **P3 correctness depends on client data being loaded.** `recipes`,
  `prepRecipes`, `ingredientConversions` and `inventory` must be loaded for
  the summary store. The tab only renders for a selected store, which is
  `currentStore`, so this holds. Assert `inventory` belongs to the summary's
  `storeId` before computing, and otherwise show the loading state.
- **Date refinements need PM acknowledgement:**
  - D-1 previous count = date-strict;
  - D-4 pending approvals excluded;
  - D-4 used-for-totals restricted;
  - D-6 `22P02` for non-numeric input;
  - D-7 can't-compare scope.

  None blocks the build. Each is the reading most consistent with the ACs as
  a whole.
- **Override vs window shift.** Handled visibly (`window_changed`), not
  automatically. That is the accepted risk.
- **Migration ordering.**
  - P2 depends on P1 (`weekly_count_chain`).
  - P3 depends on P1 and, at the UI level, on P2's `lines` and `sales`.
  - Ship in order P1 → P2 → P3.
  - Each migration is additive. Rollback is a hand-written drop of its own
    functions and table, not a migration file, because the drift gate would
    trip.
  - **Prod apply:** MCP `execute_sql`, then insert the exact version into
    `supabase_migrations.schema_migrations`, then verify the functions by
    normalized md5 (MEMORY), then push to `main`. Otherwise
    `db-migrations-applied` goes red.
- **Performance.** Every query is single-store and window-bounded, on
  existing indexes:
  - `inventory_counts_store_kind_counted_at_idx`;
  - `idx_purchase_orders_store_reference_date`;
  - `order_approvals_store_vendor_date_uidx`.

  The lowstock sibling costs the same as `report_weekly_lowstock`. On the
  286 KB seed and prod's roughly 900 items this is well under 100 ms. No new
  indexes. If `pos_imports` or `waste_log` window scans show up slow, use the
  spec 205 EXPLAIN-as-admin trick before adding an index.
- **Edge-function cold start.** Not applicable. No edge function.
- **Payload.** The P1 envelope is one row per counted item plus the
  previous-only rows, plus at most 104 picker refs. The streak is computed
  server-side, so there is no N-count entry history on the wire.

---

## Handoff
next_agent: backend-developer, frontend-developer
prompt: Implement against the design in this spec, phase by phase (P1 first;
  P2 then P3 only after P1 is reviewed, unless the owner says otherwise).
  backend-developer owns the three migrations and their pgTAP suites (D-1..D-7,
  D-11). frontend-developer owns db.ts helpers + types (D-8), the useStore
  weeklySummary slice (D-9), the summary.tsx tab, weeklySummaryMath.ts and
  theoreticalUsage.ts with their jest suites. Before sizing fixtures, ask main
  Claude for the D-12 prod facts. Surface any D-13 PM-acknowledgement item that
  turns out to matter. After implementation, set Status: READY_FOR_REVIEW and
  list files changed under ## Files changed.
payload_paths:
  - specs/212-weekly-count-summary.md

---

## Files changed

### Phase 1, backend half (backend-developer, 2026-11-30)

Status stays `READY_FOR_BUILD`: the P1 frontend half (D-8 `db.ts` helpers +
types, D-9 store slice, `summary.tsx` tab, `weeklySummaryMath.ts` + jest) is
still pending. P2 and P3 migrations are not built.

**Migrations**
- `supabase/migrations/20261201120000_weekly_count_summary.sql` (new):
  `weekly_count_chain(uuid, int)`, `report_weekly_count_summary(uuid, uuid)`,
  `report_weekly_count_lowstock(uuid, uuid)`. All `stable security invoker`,
  `set search_path = public`, `revoke all … from public, anon` +
  `grant execute … to authenticated`. No table, policy or publication change.
  `report_weekly_lowstock` is untouched.

**pgTAP (`supabase/tests/`)**
- `weekly_count_chain.test.sql` (new, 21 assertions)
- `report_weekly_count_summary.test.sql` (new, 24 assertions)
- `report_weekly_count_lowstock.test.sql` (new, 18 assertions, including the
  D-3 parity arm against `report_weekly_lowstock`)

**Implementation notes for reviewers**
- D-3 D4 `schedule_known` uses spec 105's definition (`bool_or(days_offset is
  not null)` over the item's vendors, i.e. at least one usable
  `order_schedule.delivery_day` for this store). For any row with a non-null
  `delivery_day` that is the same as "has an `order_schedule` row".
- `next_vendor_name` tie-break is `vendors.name asc`, then `vendors.id asc`
  for determinism.
- `unchanged_streak` is capped at 52 (`least(…, 52)`). The chain holds up to
  53 rows (depth 0..52), so `chain_depth` can be 53.
- The empty envelope (store has no weekly count) carries `chain_depth: 0`
  and the (empty) `weekly_counts` picker list.

### Phase 1, frontend half (frontend-developer, 2026-11-30)

Status set to `READY_FOR_REVIEW` for **P1 only** (backend half above + this
frontend half). P2 and P3 are not built; their panels render as reserved
"COMING SOON" placeholders.

**New**
- `src/screens/cmd/sections/weeklySummary/weeklySummaryMath.ts`: pure P1
  helpers (`buildItemIndex`, `unitCost`, `lineValue`, `valueOnHand`,
  `changeVsLast`, `classifyOverstock`, `classifyNotMoving`, `classifyUrgent`,
  `urgentOnHandMap`, formatters). Value = qty × costPerUnit × subUnitSize at
  today's cost; no-cost and unresolved items are left out of $ and counted in
  the can't-value note.
- `src/screens/cmd/sections/weeklySummary/WeeklyCountSummary.tsx`: the
  `summary.tsx` tab body. One component for web + native; panels stack in a
  single column under `useIsPhone()`; count picker is a chip row (no
  `<select>`); colors from `useCmdColors()` only; all strings through the
  catalog.
- `src/screens/cmd/sections/weeklySummary/__tests__/weeklySummaryMath.spec212.test.tsx`
  (25 tests): sub-unit bridge, can't-value, category sort, OQ-4 exclusion,
  `prevQty: null` never read as 0, overstock 2× edge, not-moving with
  chainDepth < 3, urgent rule (today's par, low_stock, sort), formatters.
- `src/screens/cmd/sections/weeklySummary/__tests__/WeeklyCountSummary.spec212.test.tsx`
  (8 tests): "All stores" / no store fires no RPC (AC-A2), no-counts state,
  first-count state (AC-A3), full fixture $ figures + every panel, picker
  selection, base-failure state.
- `src/store/useStore.weeklySummary.spec212.test.ts` (16 tests): load order,
  suggestions as of the count's local date and skipped when nothing is urgent,
  empty envelope, error / panel-error / silent-suggestion paths, and the
  stale-landing guard (older base, older failure, clear, late low-stock,
  same-view refresh, cross-store).

**Modified**
- `src/types/index.ts`: `WeeklyCountRef`, `WeeklyCountWindow`,
  `WeeklyCountSummaryEntry`, `WeeklyCountPreviousOnlyEntry`,
  `WeeklyCountSummaryPayload`, `WeeklyCountLowStockRow`, `WeeklySummaryState`.
- `src/lib/db.ts`: `fetchWeeklyCountSummary`, `fetchWeeklyCountLowStock` +
  local mappers in a new `WEEKLY COUNT SUMMARY (Spec 212)` block. Both go
  through `useInflight.track` + `.abortSignal`, and throw on error. Nullable
  numerics stay null (`prev_qty`, `cases`, `each`, `days_until`).
- `src/store/useStore.ts`: `weeklySummary` slice (P1 fields only: base,
  lowStock, suggestions, panelErrors.lowStock), `loadWeeklySummary`,
  `clearWeeklySummary`, module-level `weeklySummaryGen` stale guard, idle
  slice in the initial state and in `SIGNED_OUT_DATA_RESET`.
- `src/screens/cmd/sections/InventoryCountSection.tsx`: `summary.tsx` tab after
  `weekly.tsx` in both tab lists; the no-store guard exempts `summary.tsx` so
  the tab shows its own prompt; summary selection is tagged with its store so a
  store switch falls back to "latest" in the same render; history detail shows
  `VIEW SUMMARY →` for `kind === 'weekly'` only; phone tier opens the same
  summary component from the worksheet with a back chip.
- `src/screens/cmd/sections/phone/PhoneWeeklyCount.tsx`: optional
  `onOpenSummary` in the model; renders a `Σ SUMMARY` chip in the export row
  only when provided (existing callers and tests unchanged).
- `src/i18n/en.json`, `src/i18n/es.json`, `src/i18n/zh-CN.json`:
  `section.inventoryCount.summary.*` (63 keys each, parity test green).

**Frontend notes for reviewers**
- **Phone reach (design gap, please confirm).** At the phone tier (web < 768
  and all native) `InventoryCountSection` returns `PhoneWeeklyCount` before any
  tab strip renders (spec 144), so the `summary.tsx` tab alone is unreachable
  there. To meet AC-A6 without a separate phone screen, the worksheet's export
  row gets a `Σ SUMMARY` chip that swaps in the same `WeeklyCountSummary`
  component (stacked) with a `← BACK TO COUNT` chip.
- **Slice scope.** `purchases`, `usageInputs`, `savingVendorIds`,
  `saveWeeklyPurchaseOverride` and the P2/P3 `panelErrors` flags from D-9 are
  not added yet; P2/P3 extend the slice with their own types.
- **Store switch.** `clearWeeklySummary` is called by the tab when it sees no
  single store; the slice is tagged with `storeId` / `countId` and the
  component renders it only when the tags match, so it is not added to the
  `loadFromSupabase` switch block.
- **"All stores" in the live UI.** `setCurrentStore` redirects `__all__` to
  the first visible store (useStore.ts, spec "Legacy All Stores mode is
  gone"), so AC-A2 cannot be reached in the browser today. It is covered by the
  jest component test and the store test (no RPC for `''` / `__all__`).
- **Counted on-hand display.** "2 cs + 3 lb (27 lb)" when at least one full
  case was recorded, otherwise the total only.


### Phase 1, fix round 1 (frontend-developer, 2026-11-30)

Applies the owner-approved "before shipping P1" items from
`specs/212-weekly-count-summary/reviews/release-proposal.md`. Status stays
`READY_FOR_REVIEW` (P1 only). The "can wait until before P2" items (component
split, `phoneSummaryOpen` → `tabId`, caption tests, toast-on-transition, nits,
spec amendments) are NOT done.

**Modified**
- `src/store/useStore.ts`:
  - SF-1 / G-2: `loadWeeklySummary` picks the spec 105 suggestion fetch set
    from the low-stock RPC's own rows (`lowStock && parLevel > 0 && onHand <
    parLevel`, keyed to `onHand`), not from the client `inventory` slice.
    The runtime import of `weeklySummaryMath` (and its wrong "types-only"
    comment) is removed; the store no longer imports from `src/screens/`.
  - G-1: `logout` and `handleSessionLost` bump `weeklySummaryGen` next to the
    `SIGNED_OUT_DATA_RESET` spread, so a load in flight at sign-out drops its
    result. `reorderRequestGen` is left alone (out of scope).
- `src/types/index.ts`: `WeeklyCountLowStockRow.parLevel` doc comment now
  says it picks the suggestion fetch set (was "cross-check only").
- `src/screens/cmd/sections/weeklySummary/WeeklyCountSummary.tsx`:
  - SF-2: renders the existing loading state until the active store's
    inventory has loaded: `inventoryLoadStatus === 'loaded' && switching ===
    null` (both written by `loadFromSupabase` / `setCurrentStore`; same-store
    realtime reloads touch neither, so no flicker). A `'failed'` inventory
    read also stays on the loading state rather than valuing against it.
  - M-1 follow-on: the urgent row's next-delivery date gets an "(est.)"
    marker when `!scheduleKnown`.
- `src/screens/cmd/sections/weeklySummary/weeklySummaryMath.ts`: `UrgentRow`
  carries `scheduleKnown` (copied from the RPC row by `classifyUrgent`).
- `src/i18n/en.json`, `src/i18n/es.json`, `src/i18n/zh-CN.json`:
  `section.inventoryCount.summary.estimatedDate` ("(est.)" / "(est.)" /
  "（预估）").
- `supabase/migrations/20261201120000_weekly_count_summary.sql`: header comment
  only (M-2): the sibling is `stable` while the original is volatile, and
  `revoke all` vs `revoke execute` is deliberate. Nothing inside any function
  body or statement changed; the comment sits outside `$$`, so the locally
  applied functions are identical and no re-apply was needed.

**Tests**
- `src/store/useStore.weeklySummary.spec212.test.ts` (16 → 20 tests): load
  fixtures carry RPC `parLevel`; "skips the suggestion fetch when nothing is
  urgent" re-pinned against RPC par (the client inventory would call both
  rows urgent); new "fetches by RPC par with an empty inventory"; new
  sign-out cases (base landing after `logout` / `handleSessionLost`, and a
  late low-stock after `logout`, never repopulate the slice).
- `src/screens/cmd/sections/weeklySummary/__tests__/WeeklyCountSummary.spec212.test.tsx`
  (8 → 10 tests): seeds `inventoryLoadStatus: 'loaded'`; new AC-P1-8 case
  (rendered suggested quantity, next delivery date + vendor, "(est.)" on the
  fallback date only, "no usage data"); new SF-2 case (cold boot and
  store-switch-in-flight show the loading state, no `$0.00` / no-cost note,
  then the real values once the inventory lands).
- `src/screens/cmd/sections/phone/__tests__/PhoneWeeklyCount.summaryChip.spec212.test.tsx`
  (new, 3 tests, AC-A6): the `Σ SUMMARY` chip renders only when
  `onOpenSummary` is provided and calls it; at the phone tier
  `InventoryCountSection` swaps in the summary and `← BACK TO COUNT` restores
  the worksheet.

**Verification**
- `npx jest` (full): 333/333 suites, 4328/4328 tests.
- `npm run typecheck:test`: clean.
- `npm run typecheck`: 24 errors, all TS2688 (pre-existing `@types/* 2`
  duplicates); zero other errors.
- `bash scripts/test-db.sh`: 119/119 files (chain 21, summary 24, lowstock 18).
- Browser check: left to main Claude.
