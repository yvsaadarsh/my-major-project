# Phase 5 — Integrated audit, testing and defect closure

Audit started 2026-11-05; completed 2026-11-07 (Asia/Calcutta). Branch: `finalisation/phase-5-integrated-verification`.
Isolated worktree: `/workspace/projectos-phase5`.

Current execution evidence is recorded below. Historical live results are not
fresh Phase 5 results. No live provider or deployment verification was performed.

## Scope and repository ancestry

The Phase 4 remote branch was checked against the requested exact SHA before
creating this isolated branch. The four requested commits were verified as ancestors with `git merge-base --is-ancestor`; final branch equality is recorded at handoff:

| Phase | Commit | Role |
|---|---|---|
| Phase 1 | `f30b8abbccb191edaa3a86bc4e041bafade684e0` | Audited handoff baseline. |
| Phase 2 | `090ea69ea1d506a93e1bb644e0e2f21485444768` | Core security/account concurrency corrections. |
| Phase 3 | `a23955f43ae15eed1bf47ae09ca1a043204ee552` | Simulation integrity and shared mutation effects. |
| Phase 4 | `d3f94e8079103f886d17b67bd0a474ec694af674` | AI failure handling and provenance. |
| Phase 5 | See completion handoff / `git rev-parse HEAD` | Integrated tests, E2E safety and scoped defect closure. |

The original checkout, all earlier phase worktrees, untracked audit/demo files,
private documents, credentials and review databases must remain preserved.
This phase authorizes fresh local disposable databases and local production-mode
Next.js testing, not production/Vercel/Neon changes, deployment, branch merging
or live Gemini calls.

## Evidence model

- **PASS:** the named check executed successfully on the current code with the
  described transport/database/browser. It is not a universal correctness claim.
- **FAIL:** an executed check found behavior contrary to its asserted contract.
- **NOT RUN:** no execution evidence was obtained for this phase.
- **BLOCKED:** a required check could not run because of a recorded prerequisite.
- **NOT APPLICABLE:** the condition does not belong to a feature's contract, such
  as malformed JSON for a prose-only stream.
- **Closed / partially closed / open / unverified:** defect disposition, separate
  from whether a command passed. A green fallback test does not close missing
  real-provider evidence.

The original Phase 1 evidence is the preserved local file
`/workspace/my-major-project/docs/FINALISATION-PHASE-1-AUDIT-2026-11-03.md`.
It audited the remote Phase 1 SHA without moving the older original checkout.
That untracked report, not an assumed `FINAL_AUDIT_REPORT.md`, supplies the
original finding IDs below. Later phase reports were cross-checked against the
actual code and assertions listed here.

## Master defect matrix: original Phase 1 findings

Disposition in this draft is **unverified for the Phase 5 rerun** where a final
execution result is recorded in the command ledger. The inspected implementation/test pair is explicit
so closure does not rely on the earlier reports' assertions alone.

