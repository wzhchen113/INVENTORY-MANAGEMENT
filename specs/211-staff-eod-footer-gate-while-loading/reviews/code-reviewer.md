## Code review for spec 211

Read from the frozen post-211 copy of `EODCount.tsx` (scratchpad) and the new test file. The three hunks match the design and the diff in the implementation notes. Not reviewed: the live file (a parallel reviewer is mutating it), the pre-211 baseline (read only through the spec's recorded diff), and architecture/security/coverage (other reviewers).

### Critical
None.

### Should-fix
None.

The hunks are minimal and correct:
- `EODCount.post211.tsx:1068` is a pure insertion after the unchanged L1065 guard. It precedes every side effect, and the comment explains why (the state behind the pane belongs to the previous scope).
- `:1394` appends the dep. The only change is `, listLoading`.
- `:1912`, `:1922` and `:1929` read the derived `listLoading`, not `loading` or `itemsLoading` directly. With `listLoading` false, the three expressions evaluate as before.
- No `any` casts, direct Supabase calls, color literals, web-only APIs or legacy-file edits were introduced. The test file sits in the jest track with the 208-210 naming pattern.

R6 rejection: I agree with the rationale. A key set in `.then` can't be observed in jest, because `act` flushes passive effects. The key would also edit 210's guarded regions. The accepted-risk record in design §4 is accurate: the window is one frame, on a schedule landing with a different first vendor, and still needs all-borrowed items.

### Nits
- `src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx:163-164` — `FAILED` is copied from the 210 harness and no 211 test uses it. This is dead code. The notes say it is kept "as part of the listed fixtures", but unused fixtures are harder to justify than a short deviation note. Drop it, or leave it as is since the harness is deliberately a verbatim copy.
- `src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx:620` — `pressSubmitHandlerDuringLoad(count: boolean)` takes a bare boolean flag, so the call sites `(true)` and `(false)` don't say what they mean. A named option (`{ counted }`) or a short comment would read better. It is an in-test helper and harmless.
- `src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx:437-449` and `:483-495` — the "Submit works again" tail is duplicated between AC-2 (a) and AC-2 (b). A local helper would remove about 12 lines. Low value; the explicit form matches the 209/210 style.
- `src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx:548-556` — `seedLocked(h)` takes the promise, but its comments say "v-2's item_vendors (held)". That is accurate, but AC-4 and AC-5 both rely on the exact stack order. A one-line note that the order is "schedule, items, own-submission, held, own-submission" would help the next editor.
- `src/screens/staff/screens/EODCount.post211.tsx:1903-1906` — the new 211 JSX comment sits as a sibling directly above the spec 129 Cancel comment. The two stacked `{/* */}` blocks read as if the 211 comment documents the Cancel button only. The comment is correct, but it applies to all three buttons. This is the optional comment the design allowed, so either keep it or move it above the `<View style={styles.submitWrap}>`.
- `src/screens/staff/screens/EODCount.footerGate.spec211.test.tsx:613-614` — AC-5's trailing "nothing asserted after release" comment is a good why-comment. The test also ends with `h` unresolved, so the superseded promise is left pending. This is harmless under jest, since the 210 suite does the same, but a `resolveHeld` in cleanup would keep the pattern uniform.
- (out-of-scope) `onSubmit`'s deps array at L1394 is now over 250 characters on a single line. Wrapping it is a pre-existing, tangential tidy-up and not part of this spec.
