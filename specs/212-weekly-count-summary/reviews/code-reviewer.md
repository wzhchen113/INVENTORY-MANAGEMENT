## Code review for spec 212 (Phase 1)

Scope: migration `20261201120000_weekly_count_summary.sql`, 3 pgTAP suites, `db.ts`, `types/index.ts`, `useStore.ts` (weeklySummary slice) plus its jest suite, `weeklySummary/*` (component, math, tests), `InventoryCountSection.tsx`, `PhoneWeeklyCount.tsx`, and the three i18n files. P2/P3 are intentionally absent and not held against it.

Project-policy sweep: no `supabase.from/rpc` outside `db.ts`, no inline hex or named colors (all `useCmdColors()` tokens), no direct `Alert.alert`/`window.confirm`, no web-only APIs, no legacy-file edits, `app.json` untouched, no new realtime channel, no custom `current_setting('jwt…')`. The migration revokes `public, anon` and grants `authenticated` on all three functions, and the 42501 gate is the first statement of both report RPCs. The tests sit in the three established tracks. The weekly-summary slice has no mutations, so optimistic-then-revert does not apply. Read failures do go through `notifyBackendError`.

### Critical
None.

### Should-fix
- `src/store/useStore.ts:49-55` — the store imports runtime helpers from a screen directory (`../screens/cmd/sections/weeklySummary/weeklySummaryMath`). It is the only store-to-screens import in the file. That inverts the dependency direction (store depends on UI folder) and drags the component tree's path into the store graph. The comment above it says "types-only imports, no React", but these are value imports (`buildItemIndex`, `classifyUrgent`, `urgentOnHandMap`), so it is also misleading. Move the pure math to a neutral location (`src/utils/` or `src/lib/`) and import it from both the store and the component. The spec named the current path, so this is a small design deviation to confirm with the architect rather than a defect. At minimum fix the comment.
- `src/store/useStore.ts:293, 1432-1434, 1733, 1778` — sign-out and session-lost reset the slice to `WEEKLY_SUMMARY_IDLE` but do not bump `weeklySummaryGen`. A `loadWeeklySummary` in flight at logout passes its `isStale()` checks and repopulates a signed-out store with the previous user's counts and dollars. That is the exact leak the comment at 1432 says it prevents. `clearWeeklySummary` does bump the generation, so the machinery exists. Bump `weeklySummaryGen` where `SIGNED_OUT_DATA_RESET` is applied, or call `clearWeeklySummary` there. `reorderRequestGen` has the same gap, so this follows an existing pattern, but the new slice's comment promises more.
- `src/screens/cmd/sections/weeklySummary/WeeklyCountSummary.tsx:295-514` (whole file, 750 lines) — one component function holds roughly six inline render closures (`kpi`, `headRow`, `dataRow`, `panel`, `empty`, `soonPanel`). They are re-created on every render, and the error/empty/loading early returns (176-231) repeat the same `ScrollView` + `header` wrapper three times. P2 and P3 will add two large panels here. Extract `SummaryPanel`, `SummaryTable` (head and rows) and `KpiCard` as small components in the same directory, and have the early returns share one wrapper. Better to do this now than after P2/P3 land.
- `src/screens/cmd/sections/InventoryCountSection.tsx:190, 1361-1394` (phone-reach) — see the assessment below. The boolean `phoneSummaryOpen` runs beside `tabId` as a second "which view am I in" mechanism. Phone can't reach `history.tsx` today, but the already-wired `openSummaryFor` sets `tabId='summary.tsx'` and would silently do nothing on phone. Use `tabId === 'summary.tsx'` as the phone toggle too (`if (isPhone && tabId !== 'summary.tsx')` renders the worksheet), so there is one source of truth.