| Original ID / severity | Affected module | Addressed by | Current implementation inspected | Current test evidence to execute | Disposition / residual |
|---|---|---|---|---|---|
| P1-01 / P1 | Simulation Apply, dependency routes and engine | Phase 3 | `src/lib/dependencies/validation.ts` checks both tenant-owned endpoints, at least one participating project endpoint, self/duplicate/cycle rules; ordinary POST and Apply share the organization MVCC lock. `review.ts` loads prospective external endpoints; removal uses scoped edges. | `test-simulation-postgres.ts`: supported cross-project preview/Apply; self, duplicate, cycle, unrelated, cross-tenant and wrong-project removal rejection; ordinary, Apply and controlled mixed opposite-edge races using independent backends; persisted health parity. | **Closed for the specified finding; current regression PASS.** Corrective code and substantive PostgreSQL assertions present. Organization locking trades throughput for graph integrity. |
| P1-02 / P1 | Snapshot mapping, review, Apply | Phase 3 | `intelligence/snapshot-token.ts` maps actual snapshot scheduling, completion, milestone/parent, external endpoint and history state; `simulation/review.ts` adds relevant eligibility/automation/notification inputs. Apply compares the canonical token inside Serializable before writes. | PostgreSQL stale cases cover task status/priority/due/completion, project dates, milestone state/date, edges, external endpoint, schedule history and eligibility/rule/preference changes. Pure tests cover ordering/canonical dates; irrelevant description/sibling edits remain accepted. | **Closed for the specified finding; current regression PASS.** The contract is content freshness at signed review time, not detection of every transient reverted edit. |
| P1-03 / P1 | Proposal contract and consumption | Phase 3 | `simulation/proposal.ts` uses purpose-separated HMAC-SHA256, nonce, tenant/project/reviewer/change/digest bindings and 15-minute expiry. Apply claims the existing unique activity ID atomically with effects. `validateReview` rejects no-op changes. | PostgreSQL tests reject alternate payload/signature, expiry, project/tenant/reviewer substitution, no-op issuance, repeated Apply for all eight types, concurrent consumption and consumed replay after state restoration; rollback permits legitimate retry. | **Closed for the specified finding; current regression PASS.** Consumption records must outlive token validity; unconsumed tokens may match exactly restored content during TTL. |
| P1-04 / P1 | `task_add` preview/Apply | Phase 3 | Apply explicitly sets DONE `completedAt` and signed effective `createdAt`; engine uses matching invariants and time. Non-DONE completion remains null. | PostgreSQL TODO/IN_PROGRESS/DONE persistence checks and preview-to-persisted health comparison. | **Closed for the specified finding; current regression PASS.** Effective review time is deliberate, distinct from actual consumption audit time. |
| P1-05 / P1 | Task service, status automation, history and simulation Apply | Phase 3 | Ordinary PATCH and Apply share `applyTaskUpdate`; task is locked/re-read, before/after history is written, deterministic status effects execute in the same transaction. Simulation audit remains distinct. Engine mirrors milestone and deletion-cascade effects. | PostgreSQL ordinary/Apply status and due-date comparisons; accurate history/slippage; injected notification failure rolls back task/milestone/audits/claims; retry and dedupe; parent cascade; concurrent history predecessor chain. | **Closed for the specified finding; current regression PASS.** Scheduled health narration keeps its separately documented executor semantics. |
| P1-06a / P1 (subcase of original P1-06) | Assigned-member task update | Phase 2, retained by Phase 3 | Task row lock/re-read plus MEMBER assignee predicate and `409 assignment_changed`; mutation/audit are atomic. | `test-core-postgres.ts` pauses after authorization, commits reassignment on an independent connection, verifies former assignee rejection, unchanged task and zero activity. | **Closed for the specified finding; current regression PASS.** This does not certify every in-flight authorization change on every route. |
| P1-06b / P1 (subcase) | Member role/removal | Phase 2 | `lockMemberManagement` locks organization, revalidates active ADMIN, then last-admin check and write share one transaction in both routes. | Core PostgreSQL barriers for concurrent admin demotion and deactivation; exactly one active admin survives and stale authority receives explicit 409. | **Closed for the specified finding; current regression PASS.** Same-organization contention is not load-tested. |
| P1-06c / P1 (subcase) | Login failure/lockout state | Phase 2 | `applyLoginFailure` locks user and folds failure into fresh state; successful login clears current stored failure state. | Eight independent failure updates retain eight increments; actual concurrent login requests, lockout, success reset and rolling-window expiry. | **Closed for the specified finding; current regression PASS.** Persisted account lockout is not rate limiting for every route. |
| P1-06d / P1 (subcase) | Password rotation/session epoch | Phase 2 | Password change uses hash+epoch conditional update and atomic increment, refusing stale concurrent writer without cookie. `requireAuthenticatedUser` checks persisted epoch. | Concurrent actual password routes produce one winner/409; winning hash/epoch checked; old sessions revoked; later rotation revokes earlier winner. | **Closed for the specified finding; current regression PASS.** Browser cookie transport and expiry are separate checks. |
| P1-07 / P1 | Gemini defaults and live evidence | Not closed by Phase 4 | Defaults remain `gemini-3.8-flash`; mocks and intercepted SDK transport do not contact Gemini. Historical 3.6/token-budget evidence remains dated. | No permitted live test in Phase 5. Current mocked failure handling is independently tested. | **Open / live behavior NOT RUN and unverified.** Requires separately authorized quota-available live verification in an isolated environment. No claim that current defaults are invalid. |
| P1-08 / P1 | Playwright configuration, setup, mutable tests | Phase 5 in progress | Original config accepted arbitrary `PW_BASE_URL` and reused existing servers without verifying database identity. The new fail-closed harness was inspected and exercised. | Required negative targets/acknowledgements/identity/reuse tests plus real guarded Chromium run. API-only operations must not be counted as browser interactions. | **Closed: guard and actual browser evidence PASS.** Must close test safety; hosted deployment remains outside scope. |
| P2-01 / P2 | Project schedule-history loader | Phase 3 | `project-snapshot.ts` filters organization and selected project task IDs in the SQL query before analysis; no arbitrary 2,000-row cap remains; stable createdAt/id ordering. | PostgreSQL 2,005-history-row regression and persisted parity; stale history test; unrelated-data stability. | **Closed for the specified finding; current regression PASS.** Missing-record bug corrected; query cost on very large history remains unbenchmarked. |
| P2-02 / P2 | Task–milestone composite FK | Not migrated | `prisma/schema.prisma` still combines nullable milestone ID with required organization ID and `onDelete: SetNull`. No ordinary milestone DELETE API is exposed. | Fresh migrations and composite-constraint rejection PASS; milestone-deletion probe NOT RUN; no production or schema mutation is justified solely to remove warning. | **Open.** Intended deletion design and its safe migration remain unresolved. Absence of a UI delete does not prove the SQL relation is correct. |
| P2-03 / P2 | UI role normalization | Phase 2 | `normalizeRole` returns null except ADMIN/MANAGER/MEMBER; `can` denies unknown roles. Server permission checks remain authoritative. | `test-ui.ts` malformed/missing/null/case-mismatched roles and valid-role grants; server malformed-role denial to be reported separately. | **Closed for UI normalization (68-check UI suite passes).** Backend malformed-role result is separately recorded under P5-02; UI controls alone never establish authorization. |
| P2-04 / P2 | Documentation/completeness boundaries | Phases 2–5, partial | Phase 3 states precise token/ABA contract; Phase 4 separates mocked and historical live evidence. No full milestone/dependency CRUD or PostgreSQL RLS claim is warranted. Private demo guides remain intentionally preserved, not published. | Current code/docs inspection, supported route inventory, fresh result ledger and Git preservation checks. | **Partially closed.** Live evidence, middleware maintenance, private demo publishing and unsupported CRUD remain explicit limits, not silently completed features. |

