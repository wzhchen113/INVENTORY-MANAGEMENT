# Project: I.M.R (`imr-inventory`)

## What this is

Admin + staff app for the 2AM PROJECT restaurant brand — inventory, recipes, sales, brand-catalog management for managers AND end-of-day count entry for staff. Customer PWA remains a sibling app and will fold in via a future spec. See [package.json](package.json), [app.json](app.json), [README.md](README.md).

## Stack

**Frontend**
- Expo SDK 54, React Native 0.81, react-native-web 0.21, React 19.1 — [package.json](package.json)
- TypeScript 5.3 strict — [tsconfig.json](tsconfig.json)
- Metro + Babel with `@/*` → `src/*` alias — [babel.config.js](babel.config.js), [metro.config.js](metro.config.js), [tsconfig.json:7](tsconfig.json)
- State: Zustand 4.5, single store at [src/store/useStore.ts](src/store/useStore.ts) (~51 KB)
- Routing: React Navigation 6 + custom desktop "Cmd" shell — [src/navigation/CmdNavigator.tsx](src/navigation/CmdNavigator.tsx)
- CSV (PapaParse), charts (react-native-chart-kit + custom SVG), jsPDF export, expo-notifications + custom web-push at [src/lib/webPush.ts](src/lib/webPush.ts)

**Backend**
- Supabase JS 2.101, Postgres 17, Realtime, 10 Edge Functions on Deno 2 — [supabase/config.toml](supabase/config.toml), [supabase/functions/](supabase/functions/)
- Auth: Supabase email+password; admin role via JWT `app_metadata.role` checked by `auth_is_admin()`; per-store visibility via `auth_can_see_store()` — [supabase/migrations/20260504173035_per_store_rls_hardening.sql](supabase/migrations/20260504173035_per_store_rls_hardening.sql)

**Database**
- 30 timestamped migrations in [supabase/migrations/](supabase/migrations/), 2026-04-05 → 2026-05-05
- Init schema: [supabase/migrations/20260405000759_init_schema.sql](supabase/migrations/20260405000759_init_schema.sql)
- Brand-catalog refactor phases P1/P2/P3/P5 landed 2026-05-04
- [supabase/seed.sql](supabase/seed.sql) (286 KB) was pulled from prod 2026-05-02

**Deploy**
- Web → Vercel: `buildCommand: npx expo export --platform web` — [vercel.json](vercel.json)
- Native → EAS — [eas.json](eas.json)

## Project structure

```
App.tsx                       # Root; mounts RoleRouter.
src/
  navigation/                 # CmdNavigator (admin desktop shell), RoleRouter (role gate)
  screens/
    cmd/sections/             # Desktop Cmd UI sections (admin Cmd UI)
    staff/                    # Staff EOD count app — peer to cmd/ (spec 063)
      components/             #   staff-local Button, Input, Banner, etc.
      hooks/                  #   useConnectionStatus, useEodSubmit
      i18n/                   #   staff-only catalog (auth, eod, chrome, store)
      lib/                    #   eodQueue, types, notifyBackendError, uuid
      navigation/             #   StaffStack (inner)
      screens/                #   EODCount, StorePicker
      store/                  #   useStaffStore (Zustand, slice-isolated)
      theme.ts                #   staff-local light-only theme
  store/                      # Admin Zustand store (useStore.ts)
  lib/                        # db.ts, authGate.ts, sessionRestore.ts, supabase.ts, ...
  hooks/                      # useRealtimeSync, useRole, useColors, ...
  theme/                      # Light/Dark/Cmd palettes + token files
  utils/                      # confirmAction.ts (cross-platform), helpers
supabase/
  migrations/                 # SQL migrations
  functions/                  # 10 Deno edge functions
  config.toml                 # per-function verify_jwt settings
scripts/                      # one-off ts-node + curl smoke scripts; pgTAP runner at scripts/test-db.sh
```

## Conventions already in use

