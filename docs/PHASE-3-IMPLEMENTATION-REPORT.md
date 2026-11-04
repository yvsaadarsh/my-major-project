# Phase 3 — What-If simulation and data consistency

Date: 2026-11-04. Branch: `finalisation/phase-3-simulation-integrity`.
Verified Phase 2 base: `090ea69ea1d506a93e1bb644e0e2f21485444768`.
Phase 1 ancestor: `f30b8abbccb191edaa3a86bc4e041bafade684e0`.

## Preparation and preservation

Fetched Phase 2 from GitHub, independently checked its SHA with `git ls-remote`,
verified the audited ancestor, and read the Phase 2 implementation report. The
repository's limited fetch configuration returned the remote commit in
`FETCH_HEAD`; the new worktree was created from that verified object, not a stale
or assumed remote-tracking ref. Worktree: `/workspace/projectos-phase3`.

The original handoff checkout, its five untracked audit/demo files, private
review pack, credentials and review databases were preserved. A temporary
baseline reproduction script in the Phase 2 worktree was copied to local evidence
and removed after use; Phase 2 is clean. No authentication/session/RBAC-matrix
changes were made. The existing task deletion permission is now enforced by
simulation Apply as well. No Vercel/Production/main operations, live Gemini calls,
provider/model/prompt changes or Phase 4 work occurred.

## Reproduction evidence

Using unchanged Phase 2 application code against the new disposable PostgreSQL
instance reproduced seven unsafe outcomes: unrelated same-tenant dependency
addition; cyclic dependency addition; unchanged fingerprint after a project
deadline edit; two successful applications of a no-op proposal; substitution of a
different payload using the same state token; DONE task creation with null
`completedAt`; and due-date Apply without task-level schedule history.

Later integration testing exposed a further mixed-route race in the first fix:
ordinary dependency insertion returned 201 while concurrent Apply returned 200,
leaving two opposite edges. SELECT FOR UPDATE alone did not refresh a waiting
Serializable transaction's snapshot when the organization row itself was
unchanged. This failed result was retained, not reported as a pass. The final
regression forces the ordinary writer to hold the lock, observes Apply waiting
through `pg_stat_activity` using another connection, then releases the writer.
The final code allows one commit and returns 409 for the conflicting Apply.

## Fixes and contracts

### P1-01: dependency validity

Shared validation checks both tenant-owned endpoints, project participation,
self-edges, exact duplicates and cycles using the existing graph algorithm.
At least one endpoint must belong to the edited project; cross-project edges
remain supported. `DEPENDS_ON` is direction-normalized and `RELATED_TO` remains
non-ordering. Removal is scoped to an edge touching the selected project.
Invalid changes fail before a successful preview. Prospective external endpoints
are loaded for the engine instead of being silently ignored.

Both ordinary insertion and Apply use the shared organization row-version lock:
`UPDATE organizations SET updated_at = updated_at WHERE id = ...`. This changes
no visible organization field but advances its MVCC version. A Serializable
waiter detects the concurrent writer rather than accepting an old graph.
Structured PostgreSQL write-conflict/deadlock errors, including PrismaPg's P2010
wrapper, map to 409; unrelated raw-query/constraint errors are not all mislabeled
as staleness.

### P1-02: exact snapshot contract

A preview uses read-only Repeatable Read; Apply uses Serializable. The same
snapshot loader and canonical digest mapping are used on both paths. Relevant
persisted state includes:

- Project identity/status/name and scheduling/creation dates.
- Local task identities, status, priority, due/completion/creation dates,
  assignee, title, parent and milestone association.
- Milestone identity/name/status/date and scoped dependency identities,
  direction/type and endpoint project membership.
- Relevant external endpoint state and prospective dependency endpoints.
- Full project-scoped derived schedule-change history.
- Proposed assignee membership and milestone eligibility.
- The dependency component affecting proposed-edge cycle validity.
- Applicable task-status rule definitions and dedupe claims; eligible manager
  recipients, effective notification preferences and matching unread dedupe state.

Descriptions, generic updatedAt fields, unrelated audit metadata, rule counters
and unconnected sibling task edits are excluded. Arrays and dates are canonicalized;
reordering database rows does not invalidate a proposal. History is scoped before
analysis and is no longer arbitrarily capped at 2,000 rows: the old cap could
change the after-state calculation when a new history event displaced an old one.
Large-history query cost remains a performance limitation to measure.