No original P0 finding was confirmed. That statement reports the historical
audit result, not absence of vulnerabilities.

## Additional findings from Phases 2–4

These findings had descriptive headings rather than original Phase 1 IDs. The
labels below identify the report items; they are not invented original IDs.
Severity is assessed for this integrated audit.

| Source item / assessed severity | Module and correction | Current proof inspected | Disposition |
|---|---|---|---|
| Phase 2 organization/session finding / P1 | `organizations/route.ts` now preserves the verified `auth.sessionEpoch` in its replacement cookie after organization creation. | Core PostgreSQL creates an organization after password change, then verifies replacement JWT epoch and authenticates it. | Closed for this finding; current regression PASS. |
| Phase 4 finding 1: provider diagnostic leakage / P1 | `ai/client.ts` emits fixed categories without raw responses/nested causes; `automation-policy.ts` emits fixed user messages. Client construction moved inside normalization. | Client sentinel-redaction tests and mocked policy/task failure matrix; raw provider strings must not appear in HTTP bodies. | **Closed for the tested provider error paths.** Current mocked/client suites pass; live provider output remains unverified. |
| Phase 4 draft usability/validation / P2 | Policy interpretation also validates ordinary create schema, condition parser and trigger compatibility; task parser rejects a one-character title. | Mocked unusable policy/task cases; valid supported draft remains accepted. | **Closed for the tested generated-output contracts.** Unconditional policy drafts remain rejected by established create schema; no condition is fabricated. |
| Phase 4 finding 2: quota retries / P2 | SDK retry allowlist excludes 429/400/401/403; streaming is one attempt. Simulation skips narration after interpretation request failure. | Real SDK with intercepted fetch: each quota/auth/malformed rejection makes exactly one transport request; route matrix checks only one provider call on interpretation failure. | **Closed for the tested SDK/route retry policy.** Manual retries and bounded selected transient-status retries remain possible. |
| Phase 4 finding 3: configuration bounds / P2 | Timeout capped at 120,000 ms; attempts at five; token budget at 8,192; positive values cannot floor below one. | Adapter configuration assertions and injected constructor failure/missing-key checks. | **Closed for the bounded configuration tests.** These do not establish total service-level latency under load. |
| Phase 4 finding 4: empty/incomplete output / P2 | Empty/whitespace streams and missing/non-STOP markers rejected; prose routes reject immediate completion; interpretation strings trim before nonempty validation. | Client valid/empty/partial/marker tests; route empty stream checks; UI interrupted forecast clears partial text. | **Closed for the tested completion/basic-output contract.** Semantically false but well-formed prose remains possible; numbers stay deterministic. |
| Phase 4 finding 5: hidden/unclear UI failures / P2 | Brief and forecast show unavailable/unconfigured notices; task parser uses structured errors; ordinary tools remain accessible. | UI notice/forecast state tests and Phase 5 real browser walkthrough to be recorded below. | Closed for this finding; current tests and browser coverage PASS. |
| Phase 4 finding 6: unmarked notification fallback / P2 | Narrator memoizes null after failures; newly emitted health notifications label AI-generated or computed fallback bodies without altering old rows. | Domain failure memoization plus PostgreSQL health-transition persistence, one request across rules, source labels, dedupe and successful notification delivery. | Closed for this finding; current regression PASS. Old stored unmarked notifications remain unchanged. |

