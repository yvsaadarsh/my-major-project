# Phase 2 — Core application stabilisation

Date: 2026-11-03. Branch: `finalisation/phase-2-core-stability`.
Base: `f30b8abbccb191edaa3a86bc4e041bafade684e0`.

## Repository preparation and scope

Fetched GitHub references and confirmed the remote handoff branch matched the
requested audited revision. Created a separate worktree at
`/workspace/projectos-phase2`, based exactly on that commit. The original
`/workspace/my-major-project` checkout remains on handoff at
`64def84ed96e4579910483e26c8dd116a6d53d57`; its five untracked audit/demo files
were not moved, overwritten or committed.

The supplied audit filename `docs/FINAL_AUDIT_REPORT.md` does not exist on the
baseline. The prior Phase 1 findings are saved in the original checkout as
`docs/FINALISATION-PHASE-1-AUDIT-2026-11-03.md`; P1-06 and P2-03 from that report
were the starting point.

Only Phase 2 code was changed. No simulation/Apply/fingerprint changes, AI model
or prompt changes, Policy Studio changes, migration changes, Vercel operations,
production deployments or main-branch changes were made. No live Gemini calls.

## Controlled reproductions and fixes

All four reported races reproduced against the unchanged baseline before the
application edits. The initial baseline run passed nine assertions establishing
unsafe outcomes; this is reproduction evidence, not a claim the baseline was safe.

| Issue | Reproduction / root cause | Implemented fix / post-fix result |
|---|---|---|
| A: stale assigned-member update | Paused the actual task service after its assignment read; a second database client committed reassignment before resuming it. The old member still wrote DONE. The write checked only task ID and tenant. | Include assignee in a MEMBER's atomic update predicate; require one affected row. A stale update gets `409 assignment_changed`; status stays TODO and no activity is written. Valid member status edits still succeed. |
| B: zero active administrators | Two authenticated admins demoted each other, and then separately disabled each other. A barrier made both baseline count checks observe two admins; both wrote, leaving zero. | Lock the organization row, revalidate the actor as an active admin, check last-admin protection and mutate within one transaction. Concurrent stale authority gets `409 membership_changed`; one active admin persists. Existing self/last-admin protections remain. |
| C: lost login failures | Eight concurrent adapter calls carried the same account snapshot; the database ended at count 1 rather than 8. A success carrying an earlier zero-failure snapshot also failed to reset the stored count. | Lock the user row and read current state before applying the existing rolling-window/backoff policy. Success clears stored failure fields unconditionally. Eight increments persist; login-route concurrency, lockout, reset and window expiry tests pass. |
| D: shared password-change epoch | Held both actual password-route credential reads before either write. Both requests returned success and issued valid epoch-1 sessions, although only the final password remained. | Conditional update matches the verified hash and epoch, then atomically increments the epoch. Only one concurrent rotation succeeds; the other gets `409 password_changed` and no cookie. Old sessions are rejected; a subsequent legitimate rotation reaches epoch 2 and revokes the earlier winner. |
| Unknown UI role | `normalizeRole` returned ADMIN for unknown/missing input. It has no current callers; the session hook separately falls back to MEMBER during loading. | Normalization now returns null; `can` normalizes and denies unknown input. Tests cover missing, null, empty, invalid/case-mismatched roles and all three valid roles. Session-hook behavior and valid role grants are unchanged. |
| Organization creation after password change | A real route test created an organization using an epoch-1 session. The replacement cookie defaulted to epoch 0 and `requireAuthenticatedUser` rejected it with `session_revoked`. | Retain the verified epoch in the internal authenticated context and supply it when the organization route reissues the cookie. The replacement session remains valid. The public auth/me response shape is unchanged. |

The organization/session defect was discovered and reproduced while performing
the requested core regression checks. It is a session-management fix within this
phase, not an unrelated product feature.

## PostgreSQL evidence and isolation

- A new container, `projectos-phase2-pg-20261103`, ran PostgreSQL 16 using
  `postgres:16-alpine`.
- New database: `projectos_phase2_disposable_20261103`.
- Client endpoint: `127.0.0.1:55432`; verified server address during tests:
  `172.17.0.2/32` inside that container's network.
- Confirmed `current_database()` before fixture writes. Existing nine migrations
  were applied only to this new database. No existing database was reset/seeded.
- The harness refuses non-loopback URLs, requires a database name beginning
  `projectos_phase2_disposable_`, and requires `PHASE2_DISPOSABLE_DB` to match.
  These checks supplement, rather than replace, the operator's responsibility to
  create and verify a new isolated database before migrations.
- Two Prisma clients verified different PostgreSQL backend PIDs. Concurrent
  requests use the connection pool and real transactions, not a transaction mock.
- Prisma query observers provide bounded synchronization barriers but do not
  replace query results or database behavior. The task race commits through the
  independent client. Admin/password tests align the relevant reads/authority
  snapshots before continuing.
- Only Next's cookie transport is supplied by AsyncLocalStorage, so handlers can
  run without a web server. JWT signing/verification, bcrypt, tenant context,
  RBAC, Prisma, SQL constraints and persisted-state reads are real.