Clock-dependent analysis is fixed at signed `reviewedAt`, with a 15-minute
validity window. New task creation/completion and generated schedule-history
timestamps use this effective review time; the simulation-consumption audit
records actual persistence time. Numeric equality is assessed at the same
reviewed time, not at an arbitrarily later wall clock.

### P1-03: signed approval and durable one-time consumption

The proposal is an HMAC-SHA256 authenticated payload, purpose-separated from
other uses of the existing session signing secret. It binds validated change,
tenant, project, reviewer, snapshot digest, random nonce, review time and expiry.
Apply requires the signed proposal plus the exact validated change and digest.
The fingerprint alone carries no authorization.

No-op status/reassignment/date changes return `409 simulation_noop` before any
proposal is issued. Invalid signatures, substituted payload/context, expired
proposals, stale snapshots and consumed proposals are rejected. Ordinary same-
status task PATCH remains supported; this no-op policy is specific to simulation.

**No migration:** `ActivityLog.id` already provides a unique durable key. Apply
uses the signed nonce as the `project.simulation_applied` audit ID inside the
same transaction as the mutation and required effects. Rollback releases the
claim; success consumes it once, including concurrent requests and replay after
returning state to its earlier values. Simulation itself writes no claim row.
Retain these consumption rows at least until the token expires. Rotating
`SESSION_SECRET` invalidates outstanding proposals.

An unconsumed token can match exactly restored content within the approval
window. This is deliberately content-based freshness, not a promise to detect
every transient edit that left no relevant persisted difference. A consumed
token cannot be revived by restoring content. Existing unsigned clients must
reload and simulate again; they cannot manufacture a replacement fingerprint.

### P1-04: completed-task persistence

Preview and Apply set completion timestamps for newly created DONE tasks and
leave them null for TODO/IN_PROGRESS tasks. Both use the signed effective time.
Persisted health/velocity inputs are tested against the preview at that time.

### P1-05: shared mutation and required effects

The shared task-update service locks/re-reads the current task in the caller's
transaction, preserves Phase 2's assignment guard, writes the mutation, and
records accurate status/date history. Concurrent ordinary edits therefore log
the committed predecessor rather than a stale pre-transaction copy.

Deterministic task-status automation claims, actions and rule counters now run
in that same transaction for ordinary and simulated updates. Notification,
milestone or audit persistence failure rolls everything back. No external AI
request occurs in this transaction. The scheduled/health-narration executor
retains its existing separate behavior. Rule/action planning is shared with
preview for milestone-status changes, so the displayed health accounts for them.

| Change | Required persisted effects |
|---|---|
| task_status | Status/completion invariant, one task status audit, eligible deterministic status automations and dedupe claims, simulation audit. |
| task_reassign | Active-member validation, assignment update, task update audit, simulation audit. |
| task_due_date | Date update, task history with from/to dates for slippage, simulation audit. |
| task_add | Task creation/completion invariant, task-created audit, simulation audit; no synthetic status-transition event. |
| task_remove | Ordinary deletion permission, actual descendant/edge cascade, task-deleted audit, simulation audit. Preview mirrors the descendant cascade. |
| milestone_date | Scoped date update, milestone audit, simulation audit. |
| dependency_add/remove | Shared scope/graph validation, edge mutation/audit and simulation audit. |

Audits with different purposes are retained; replay does not add a second
simulation/task/automation event. Existing status-rule dedupe remains keyed by
rule/task/destination status; this phase does not redesign that established policy.

## Database and validation evidence

Created a new `postgres:16-alpine` container, `projectos-phase3-pg-20261104`, bound
to loopback port 55433. Verified database identity before applying the existing
nine migrations. No new or edited migration exists.

- Simulation database: `projectos_phase3_disposable_20261104`.
- Separate Phase 2 regression database, also newly created in this container:
  `projectos_phase2_disposable_phase3_regression`.
- Neither database is a review, Neon, Vercel, shared-team or production database.
- Test runners refuse non-loopback targets and require matching explicit
  disposable-name acknowledgements. They generate fictional fixtures, verify
  independent PostgreSQL backend PIDs and clean only their recorded fixture IDs.
- Actual Prisma, PostgreSQL, authentication/JWTs, permissions and route/service
  implementations run. Only Next's request-cookie transport is supplied by the
  test harness. Controlled observers/barriers do not fake database results.