## Files and areas inspected

This is a scoped inspection list, not a claim that every line was independently
reviewed or every route was exercised:

- Original Phase 1 audit; Phase 2/3/4 implementation reports; `AGENTS.md`;
  `ARCHITECTURE.md`, `SECURITY.md`, `LIVE-AI-VERIFICATION.md`.
- `src/lib/auth/{context,session,password,login-guard}.ts`, auth routes, organization
  routes, membership role/deactivation routes, tenant helpers and permission maps.
- `src/lib/tasks/update-task.ts`; dependency scope/validation; automation executor;
  project-intelligence snapshot/token; simulation proposal/review/engine; simulate
  and Apply handlers.
- `src/lib/ai/{client,automation-policy,notification-narrator,parse-helpers}.ts`;
  policy/task/brief/forecast/retrospective/simulation AI handlers; corresponding
  UI state handling and notification presentation.
- `prisma/schema.prisma`, migration chain, package scripts, Playwright config,
  E2E setup/fixtures/specifications; current core/simulation PostgreSQL,
  domain, mocked AI, client and UI test assertions.

Inspection established the described mechanisms in current source. It does not
replace the executable evidence ledger below or cover arbitrary concurrency
schedules, third-party infrastructure, penetration testing or dependency scanning.

## New Phase 5 issues, reproductions and fixes

| Finding / severity | Trigger and evidence | Correction / current boundary |
|---|---|---|
| P5-01 / P1 — mutable E2E target not enforced | Phase 4 config accepted arbitrary `PW_BASE_URL` and `reuseExistingServer: true`, while specs create/delete records. This was established directly from the predecessor file, without running the unsafe command. | Config-time validation, actual database identity verification, fresh-empty check, explicit server environment and harness-owned server described below. Negative suite: PASS, 26 checks, exit 0. Final browser execution remains in the ledger. |
| P5-02 / P2 — malformed backend role throws | `rolePermissions[role].includes` dereferenced an absent entry for unknown input. This denied access via an error but did not return the intended authorization response; persisted roles still use the database enum. | `hasPermission` now explicitly recognizes only ADMIN/MANAGER/MEMBER. Core tests exercise null/missing/unknown/case-mismatched/prototype-like inputs, deny every grant and require 403 from `assertPermission`. Final PostgreSQL runner result below. |
| P5-03 / P2 — caller cancellation not forwarded | AI routes did not pass their request signal into the adapter's existing cancellation option. A disconnected request could keep provider work alive until its timeout. | Task, policy and simulation calls now forward the signal. Prose routes combine request cancellation and response-body cancellation using an AbortController. Fake SDK transport confirms fast/stream cancellation reaches it, rejects safely and does not retry. Remote billing cessation remains unverified. |
| P5-04 / P2 — ordinary delete audit gaps | Inspection of ordinary task/project DELETE handlers found no corresponding audit append, unlike the distinct simulation audit path. | Open, documented consistency gap. Existing operations and their authorization are tested; this phase does not claim a universal mutation audit trail. |
| P5-05 / P3 — absent organization-switch capability | Route/UI inventory exposes organization creation, current organization and membership context, but no general switch endpoint/control. Creation changes active context and is tested separately. | NOT APPLICABLE as an existing switch workflow; requested switching demonstration remains unavailable. No new feature was introduced. |