- **Role-routed shell.** [App.tsx](App.tsx) mounts `RoleRouter` ([src/navigation/RoleRouter.tsx](src/navigation/RoleRouter.tsx)) which dispatches between the `AdminStack` (admin Cmd UI) and the `StaffStack` (staff EOD app) based on `profiles.role`. Spec 063 folded the formerly-sibling `imr-staff` repo back into this one — the staff surface now lives at [src/screens/staff/](src/screens/staff/) as a peer to [src/screens/cmd/](src/screens/cmd/). Spec 025 had previously deleted the older `AppNavigator` + `EXPO_PUBLIC_NEW_UI` flag.
- **DB access centralized.** All PostgREST/RPC traffic flows through [src/lib/db.ts](src/lib/db.ts) (~64 KB single file). snake_case → camelCase via local `mapItem`-style helpers. **Documented carve-outs** (allowed to call `supabase.from/rpc` directly outside `db.ts`): [src/lib/auth.ts](src/lib/auth.ts) and [src/lib/webPush.ts](src/lib/webPush.ts) (pre-existing); [src/lib/authGate.ts](src/lib/authGate.ts) and [src/lib/sessionRestore.ts](src/lib/sessionRestore.ts) (spec 063 — auth-path probes that fire BEFORE the store is initialized, so they can't go through the slice + tracked() chain); and the entire [src/screens/staff/](src/screens/staff/) subtree (spec 063 — verbatim port from the imr-staff repo; a future spec may migrate these into `db.ts` but the merge intentionally landed without rewriting them).
- **Optimistic-then-revert + toast.** Backend errors surfaced via `notifyBackendError` ([src/store/useStore.ts:23](src/store/useStore.ts)) — `console.warn` + `react-native-toast-message`. The staff subtree has its own `notifyBackendError` ([src/screens/staff/lib/notifyBackendError.ts](src/screens/staff/lib/notifyBackendError.ts)) that's imported as `notifyStaffBackendError` in App.tsx to avoid the symbol clash.
- **Realtime sync.** Debounced 400 ms reload across two channels (`store-{id}` + `brand-{id}`) — [src/hooks/useRealtimeSync.ts](src/hooks/useRealtimeSync.ts), wired from [src/navigation/CmdNavigator.tsx:87](src/navigation/CmdNavigator.tsx). Staff stack does not use realtime in v1 (per spec 062).
- **Role hook semantics.** [src/hooks/useRole.ts](src/hooks/useRole.ts) returns `'admin'` for everyone INSIDE the admin Cmd UI surface, because the role-routed shell only mounts that surface for admin roles. The real role check happens at the `RoleRouter` boundary against `profiles.role` from the auth session.
- **Theming.** Token files under [src/theme/](src/theme/) with separate Light/Dark/Cmd palettes; hooks `useColors()` / `useCmdColors()`. Dark-mode pref cached in localStorage / AsyncStorage and synced to `profiles.dark_mode`.
- **Cross-platform confirm.** [src/utils/confirmAction.ts](src/utils/confirmAction.ts) routes to `window.confirm` on web vs `Alert.alert` on native.
- **Edge function auth split.** JWT-protected by default; `staff-*` and `pwa-catalog` set `verify_jwt = false` and validate a service-token bearer themselves — [supabase/config.toml:381](supabase/config.toml).
- **Edge function role gates mirror `auth_is_privileged()`.** Edge functions that gate on caller role must define `const ADMIN_ROLES = new Set(["admin", "master", "super_admin"]);` and check membership in `requireAdminCaller()`. The set mirrors `public.auth_is_privileged()` (admin OR super-admin) on the DB side. Reference shape: [supabase/functions/delete-user/index.ts:19](supabase/functions/delete-user/index.ts). Spec 026 broadened DB policies and spec 027 closed the edge-function parity gap; a tenth omission is a regression.
- **Edge function HTML email templates escape interpolated values.** Edge functions that render HTML email bodies via Resend (or any HTML-serving channel) MUST escape every interpolated value — caller-controlled or defense-in-depth — through an inline `escapeHtml()` helper (five-character escape: `& < > " '`). Reference shape: [supabase/functions/send-invite-email/index.ts](supabase/functions/send-invite-email/index.ts) (spec 028). Subjects and recipient addresses are not HTML and do not need the helper; HTML bodies do. The TS mirror at [src/utils/escapeHtml.ts](src/utils/escapeHtml.ts) exists exclusively for jest coverage and is NOT imported by the edge functions (different bundles); identity to the Deno copies is enforced at code-review time. Inline-not-shared is per spec 027 §4.2 rationale: shared modules under `_shared/` are invisible drift surface because the supabase CLI deploys one function at a time.
- **Edge functions performing destructive role-change or deletion operations include a last-of-role guard.** Before invoking `auth.admin.deleteUser` (or any equivalent destructive op) on a profile whose role is `super_admin` or `master`, the function MUST call `public.assert_not_last_of_role(target_user_id, target_role)` via RPC. The helper raises SQLSTATE `P0001` with message `'cannot delete the last super_admin'` or `'cannot delete the last master'` when the delete would leave zero rows of that role. The function maps `P0001` to HTTP 400 + structured error and refuses BEFORE any side-effect deletes. Reference shape: [supabase/functions/delete-user/index.ts](supabase/functions/delete-user/index.ts) (spec 031). The SQL helper is the single source of truth — pgTAP exercises the same function the edge function calls via RPC. If a new privileged role lands (e.g. `billing_admin`), the spec for that role must explicitly decide whether the guard applies and update both the SQL function and this bullet.
- **Edge functions and SECURITY DEFINER RPCs performing destructive role-change or deletion operations enforce a server-side `caller.id != target.id` guard.** The refusal raises with stable, byte-for-byte refusal strings following the `'cannot <verb> self'` convention: `'cannot delete self'` ([supabase/functions/delete-user/index.ts:168-173](supabase/functions/delete-user/index.ts)) and `'cannot demote self'` ([supabase/migrations/20260520000000_demote_profile_to_user_rpc.sql](supabase/migrations/20260520000000_demote_profile_to_user_rpc.sql), spec 050). The SQL path uses SQLSTATE `P0001` so PostgREST maps to HTTP 400; the edge-function path returns HTTP 400 directly. The guard MUST fire BEFORE any side-effect (UPDATE / DELETE / `auth.admin.deleteUser`). A new destructive path that targets a profile id MUST add a self-guard before any side-effect, with a string that follows the convention. Sibling rule to the last-of-role guard — both protect against recover-by-psql-only states. Reference shapes: the spec 031 last-of-role bullet above and the spec 050 RPC migration. A future role-hierarchy spec (e.g. only super_admins can demote super_admins) extends this rule rather than replaces it.
- **Profile rows are deleted only through the `delete-user` edge function.** `public.profiles` has no DELETE policy (spec 187 dropped `Admins can delete profiles`), so a PostgREST delete removes 0 rows with no error. The one other service-role delete is `manage-store-user`'s compensation of an account it just created. A new path that deletes profiles goes through `delete-user` or adds the same self, brand and last-of-role guards. Reference: [supabase/migrations/20261108130000_order_approval_approver_snapshot.sql](supabase/migrations/20261108130000_order_approval_approver_snapshot.sql).
- **Edge function calls go through `callEdgeFunction` in `src/lib/auth.ts`, not raw `fetch`.** The helper returns `{ data: any; error: string | null }` and consistently surfaces non-2xx responses as a string `error` (tier order: JSON body's `error` field → JSON body's `message` field → `HTTP <status>`), network failures as a string `error`, and missing-session as `error: 'Not authenticated'`. A bare `fetch('/functions/v1/<fn>')` call site silently resolves on HTTP 4xx/5xx because `fetch` only rejects on network failure; it would re-introduce the spec 031 silent-fake-success regression. Reference shape: [src/lib/auth.ts:109](src/lib/auth.ts) (spec 032). Exception: when a caller needs typed `data` or richer error context (status code, headers), use `supabase.functions.invoke` directly the way [src/lib/db.ts:1143 fetchBreadbotSales](src/lib/db.ts) does — same envelope shape, more error structure.
- **Permissive RLS policies on the same `(table, command)` pair are ORed.** Postgres composes permissive policies via OR: a row is admitted iff ANY permissive policy's USING/WITH CHECK is satisfied. This means a single wide `using (auth.uid() IS NOT NULL)` policy on a table neutralizes every scoped permissive policy that exists alongside it for the same command — the scoped policies never get the chance to deny. When adding a permissive policy, check `pg_policies` for existing permissive policies on the same `(schemaname, tablename, cmd)` and either consolidate or convert to `RESTRICTIVE` if the new policy is meant to TIGHTEN rather than broaden. Spec 051 ([supabase/migrations/20260520010000_legacy_permissive_policy_dropout.sql](supabase/migrations/20260520010000_legacy_permissive_policy_dropout.sql)) audited four such legacy wide policies on `public.stores`, `public.user_stores`, `public.ingredient_categories`, and `public.recipe_categories` and dropped or rewrote each. Spec 053 ([supabase/tests/permissive_policy_lint.test.sql](supabase/tests/permissive_policy_lint.test.sql)) enforces this via a pgTAP CI probe that fails the build on any future permissive policy in `public.*` whose USING or WITH CHECK is trivially-wide (`auth.uid() IS NOT NULL`, `true`, `auth.role() = 'authenticated'`, or those tokens in an OR-tail) without an explicit allowlist entry. The allowlist seeds the two `*_categories` SELECT policies above; a future intentional cross-brand wide policy adds one row to the VALUES list in the same PR.
- **Row visibility in RLS policies is checked once per query, through InitPlan helpers.** A SELECT policy, or the USING clause of an ALL policy, on `public.*` must not call `auth_can_see_store(...)` or `auth_can_see_brand(...)` per row.
  - Store-scoped tables use `((select public.auth_is_super_admin()) or <store_col> = any ((select public.auth_visible_store_ids())::uuid[]))`.
  - Brand-scoped tables use `((select public.auth_is_super_admin()) or <brand_col> = (select public.auth_profile_brand_id()))`.
  - Every use keeps the `(select public.auth_is_super_admin()) or` arm. The helpers leave super_admin out on purpose, so a policy without that arm silently hides rows from super admins.
  - The `::uuid[]` cast is required. Without it, any number of parentheses still parses as the subquery form of ANY and fails with 42883 `uuid = uuid[]`.
  - The helpers duplicate arms of `auth_can_see_store` / `auth_can_see_brand`, so change both together and re-run [supabase/tests/rls_visibility_once_per_query.test.sql](supabase/tests/rls_visibility_once_per_query.test.sql).
  - Write-side policies, RPCs and edge functions still call `auth_can_see_*` directly; this rule covers reads only.
  - Enforced by [supabase/tests/rls_per_row_helper_lint.test.sql](supabase/tests/rls_per_row_helper_lint.test.sql). Reference: [supabase/migrations/20261123120000_rls_visibility_once_per_query.sql](supabase/migrations/20261123120000_rls_visibility_once_per_query.sql) (spec 205).
- **Imports.** `@/*` alias is configured but rarely used; the codebase mostly uses relative imports — inconsistent.

## Current state

**Built / live**
- Cmd UI desktop sections in [src/screens/cmd/sections/](src/screens/cmd/sections/)
- Per-store RLS hardening — [supabase/migrations/20260504173035_per_store_rls_hardening.sql](supabase/migrations/20260504173035_per_store_rls_hardening.sql)
- Brand-catalog refactor through phase P5 (migrations dated 2026-05-04)
- 10 edge functions in [supabase/functions/](supabase/functions/)

**Placeholder behavior (intentional)**
- [src/hooks/useRole.ts](src/hooks/useRole.ts) hardcodes `'admin'`.
- Three edge functions are permanent HTTP 410 stubs (spec 061 retired the staff v1 API; the staff app talks to PostgREST/RPCs directly): [supabase/functions/staff-eod-submit/](supabase/functions/staff-eod-submit/), [supabase/functions/staff-catalog/](supabase/functions/staff-catalog/), [supabase/functions/staff-waste-log/](supabase/functions/staff-waste-log/). CORS headers are kept for preflight. Not dormant/orphaned — do not "clean up."

**Gaps and unknowns**
- **Test framework.** See [tests/README.md](tests/README.md) — three tracks (jest, pgTAP DB tests, shell smokes). v1 ships infra + 1-2 example tests per track; retroactive coverage of past Criticals is a follow-up.
- **CI workflows on disk.** Two active gates: [.github/workflows/test.yml](.github/workflows/test.yml) (jest + typechecks + pgTAP; Specs 022/024/025; Spec 047 added the `FORCE_JAVASCRIPT_ACTIONS_TO_NODE24` workflow-level opt-in) and [.github/workflows/db-migrations-applied.yml](.github/workflows/db-migrations-applied.yml) (bi-directional migration drift, spec 064).
- **Empty placeholders.** [.claude/agents/_archive/](.claude/agents/_archive/) and [.claude/worktrees/](.claude/worktrees/) are empty by design ([specs/](specs/) is now populated with 47 specs).
- **App identity.** [app.json](app.json) `slug` is `restaurant-inventory` and the iOS bundle / Android package id is `com.imr.inventory` (owner, 2026-11-21; formerly `towson-inventory` / `com.towson.inventory`). [package.json](package.json) name is `imr-inventory`. See "app.json app identity (DO NOT AUTO-CHANGE)" below.
- **Stray asset.** `2AM_Project_Menu_Ingredients.xlsx` (19 KB) sits at repo root, not referenced by code.

## Agent workflow

This project uses 10 subagents in `.claude/agents/`. Claude Code blocks nested subagent delegation, so **main Claude is always the dispatcher**. Each subagent ends its turn with a *handoff payload* recommending the next agent; main Claude reads the payload and makes the next call.

### Agents

**Specialists** (do the work, mutate the spec's `Status:` field):
- `product-manager` — writes the spec from a feature request
- `backend-architect` — designs the contract (and post-impl, reviews drift)
- `backend-developer` — implements backend
- `frontend-developer` — implements frontend
- `code-reviewer` — reviews for quality
- `security-auditor` — reviews for vulnerabilities
- `test-engineer` — reviews coverage and acceptance criteria
- `release-coordinator` — synthesizes reviewer findings into a single proposal

**Routing layer** (advisory, never mutate `Status:`):
- `workflow-orchestrator` — drafts the next routing decision
- `workflow-auditor` — APPROVE / REVISE / REJECT verdict on the draft

### Topology

```
user ──▶ main Claude ──▶ subagent ──▶ main Claude ──▶ user
              ▲                            │
              └─────── handoff payload ────┘
```

Subagents never call each other.

### Typical pipeline

```
product-manager
  │
  ▼
backend-architect  (design mode)
  │
  ▼
backend-developer + frontend-developer            (parallel)
  │
  ▼
code-reviewer + security-auditor + test-engineer  (parallel fan-out)
  + backend-architect (post-impl mode)
  │  findings written to specs/<spec>/reviews/<reviewer>.md
  ▼
release-coordinator
  │  proposal written to specs/<spec>/reviews/release-proposal.md
  ▼
user decides
```

### Handoff payload format

```
## Handoff
next_agent: <agent-name | comma-separated | NONE>
prompt: <one short paragraph drafting what to ask next>
payload_paths:
  - <relevant paths>
```

`NONE` returns control to the user. Comma-separated names trigger parallel dispatch.

### Recommended-next table

| Agent                                            | Recommends                                                                       | When                                                                          |
|--------------------------------------------------|----------------------------------------------------------------------------------|-------------------------------------------------------------------------------|
| product-manager                                  | backend-architect                                                                | After setting `Status: READY_FOR_ARCH`. Returns NONE if status stays DRAFT.   |
| backend-architect (design)                       | backend-developer, frontend-developer (one or both)                              | After setting `Status: READY_FOR_BUILD`.                                      |
| backend-architect (post-impl)                    | NONE                                                                             | Findings to `specs/<spec>/reviews/backend-architect.md`.                      |
| backend-developer                                | code-reviewer, security-auditor, test-engineer, backend-architect (post-impl)    | After setting `Status: READY_FOR_REVIEW`.                                     |
| frontend-developer                               | code-reviewer, security-auditor, test-engineer (+ architect if backend changed)  | Same.                                                                         |
| code-reviewer / security-auditor / test-engineer | NONE                                                                             | Findings to `specs/<spec>/reviews/<name>.md`.                                 |
| release-coordinator                              | NONE                                                                             | Proposal at `specs/<spec>/reviews/release-proposal.md`.                       |
| workflow-orchestrator                            | workflow-auditor                                                                 | Output is a *draft*; auditor must APPROVE before main Claude acts on it.      |
| workflow-auditor                                 | (verdict — APPROVE / REVISE / REJECT)                                            | Read-only.                                                                    |

### Spec status state machine

```
(no spec) ─[user request]─▶
DRAFT ─[PM resolves open questions]─▶
READY_FOR_ARCH ─[architect produces design]─▶
READY_FOR_BUILD ─[dev(s) implement]─▶
READY_FOR_REVIEW ─[reviewers + release-coordinator]─▶ user
```

Only specialists write `Status:`. The routing layer reads it and routes — never writes.

### Routing layer (non-linear cases)

For mid-pipeline ambiguity, ad-hoc requests, or redo decisions, main Claude dispatches `workflow-orchestrator`. The orchestrator returns a draft routing decision. Main Claude then dispatches `workflow-auditor` on the draft.

- APPROVE → main Claude dispatches the recommended specialist.
- REVISE → orchestrator revises and main Claude re-dispatches the auditor. Cap at 2 revisions, then escalate to user.
- REJECT → return to user with the rejection reason.

Ad-hoc work that doesn't belong in the pipeline gets `next_agent: NONE` from the orchestrator and main Claude handles it directly.

### Hard rules

- `release-coordinator` cannot recommend SHIP_READY if **any** reviewer flagged a Critical (security, broken acceptance criteria, contract drift, broken build).
- `release-coordinator` reads the actual reviewer files in `specs/<spec>/reviews/`, not second-hand summaries.
- Reviewer findings are advisory. The decision to redo work is the user's, informed by `release-coordinator`'s proposal.
- Main Claude does not auto-commit on SHIP_READY. The user confirms the commit.

### CI status check after every push to `main`

After any push to `main` (whether by the user or by an agent acting on the user's behalf), the next agent action MUST confirm the most recent run of **both** active gates on `main` is green — [.github/workflows/test.yml](.github/workflows/test.yml) **and** [.github/workflows/db-migrations-applied.yml](.github/workflows/db-migrations-applied.yml) — via `gh run list --branch main --workflow <file> --limit 1` for each (or equivalent). If either run is red or in-progress, the agent surfaces the run URL and waits for user direction before continuing pipeline work. The `db-migrations-applied` gate is an **independent** signal from `test.yml`: it hard-fails when a repo migration is missing from prod's `schema_migrations` (committed to the repo but never `supabase db push`ed). On 2026-06-28 it sat red for days, unnoticed because only `test.yml` (green) was being checked, while `20260623000000_reorder_list_i18n_names` had never been pushed to prod — so a green `test.yml` alone is NOT sufficient evidence the branch is healthy. This catches the local-pgTAP-green / CI-pgTAP-red asymmetry that allowed spec 060's CI crash to go unnoticed for 7 runs / 3 days before spec 067 caught it. (One class of this asymmetry — a Supabase-CLI image silently revoking the default `public.*` grants — is durably fixed by spec 097's explicit-grant migration `20260618000000_public_grants_explicit.sql`.) `release-coordinator` MUST not recommend SHIP_READY when the latest run of **either** gate (`test.yml` or `db-migrations-applied.yml`) on `main` is not green (extends the existing "any Critical blocks SHIP_READY" hard rule). Chicken-and-egg note: if `test.yml` is currently red, the agent surfaces this, the user authorizes the fix PR, and the rule re-engages after the first post-fix green run.


## Resolved questions / project context

These were open questions during the initial audit. Answers below are now project policy.

### CI workflow
Two workflow files gate every PR and push to `main`:

1. [.github/workflows/test.yml](.github/workflows/test.yml) — jest, base typecheck, test-graph typecheck, pgTAP DB tests.
2. [.github/workflows/db-migrations-applied.yml](.github/workflows/db-migrations-applied.yml) — bi-directional drift check between `supabase/migrations/*.sql` and prod's `supabase_migrations.schema_migrations`. Hard-fails if a local migration is missing from prod (the bug spec 064 was written to catch). Warns (exit 0) if prod has an entry not in repo (dashboard SQL editor drift). Configured via repo secrets `SUPABASE_ACCESS_TOKEN` + `SUPABASE_PROJECT_ID`; no DB password required. Fork-PR posture: skip-with-summary when the secret is unset.

**Historical note:** The `db-migrations-applied` gate was originally deferred during the audit, attributed to a `workflow`-scoped token-permission issue. The fix in spec 064: this gate only READS migration state via the management API — it never writes a workflow file at runtime — so the `workflow:write` scope the original blocker required is not needed here. Landed in spec 064.

### Data layer (active vs. legacy)
**Active:** Supabase is the data layer. `src/store/useStore.ts` is the current store.

**Historical note:** Spec 025 deleted the legacy data layer (`useSupabaseStore.ts`, `useJsonServerSync.ts`, `db.json`, and the `npm run db` script). They no longer exist in the repo. Spec 026 then removed the orphaned `json-server` devDependency. New features go in `useStore.ts`.

### Codebase-auditor agent
One-time use. Moved to `.claude/agents/_archive/` immediately after this CLAUDE.md was committed.

### Empty directories
- `specs/` — placeholder for feature specs the `product-manager` agent will produce. See Agent workflow section.
- `.claude/worktrees/` — auto-managed by Claude Code when worktree mode is enabled. Currently we work directly on `main`. This directory should be in `.gitignore` and agents should never commit anything inside it.

### Legacy admin screens
**Historical note:** `AdminScreens.tsx` was deleted in spec 025. The Cmd UI sections under `src/screens/cmd/sections/` are the only admin surface.

### Repo-root spreadsheet
`2AM_Project_Menu_Ingredients.xlsx` is an outdated reference document from before the inventory database existed. To be moved to `/docs/archive/` or removed in a future cleanup pass. Not used by code. Agents should not modify it.

### app.json app identity (DO NOT AUTO-CHANGE)
On 2026-11-21, before anything was registered with Apple or Google, the owner changed the app identity in [app.json](app.json):
- `slug`: `towson-inventory` → `restaurant-inventory`;
- `ios.bundleIdentifier` / `android.package`: `com.towson.inventory` → `com.imr.inventory`;
- `extra.eas.projectId`: now the EAS project `@wzhchen113/restaurant-inventory` (`da94b8f5-…`). The old `@wzhchen113/towson-inventory` project holds only test builds.

**Agents must NOT change the slug, bundle/package id or EAS projectId without explicit user approval.** Surface any need to change them as an open question first.
- EAS binds a project to its slug. Changing the slug means a new EAS project, a new `projectId`, and recreating that project's EAS environment variables.
- Once an App Store Connect record or a Play upload exists, the bundle/package id is permanent for that listing.
- [src/lib/nativeAppConfig.spec181.test.ts](src/lib/nativeAppConfig.spec181.test.ts) pins all four values.

### Local edge runtime bind-mount captures CWD at boot

`supabase start` (via `npm run dev:db`) bind-mounts `<cwd>/supabase/functions/`
into `supabase_edge_runtime_imr-inventory` at *container creation* time, not at
every restart. If the stack was first booted from a since-deleted directory
(e.g., a `.claude/worktrees/<name>/` worktree), the mount stays pinned there
even after you `cd` back to the repo root and `docker restart`. Symptom:
`pwa-catalog` and other edge functions return `503 BOOT_ERROR` locally with
otherwise unexplained "function source not found" errors in the runtime logs.

**Sanity check before debugging an edge function locally:**

`docker inspect supabase_edge_runtime_imr-inventory --format '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' | grep functions`
should print a path under the active repo root. If it points at
`.claude/worktrees/` or any other stale path, run `npx supabase stop --no-backup
&& npm run dev:db` from the repo root to force a clean re-bind. Same shape as
the realtime gotcha — `docker restart` alone won't help.