### Phone-reach decision (Σ SUMMARY chip on PhoneWeeklyCount)
Reasonable, and I would keep it. The tradeoffs:
- It keeps the spec 144 early return and the worksheet render path unchanged. All count form state lives in `InventoryCountSection`, so toggling to the summary and back loses no in-progress count. That is the right call over a nav-level phone route, which would unmount the worksheet.
- The same component renders on phone and web, which satisfies AC-A6 and OQ-9. `isPhone` stacks the layout, and the phone rows use the title-line plus meta-line shape.
- Costs and gaps, none blocking:
  - **No back-stack.** Android hardware back and browser back leave the whole section instead of returning to the count. The explicit "← BACK TO COUNT" chip covers touch users only.
  - **Discoverability.** The chip is the fourth `flex:1` chip in `exportRow` (`PhoneWeeklyCount.tsx:208-224`), next to "↓ CSV / ↓ PDF / ◎ EN ▾". It reads as an export action, not navigation. Four equal-width `numberOfLines={1}` chips at 10pt will truncate on 320 px devices and in es/zh-CN. A separate row, or a header-level link beside the week badge, would be clearer.
  - **Untested.** No jest test covers the chip, the `phoneSummaryOpen` branch or the back chip (deferred to test-engineer).

### Nits
- `src/store/useStore.ts:3919-3923` — `sameView` treats `requested == null` ("latest") as the same view as whatever count is currently loaded. If the user picks an older count and then taps the newest, the older count's rows stay on screen (highlighted as active in the picker) until the latest load lands. The header stays consistent with the rows, so nothing is mislabeled, but compare against `prev.base?.weeklyCounts[0]?.id` to get "latest" right.
- `src/screens/cmd/sections/weeklySummary/WeeklyCountSummary.tsx:315` — `key={n as string}` is an `as` assertion standing in for a type guard after `.filter(Boolean)`, and the text is a poor key (identical notes collide). Use `.filter((n): n is string => !!n)` and the index or a stable id.
- `src/i18n/en.json:828-833, 848` (+ es/zh-CN) — count strings are not pluralised: "1 items valued", "Items counted in only one week: 1", "(this store has 1 so far)". This is the same class as the known "1 cases" cosmetic. `windowLine`/`windowLineOne` is a one-off special case, so it is not a project pattern. Not a blocker, but one small helper or a `_one` key would fix the whole family instead of chasing individual strings.
- `src/screens/cmd/sections/weeklySummary/weeklySummaryMath.ts:411` — "cs" is a hardcoded English abbreviation on a localised page. It matches the English-only `countHistoryPar.ts` precedent, so I am not raising it above a nit.
- `src/screens/cmd/sections/InventoryCountSection.tsx:1434-1439, 1461-1466` — the four-entry tab list is duplicated verbatim in the no-store guard and the main return. The duplication pre-dates this spec, but the fourth tab was added twice. Hoist a `TABS` const.
- `src/types/index.ts:1248` — `WeeklyCountLowStockRow` overlaps the existing `WeeklyLowStockItem` (line 1411) apart from the added vendor and par fields. Consider `extends` or a short comment on why they are separate, so a later edit to one doesn't drift from the other.
- `supabase/tests/weekly_count_chain.test.sql:254` — ends with `finish()` while still under `set local role authenticated`. The sibling suites `reset role;` first. Harmless in practice, but inconsistent.
- `supabase/migrations/20261201120000_weekly_count_summary.sql:194-232, 76-84` — the "eligible weekly count" predicate (`kind='weekly' and status='submitted'`) is written four times across the file. Fine for a self-contained migration with a documented rule, but a future change to eligibility has to touch every copy.
- `src/screens/cmd/sections/weeklySummary/weeklySummaryMath.ts:365-372` — `formatMoney` hardcodes "$" and en-US grouping on es/zh-CN pages. The header says "locale-neutral" on purpose, so this is just a note for when currency formatting is revisited.

### Deferred to other reviewers
- SQL parity-drift risk of the 280-line verbatim copy of `report_weekly_lowstock` (mitigated by the pgTAP parity arm): architect.
- pgTAP plan-count correctness and phone-branch coverage: test-engineer.

## Handoff
next_agent: NONE
prompt: Code review complete. 0 Critical, 4 Should-fix, 9 Nit.
payload_paths:
  - specs/212-weekly-count-summary/reviews/code-reviewer.md