Initial validation failures were harness/setup issues, not silently skipped tests:
the guarded server's environment object needed an explicit `NodeJS.ProcessEnv`
type; the new integrated harness needed concrete actor types; an initial fixture
used `NORMAL` instead of the existing notification priority `MEDIUM`. Initial
logs are retained separately; final command results must come from reruns.

## E2E safety design and negative tests

`e2e/safety.ts` validates configuration before mutable specs or global login:

1. Require `PW_E2E_TEST_MODE=1`, explicit `DATABASE_URL`, a unique
   `projectos_e2e_disposable_` database name, and `PW_DISPOSABLE_DB` exactly equal
   to that name. The prefix alone does not establish identity.
2. Permit PostgreSQL URLs only with loopback client hosts. Reject query/hash
   overrides that could redirect host/database selection. Permit only plain HTTP
   loopback browser origins with an explicit unprivileged port; reject paths,
   credentials, HTTPS, remote hosts and query overrides.
3. The launcher opens PostgreSQL and checks `current_database()` against the
   acknowledged name before seed execution. It requires empty users/organizations
   in the migrated schema; an already-populated database cannot be reseeded.
4. Check the application port is free before seeding. Playwright also uses
   `reuseExistingServer: false`; its command is only `e2e/guarded-server.ts`.
5. Seed and launch `next start` with the verified explicit `DATABASE_URL`, blank
   `GEMINI_API_KEY`, `NODE_ENV=production` and a newly generated session secret.
   Saved environment files cannot replace these explicit values.
6. Global setup rechecks actual database identity and the invocation marker/PID
   before logging in. Marker/storage state files stay in ignored `e2e/.auth`
   with restrictive creation modes; no key or connection string enters the marker.

`test-e2e-safety.ts` passed 26 checks (exit 0). It rejects missing test mode/URL/
acknowledgement, mismatched acknowledgement, production and remote targets,
HTTPS loopback, production database names, remote Neon/IP connections, connection
query overrides, invalid protocol, nonunique names, browser credentials/paths/
queries and privileged ports. An actual occupied listener and the actual launcher
prove failure before database/seed operations. The exported Playwright config is
checked for no reuse, guarded command and explicit safe environment. A real
PostgreSQL connection proves matching identity and rejection of a deliberately
mismatched expected identity. These tests perform no application writes.

Every new browser invocation needs a new empty migrated database. Tests cannot be
rerun by reseeding the previous browser database. The guard is an accidental
misconfiguration boundary for this controlled local environment, not a claim of
protection against an administrator replacing local binaries or tampering with
the host during execution.

## Database and migration evidence

Container: `projectos-phase5-pg-20261105`, PostgreSQL 16 (`postgres:16-alpine`),
published only to `127.0.0.1:55435`. Before migrations, read-only identity queries
verified each database name and server address; Docker port mapping established
the loopback client endpoint. A container's internal server address is distinct
from its loopback-published client endpoint.

| Purpose | Fresh database |
|---|---|
| Phase 2/core concurrency | `projectos_phase2_disposable_phase5_20261105` |
| Phase 3/simulation and notification persistence | `projectos_phase3_disposable_phase5_20261105` |
| Integrated role/tenant/constraint audit | `projectos_phase5_disposable_20261105` |
| Initial guarded browser run | `projectos_e2e_disposable_20261105_01` |