- Fixture credentials/session keys are generated at runtime and never printed.
  Each run deletes only its own recorded fixture IDs. The disposable container
  can be removed after testing; preserved review databases are unrelated.

## Validation

| Check | Final result |
|---|---|
| `npm run test:core:postgres` | PASS, exit 0; 70 checks. Includes a strict TypeScript check of the integration harness before execution. |
| `npm run test:domain` | PASS, exit 0; 436 assertions across six suites. |
| `npm run test:ai` | PASS, exit 0; 270 mocked-route assertions. |
| `npm run test:ai:client` | PASS, exit 0; 31 client tests. |
| `npm run test:ui` | PASS, exit 0; 50 UI regression checks, including 24 new permission checks. |
| `npm run typecheck` | PASS, exit 0. |
| `npm run lint` | PASS, exit 0. |
| `npm run build` | PASS, exit 0; existing middleware-to-proxy deprecation warning remains. |
| Fresh live AI / full browser E2E / deployment verification | NOT RUN; not evidence claimed by this phase. |

Initial setup failures were resolved without altering checks or dependencies:
Turbopack rejected the worktree's external node_modules symlink; the first clean
install could not write npm's default cache. `npm ci --cache /workspace/.npm`
then installed 566 packages from the unchanged lockfile inside the worktree, and
the production build passed. The initial registration test expected HTTP 201;
inspection confirmed this existing route returns HTTP 200, so the new test was
corrected to the existing contract. The organization-epoch test genuinely failed
before its application fix and passed afterward.

Full local command logs, including baseline reproduction and the failing
organization-epoch reproduction, are under
`/workspace/.onboarding/results/phase2-20261103/`. They are local evidence, not
private credentials or artifacts added to Git.

### Core workflow coverage

Actual route tests exercised registration, valid/invalid login, concurrent failed
login, lockout, authenticated session validation, logout-everywhere, password
changes, organization creation, member role changes and disablement, all three
role restrictions, project creation/update/deletion, task creation/status/date/
assignment/deletion, comments and activity, notification listing/ownership/read
state, and private saved-view creation/list/update/delete. A second organization
established cross-tenant task rejection with its task state unchanged.

Milestone creation/listing and dependency creation/listing/cycle rejection were
tested. The ordinary APIs do not expose general milestone update/delete or
dependency update/delete routes. Full milestone/dependency CRUD is therefore
**not verified**; no new endpoints or simulation-path workaround were introduced.

These route/service tests do not substitute for browser rendering, responsive
layout, cookie transport over HTTPS, exhaustive tenant isolation or load testing.

## Files changed

Application:

- `src/lib/tasks/update-task.ts`
- `src/lib/tenant/queries.ts`
- `src/app/api/v1/members/[memberId]/role/route.ts`
- `src/app/api/v1/members/[memberId]/route.ts`
- `src/lib/auth/login-guard.ts`
- `src/app/api/v1/auth/password/route.ts`
- `src/lib/auth/context.ts`
- `src/app/api/v1/organizations/route.ts`
- `src/lib/ui/permissions.ts`

Tests and documentation:

- `scripts/test-core-postgres.ts` (new)
- `scripts/integration/request-context.ts` (new, test transport only)
- `tsconfig.integration.json` (new)
- `scripts/test-ui.ts`
- `package.json` (new test command only; dependency/lockfile unchanged)
- `docs/SECURITY.md`
- `docs/PHASE-2-IMPLEMENTATION-REPORT.md` (this report)

No new application module or architecture layer was introduced.

## Running the focused suite

1. Provision a **new**, dedicated local PostgreSQL database with a name matching
   `projectos_phase2_disposable_<unique_suffix>`; never repurpose a review database.
2. Configure `DATABASE_URL` privately for that database. Verify the host/database
   identity before running `npm run db:deploy`; do not copy a shared environment's
   configuration. Run `npm ci` and `npm run db:generate` if needed.
3. Set `PHASE2_DISPOSABLE_DB` to the exact verified database name and run
   `npm run test:core:postgres`. The command typechecks the harness, verifies the
   database identity, creates fixtures, executes the assertions and cleans its
   own fixtures. It does not call the development seed or reset the schema.
4. Remove only the disposable instance/database created for that test.

The `--baseline` mode is for reproducing the original four races against the
audited source revision with the harness copied into an isolated checkout. It
expects unsafe outcomes and is deliberately not the regression command.

## Remaining risks and handoff

No required Phase 2 PostgreSQL test is blocked. The four requested races and the
additional session bug have reproduction and regression evidence. This is not a
claim that every concurrency schedule has been covered: parent-task/dependency
graph races, concurrent reference-validation changes, and general in-flight role
revocation across all other endpoints remain outside these focused fixes.
Per-user/per-organization row locking trades some same-key concurrency for
correctness; lock contention/timeouts under load were not benchmarked.

Phase 1 simulation defects, snapshot/replay gaps, AI-model live verification,
schema warning and broader release-candidate testing remain for later phases.
No Phase 3 work was started. Push only this dedicated branch; do not merge main or
promote a deployment. The exact resulting commit and push outcome are provided in
the completion handoff; the committed report is versioned with the implementation.