| Final command | Result |
|---|---|
| `npm run test:simulation:postgres` | PASS — 135 checks, including strict integration-harness typechecking. |
| `npm run test:core:postgres` | PASS — all 70 Phase 2 checks. |
| `npm run test:domain` | PASS — 444 checks, including eight new pure simulation checks. |
| `npm run test:ai` | PASS — 275 mocked route assertions. |
| `npm run test:ai:client` | PASS — 31 client checks. |
| `npm run test:ui` | PASS — 51 checks, including simulation deletion permission rendering. |
| `npm run typecheck` | PASS. |
| `npm run lint` | PASS. |
| `npm run build` | PASS; existing middleware convention warning remains. |
| Browser E2E / live Gemini / deployment smoke | NOT RUN. No provider quota consumed. |

PostgreSQL checks cover all eight change types and their successful persistence,
read-only previews, repeated Apply, TODO/IN_PROGRESS/DONE creation, health parity,
relevant stale fields, external endpoints, schedule history beyond the old cap,
no-op rejection, payload/signature/context/expiry protection, state restoration,
concurrent consumption, ordinary/Apply/mixed dependency races, required-effect
rollback/retry, milestone progress, notification deduplication, task history and
parent-deletion cascades. The mixed race explicitly observes lock waiting on an
independent connection. No required PostgreSQL case is BLOCKED.

Mock tests were adapted to the stricter contract: invalid references fail at
preview, successful mutations have both task and simulation audits, and missing
AI yields explicit deterministic fallback. No assertions were disabled; a prior
vacuous rollback assertion was strengthened. The live harness and stale/replay
E2E caller were updated to echo signed proposals but were not executed.

Local evidence: `/workspace/.onboarding/results/phase3-20261104/`, including the
baseline reproduction and the initial mixed-race failure. Initial test failures
were investigated and fixed; only the final successful commands are marked PASS.

## Reproduction procedure

Create a new isolated local PostgreSQL instance. Verify host and database name
before migrations, then privately configure `DATABASE_URL` for a database named
`projectos_phase3_disposable_<unique_suffix>`. Set `PHASE3_DISPOSABLE_DB` to that
exact name and run `npm run db:deploy`, then `npm run test:simulation:postgres`.
For `test:core:postgres`, create a separate new database matching its Phase 2
prefix and supply its matching `PHASE2_DISPOSABLE_DB` acknowledgement. Never copy
shared review configuration or run the development reset/seed for these suites.
Remove only the disposable resources created for the tests afterward.

## Files changed

- `docs/ARCHITECTURE.md`
- `docs/LIVE-AI-VERIFICATION.md`
- `docs/PHASE-3-IMPLEMENTATION-REPORT.md`
- `docs/SECURITY.md`
- `e2e/stale-replay.spec.ts`
- `package.json`
- `scripts/doubles/db.ts`
- `scripts/test-ai-live.ts`
- `scripts/test-ai-routes.ts`
- `scripts/test-simulation-domain.ts`
- `scripts/test-simulation-postgres.ts`
- `scripts/test-ui.ts`
- `src/app/api/v1/intelligence/projects/[projectId]/apply/route.ts`
- `src/app/api/v1/intelligence/projects/[projectId]/simulate/route.ts`
- `src/app/api/v1/projects/[projectId]/dependencies/route.ts`
- `src/components/simulation/SimulationDiff.tsx`
- `src/components/simulation/SimulationWorkspace.tsx`
- `src/lib/automation/executor.ts`
- `src/lib/dependencies/validation.ts`
- `src/lib/domain/simulation/engine.ts`
- `src/lib/domain/simulation/snapshot-token.ts`
- `src/lib/domain/work-intelligence.ts`
- `src/lib/intelligence/project-snapshot.ts`
- `src/lib/intelligence/snapshot-token.ts`
- `src/lib/simulation/proposal.ts`
- `src/lib/simulation/review.ts`
- `src/lib/tasks/update-task.ts`
- `src/lib/ui/api-client.ts`
- `src/lib/validators.ts`
- `tsconfig.integration.json`

## Remaining limits and handoff

This is not full production-readiness certification. Browser transport/rendering,
load behavior, high-contention timeouts and very large histories remain untested.
Organization-level dependency serialization trades throughput for correctness.
Historical live Gemini evidence was not refreshed; deterministic simulation
success must not be described as a live AI result. Existing middleware and
schema maintenance warnings are outside this patch.

Phase 2 authentication/RBAC fixes remain intact. There are no schema migrations,
provider/model changes, Vercel/Production modifications or branch merges. Phase 4
and deployment work must wait for the next instruction. The final commit SHA and
remote push outcome are recorded in the completion handoff; this report is
committed with the implementation.