The existing nine migrations applied successfully from empty databases (exit 0),
and Prisma client generation succeeded. `prisma db push` was not used. Final
browser seed/startup evidence and any additional fresh browser-run database names
must be reconciled with the browser ledger. No schema or migration was added or
changed in this phase; Phase 3/4 also introduced none. No review, shared, Neon,
Vercel or production database was migrated, reset or seeded.

The new integrated PostgreSQL harness uses real auth, guards, Prisma and an
independent read connection to test ADMIN/MANAGER/MEMBER endpoint permissions,
foreign tenant resource IDs, attempted client tenant override, notification
ownership, composite foreign keys and rollback after a constraint violation.
Only Next request-cookie transport is supplied by the harness; it is not a mock
transaction or mocked simultaneous-Promise concurrency test.

## Browser coverage ledger

The final Chromium run executes 26 tests with no skipped tests against a guarded
production-mode server. Exact API versus browser evidence:

| Area | Result and evidence |
|---|---|
| ADMIN/MANAGER/MEMBER login | PASS — real browser form submission, dashboard and role controls. |
| Project/task workflows | PASS — UI project/task creation, task edit/status/delete; API project edit then browser refresh. |
| Milestones/dependencies | PASS — API milestone creation/association then UI progress; UI dependency insertion and cycle rejection. No milestone-create UI exists. |
| Intelligence/simulation | PASS — computed panels with AI disabled; browser preview leaves task/history unchanged, Apply persists, stale UI reports conflict; API replay returns409. All eight types separately pass PostgreSQL. |
| AI unavailable/manual Policy Studio | PASS — explicit notices; manual draft/save/activation; generated draft UI uses intercepted mocked output only. |
| Notifications/navigation | PASS — deterministic scheduled delivery, read-state persistence and refresh. Real-PG smart-narrator fallback separately verified with fake SDK. |
| Diagnostics | PASS for asserted runtime/hydration errors in integrated workflow. Local Vercel script404/MIME errors are expected because this is not Vercel; no analytics collection claim. Expected cycle409 and unavailable501 responses are retained. |

Run1:25passed/1failed (edit dialog interaction before context settled).
Run2 focused:4passed/1failed (ambiguous heading selector matched h1 and h2).
The final test waits for related task context and targets h1; no assertion was
removed. Initial traces/screenshots and final artifacts are retained outside Git
under `/workspace/.onboarding/results/phase5-20261105/browser-run*`.
Fresh E2E databases were used for each run; none was reset or reseeded.

## Current command result ledger

Historical results from Phases 2–4 are background only. Populate from fresh
Phase 5 command logs after the final source changes:

| Command/check | Phase 5 result | Evidence/interpretation |
|---|---|---|
| `npx tsx scripts/test-e2e-safety.ts` with guarded env | **PASS**, exit 0, 26 checks | Before any mutable browser run. |
| `npm run db:deploy` / Prisma generation | **PASS**, exit 0 | Nine migrations on each new database; install/build generated Prisma. |
| `npm run test:core:postgres` | **PASS**, exit 0, 84 checks | Real PostgreSQL and independent connections. |
| `npm run test:integrated:postgres` | **PASS**, exit 0, 141 checks | Actual three-role endpoint matrix, IDOR, constraints and rollback. |
| `npm run test:simulation:postgres` | **PASS**, exit 0, 147 checks | Eight types, persistence, concurrency, effects and AI-disabled fallback. |
| `npm run test:domain` | **PASS**, exit 0, 461 checks | Pure domain/injected narrator evidence. |
| `npm run test:ai` | **PASS**, exit 0, 453 assertions | Mocked route evidence. |
| `npm run test:ai:client` | **PASS**, exit 0, 50 checks | Injected client/intercepted SDK transport, no live network. |
| `npm run test:ui` | **PASS**, exit 0, 68 checks | Component/hook evidence, not full browser E2E. |
| `npm run typecheck` | **PASS**, exit 0 | Include integration/browser harness coverage where configured. |
| `npm run lint` | **PASS**, exit 0 | No checks weakened. |
| `npm run build` | **PASS**, exit 0 | Production-mode build. |
| `npm run test:e2e` | **PASS**, exit 0, 26 tests / 0 skipped | Production-mode isolated local server. |
| Live Gemini | **NOT RUN** | Explicitly prohibited; current live behavior unverified. |
| Vercel/Neon/production verification | **NOT RUN** | No deployment or remote writes authorized. |
| Security certification | **NOT APPLICABLE** | No certification claim. |

## Focused security conclusions and limits

Current design uses application tenant filters, server-derived active membership
and composite foreign keys. It does **not** establish PostgreSQL Row-Level
Security: no RLS configuration or RLS test is claimed. UI visibility is not an
authorization boundary. Authenticated route/service tests must establish the
actual role and tenant rejections.

Phase 2 locks and conditional writes protect their named races. Phase 3 binds
reviewed proposals and atomically consumes them with required effects. These
mechanisms do not prove that every unrelated write path is serializable or that
all in-flight role/reference changes are revalidated. Final security audit
findings and test evidence will be added here.

Existing limitations requiring truthful handoff include:

- Current Gemini defaults/hosted connectivity/quota and complete live output are
  unverified. Historical live evidence is not current code certification.
- AI prose has no semantic fact verifier. Only deterministic inputs, schema,
  completion and bounded output properties are enforced.
- Content-based simulation freshness permits unconsumed identical restored state
  within the signed TTL; consumed proposals remain used. Audit consumption rows
  must be retained for the token lifetime.
- Full project history loading and organization-level dependency locks have no
  high-load benchmark. Scheduled health computation has its existing distinct
  history contract.
- Composite milestone deletion behavior remains an explicit design issue unless
  a justified, tested correction is recorded; no risky warning-only migration.
- No general milestone/dependency CRUD claim beyond exposed routes and supported
  simulation operations. No new product capability is added to fill missing UI.
- Existing security-document gaps (CSRF defense, non-auth abuse limits, recovery,
  MFA, inline CSP scripts, CI scanning/coverage and retention) require separate
  risk assessment. They cannot be called fixed merely because this phase passes.
- Browser execution does not prove hosted HTTPS/deployment-protection behavior,
  all responsive layouts, load behavior or all possible malicious inputs.

## Exact reproduction commands

Run in the isolated Phase 5 worktree. The example uses new names so it cannot
silently repurpose the audit databases. If a name/port already exists, choose a
new one; never drop an existing database to make these commands succeed. In the
managed environment use the local Docker socket and runtime proxy/CA guidance.
The following credentials are fictional local trust-test configuration only.

```bash
npm ci --cache /workspace/.npm
export GEMINI_API_KEY=
docker --host=unix:///var/run/docker.sock run -d --name projectos-phase5-recheck \
  -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=projectos_phase5_disposable_recheck_20261106 \
  -p 127.0.0.1:55436:5432 postgres:16-alpine
docker --host=unix:///var/run/docker.sock exec projectos-phase5-recheck pg_isready -U postgres
```

After readiness succeeds, create separate new core, simulation and E2E databases:

```bash
for db in projectos_phase2_disposable_recheck_20261106 projectos_phase3_disposable_recheck_20261106 projectos_e2e_disposable_recheck_20261106; do
  docker --host=unix:///var/run/docker.sock exec projectos-phase5-recheck createdb -U postgres "$db"
done
docker --host=unix:///var/run/docker.sock port projectos-phase5-recheck
for db in projectos_phase5_disposable_recheck_20261106 projectos_phase2_disposable_recheck_20261106 projectos_phase3_disposable_recheck_20261106 projectos_e2e_disposable_recheck_20261106; do
  docker --host=unix:///var/run/docker.sock exec projectos-phase5-recheck psql -h 127.0.0.1 -U postgres -d "$db" -Atc 'SELECT current_database(),inet_server_addr();'
done
```

Only after those names and the loopback mapping are verified:

```bash
for db in projectos_phase5_disposable_recheck_20261106 projectos_phase2_disposable_recheck_20261106 projectos_phase3_disposable_recheck_20261106 projectos_e2e_disposable_recheck_20261106; do
  DATABASE_URL="postgresql://postgres@127.0.0.1:55436/$db" npm run db:deploy
done
DATABASE_URL=postgresql://postgres@127.0.0.1:55436/projectos_phase2_disposable_recheck_20261106 PHASE2_DISPOSABLE_DB=projectos_phase2_disposable_recheck_20261106 npm run test:core:postgres
DATABASE_URL=postgresql://postgres@127.0.0.1:55436/projectos_phase3_disposable_recheck_20261106 PHASE3_DISPOSABLE_DB=projectos_phase3_disposable_recheck_20261106 npm run test:simulation:postgres
DATABASE_URL=postgresql://postgres@127.0.0.1:55436/projectos_phase5_disposable_recheck_20261106 PHASE5_DISPOSABLE_DB=projectos_phase5_disposable_recheck_20261106 npm run test:integrated:postgres
npm run test:domain
npm run test:ai
npm run test:ai:client
npm run test:ui
npm run typecheck
npm run lint
npm run build
export DATABASE_URL=postgresql://postgres@127.0.0.1:55436/projectos_e2e_disposable_recheck_20261106
export PW_E2E_TEST_MODE=1
export PW_DISPOSABLE_DB=projectos_e2e_disposable_recheck_20261106
export PW_BASE_URL=http://127.0.0.1:3145
export PW_CHROMIUM=/usr/bin/chromium
npx tsx scripts/test-e2e-safety.ts
npm run test:e2e
```

Do not start Next manually or run `db:seed` before E2E. The verified launcher owns
seeding and startup; it refuses populated databases. Preserve `test-results/`,
traces/screenshots and command logs outside Git before retrying with a new E2E
database. `e2e/.auth` contains session material and must stay private/ignored.
After collecting evidence, remove only the recheck container created above:

```bash
docker --host=unix:///var/run/docker.sock rm -f -v projectos-phase5-recheck
```

## Final Git and preservation handoff

The exact final SHA, remote equality and clean status are recorded in the completion
handoff and local `handoff.json` evidence after committing this report.
Record all files changed and confirm earlier branches/worktrees are preserved.
No force-push, main merge, production/Vercel/Neon operation or review-data overwrite
may be reported as completed work. Stop after the requested Phase 5 handoff.

## Additional verification limits

Organization switching is absent, not a tested existing workflow. Expired JWT
transport and every possible role-revocation schedule are not exhaustively
covered by this run. Milestone deletion remains a source-confirmed open issue;
no warning-only migration was attempted. Current live AI is NOT RUN/unverified,
and its original P1 verification finding remains open.

## Files changed

- `docs/PHASE-5-INTEGRATED-AUDIT-REPORT.md`
- `docs/SECURITY.md`
- `e2e/core-workflows.spec.ts`
- `e2e/dashboard-review.spec.ts`
- `e2e/fixtures.ts`
- `e2e/global-setup.ts`
- `e2e/guarded-server.ts`
- `e2e/integrated-ui.spec.ts`
- `e2e/policy-studio.spec.ts`
- `e2e/role-gating.spec.ts`
- `e2e/safety.ts`
- `e2e/simulation.spec.ts`
- `package.json`
- `playwright.config.ts`
- `scripts/doubles/ai.ts`
- `scripts/test-ai-client.ts`
- `scripts/test-ai-routes.ts`
- `scripts/test-core-postgres.ts`
- `scripts/test-e2e-safety.ts`
- `scripts/test-integrated-postgres.ts`
- `scripts/test-notification-narrator.ts`
- `src/app/api/v1/ai/parse-task/route.ts`
- `src/app/api/v1/automations/interpret/route.ts`
- `src/app/api/v1/intelligence/projects/[projectId]/forecast/route.ts`
- `src/app/api/v1/intelligence/projects/[projectId]/narrative/route.ts`
- `src/app/api/v1/intelligence/projects/[projectId]/simulate/route.ts`
- `src/app/api/v1/projects/[projectId]/milestones/[milestoneId]/retrospective/route.ts`
- `src/lib/ai/automation-policy.ts`
- `src/lib/rbac.ts`
- `tsconfig.integration.json`
