# Phase 4 — AI reliability and graceful degradation

Date: 2026-11-04. Branch: `finalisation/phase-4-ai-resilience`.
Verified Phase 3 base: `a23955f43ae15eed1bf47ae09ca1a043204ee552`.
Worktree: `/workspace/projectos-phase4`.

## Scope and preservation

Verified the Phase 3 branch on GitHub with `git ls-remote`, fetched it, and
created the isolated Phase 4 branch from that exact commit. The original
handoff checkout, Phase 2/3 worktrees, untracked demo/audit files, private review
pack, credentials and review databases were preserved. This phase changes
failure handling and presentation of existing capabilities; it adds no AI
capability, schema migration, dependency, provider, model or prompt change.

No live Gemini request was made. Tests use injected clients, intercepted SDK
transport, route doubles or AI-disabled database harnesses. No Vercel settings,
production data, branch merges or Phase 5 work were performed. Final commit and
verified push result belong in the completion handoff after validation.

## Existing integration inventory

All provider calls are server-side through `src/lib/ai/client.ts`. Tenant and
permission checks remain in the application layer. `TASK_EXTRACT_SYSTEM` is an
exported prompt without an active provider caller; it is not another implemented
feature. There are seven user-facing AI workflows, with two AI calls in simulation.

| Workflow and route | Data sent to provider | Accepted output | Failure/fallback and UI |
|---|---|---|---|
| Task composition — `POST /api/v1/ai/parse-task` | User's task text (max 500 characters), tenant-scoped project name, reference date. No tenant/project ID is sent. | Extracted JSON object with a title of at least two characters (matching ordinary creation); bounded title/description/notes; normalized priority and optional date. | 501 when disabled, 502 for provider failure, 422 for unusable output. No invented draft. The command palette keeps input and shows a usable error directing the user to ordinary task creation. Saving remains a separate authorized task request. |
| Policy Studio — `POST /api/v1/automations/interpret` | Policy text (max 2,000 characters) plus supported trigger/action/condition vocabulary. No tenant or existing-rule database rows are sent. | Zod-validated rule fields or explicit `unsupported`, followed by ordinary create-schema and deterministic condition validation. Health triggers cannot carry task-field conditions. Deterministic conflict checking follows validation. | 501 disabled, 502 unavailable/invalid generation, 422 unsupported policy. No synthesized rule. The manual rule form remains available; successful drafts require review, save, then separate activation. |
| What-If interpretation — `POST /api/v1/intelligence/projects/[projectId]/simulate` | Scenario, structured change description and summary (including relevant target IDs), project name, computed health score/band and open-task count. | `simulated` plus a trimmed nonempty bounded intent, or `needs_clarification` plus a trimmed nonempty bounded question. | Invalid JSON/schema or missing provider uses an explicit generic interpretation fallback. A provider request failure skips the second AI call. The validated structured change and deterministic diff remain authoritative. |
| What-If narration — same `simulate` route | Scenario/intent, project name, deterministic baseline/modified scores and bands, delta, verdict/severity, affected-task count and signal changes. | Buffered, nonempty completed prose; incomplete/non-STOP streams are rejected. | Deterministic narration plus `aiProvenance.narration = fallback`. UI labels interpretation and narration independently; numbers are deterministic regardless of provenance. Phase 3 signed proposal/Apply protocol is retained. |
| Project health brief — `GET /api/v1/intelligence/projects/[projectId]/narrative` | Project name, computed health/factor evidence, dependency/slippage/velocity/confidence metrics, at most the top bottleneck and worst-slipping task titles. | Nonempty completed text stream; no semantic prose schema. | 501 disabled; 502 before streaming on provider/empty-output failure; interrupted body rejects. No prose fallback. Visible unavailable notice; deterministic health, dependency and schedule panels remain usable. |
| Forecast — `GET /api/v1/intelligence/projects/[projectId]/forecast` | Project name and computed trend/count/ratio/deadline metrics, without raw task titles or descriptions. | Nonempty completed text stream. Fewer than five open tasks or project age under 14 days returns explicit `insufficient` before provider invocation. | Same unavailable behavior as the brief; insufficient-history message remains distinct. Partial failed text is discarded. No generated dates or fallback forecast are fabricated. |
| Milestone retrospective — `GET /api/v1/projects/[projectId]/milestones/[milestoneId]/retrospective` | Milestone name/status, due and closure dates, task completion/overdue counts and aggregate slippage. No task titles, comments or descriptions. | Nonempty completed text stream; closed milestones only (DONE/MISSED). | No prose fallback. Modal shows unavailable/incomplete-output guidance and a manual retry button. Ordinary milestone/task data remain available. |
| Smart notification narration — `POST /api/v1/automations/run` through scheduled `PROJECT_HEALTH_CHANGED` rules | Project name, old/new health band, computed score, top factor/cost and open/overdue counts. | Sanitized single-line text of 1–240 characters. | Missing key, exceptions, blank or overlong output resolve to `null`; existing deterministic notification body is preserved. New messages explicitly prefix `AI-generated summary:` or `Computed summary (AI unavailable):`. Memoization shares one result/failure per health transition. Ordinary task-status notifications do not call AI. |

The inventory lists simulation's two calls separately to make the data boundary
clear. AI text is a suggestion, not a source of numeric truth. Prose validation
proves completion and basic usability, not factual accuracy or prompt compliance.

## Findings and corrections

1. **Provider diagnostic leakage.** The policy interpreter previously returned
   caught `Error.message` directly through the API. Adapter normalization kept
   portions of arbitrary provider/generic text after scrubbing only the exact
   configured key. It could therefore expose other provider details. Adapter
   errors now use fixed categories without raw response text or nested causes;
   policy failure/invalid-output messages are fixed user-facing text. Client
   construction is inside the normalization boundary as well. Policy drafts also
   pass the ordinary create schema and deterministic condition parser before
   being presented, so an unsavable or unexecutable rule is unavailable instead
   of appearing ready to approve.
2. **Quota retries and duplicate follow-up work.** The SDK retry allowlist
   included 429. It now excludes quota, authentication, permission and malformed
   request failures. Only 408/500/502/503/504 remain eligible for bounded SDK
   retries; streaming has one attempt. Simulation skips narration if the first
   provider request fails, avoiding another known-failing request in that flow.
   Invalid returned JSON can still use the separate narration call because the
   provider did complete a request; its interpretation remains fallback.
3. **Unbounded configuration edge cases.** Timeout was described as bounded but
   lacked an upper cap; positive fractional integers could floor to zero.
   Timeout is now at most 120,000 ms, total attempts at most five and token
   budgets at most 8,192; positive numeric values cannot floor below one.
   Provider/model defaults and prompts are unchanged.
4. **Empty or incomplete output.** A STOP marker without meaningful text could
   be accepted as successful streaming. The adapter now rejects empty/whitespace
   streams, and prose routes reject immediate end-of-stream before constructing
   a successful response. Non-STOP and missing completion markers remain errors.
   Simulation rejects whitespace-only intent/question strings. Failed streaming
   UI clears partial output and ignores aborted responses.
5. **Hidden or vague failure states.** Brief/forecast missing-key states no
   longer silently hide their sections. The shared notice distinguishes a
   disabled environment from unavailable/incomplete output and explains that
   computed data and ordinary tools remain available. Task-parser errors use
   the existing API error envelope so the palette receives the intended text.
   A one-character generated task title is rejected, matching ordinary task
   creation instead of offering an unsavable draft.
6. **Unmarked notification fallback.** The existing executor preserved delivery
   after narrator errors, but the body did not distinguish generated versus
   deterministic text. New bodies carry explicit provenance prefixes without a
   schema change; the narrator itself now returns a memoized null on failure.
   Existing stored notifications are not relabeled or rewritten.

No deterministic algorithm, simulation approval rule, authentication/RBAC
matrix, tenant boundary, task mutation or database schema was redesigned.

## Validation evidence

Evidence directory: `/workspace/.onboarding/results/phase4-20261104/`.
All nine required commands completed with exit code zero on the final implementation.
Counts below are from the retained command logs; no skipped live check is called PASS.

| Command | Observed result |
|---|---|
| `npm run test:simulation:postgres` | PASS — 147 checks in fresh PostgreSQL, including 12 notification persistence/fallback checks. |
| `npm run test:core:postgres` | PASS — 70 checks in a separate fresh database. |
| `npm run test:domain` | PASS — 446 checks, including narrator failure memoization. |
| `npm run test:ai` | PASS — 368 mocked route assertions. |
| `npm run test:ai:client` | PASS — 44 client checks. |
| `npm run test:ui` | PASS — 68 UI checks. |
| `npm run typecheck` | PASS. |
| `npm run lint` | PASS. |
| `npm run build` | PASS — existing middleware convention warning remains. |
| Live Gemini, browser E2E, Vercel deployment smoke | NOT RUN. |

The adapter tests exercise the actual Google SDK against intercepted fetches:
400, 401, 403 and 429 each make exactly one transport request, with no real key,
network connection or provider quota. Injected-client tests cover timeout,
network interruption, server errors, constructor failures, missing credentials,
valid output, incomplete completion markers and empty completed streams.
Route tests inject failures and invalid responses to verify sanitized errors,
read-only fallback preview, signed proposal continuity and no second AI request
on a failed interpretation. The PostgreSQL notification cases use the actual scheduled executor, independent
reads of persisted alerts and an injected SDK client: failed narration keeps
delivery successful, source labels persist, and repeated rules/runs do not repeat
provider requests or notifications. UI tests render unavailable notices and exercise
forecast missing-key, failure, empty, completed and interrupted-stream states.
These are mocked or local integration results, never live-provider evidence.

Both database suites used the new container `projectos-phase4-pg-20261104`,
`postgres:16-alpine`, published only at `127.0.0.1:55434`. Database identities
were checked before applying the existing migrations:

- `projectos_phase3_disposable_phase4_20261104` for simulation regression.
- `projectos_phase2_disposable_phase4_20261104` for core regression.

The prefixes are required by the existing harness safety checks; they do not
mean the old Phase 2/3 databases were reused. No review, Neon, shared, Vercel or
production database was used. No schema migration was added or modified. The disposable container was removed
after validation; evidence logs remain outside Git.

## Reproduction commands

From a new isolated worktree with `npm ci`, create a new disposable PostgreSQL
container. Choose unused names/port if the example resources already exist;
never replace an existing database. These loopback-only example databases hold
fictional test fixtures and use local trust authentication, not deployment secrets.

```bash
docker run -d --name projectos-phase4-pg-recheck \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  -e POSTGRES_DB=projectos_phase3_disposable_phase4_recheck \
  -p 127.0.0.1:55434:5432 postgres:16-alpine
docker exec projectos-phase4-pg-recheck pg_isready -U postgres
docker exec projectos-phase4-pg-recheck createdb -U postgres projectos_phase2_disposable_phase4_recheck
docker port projectos-phase4-pg-recheck
docker exec projectos-phase4-pg-recheck psql -h 127.0.0.1 -U postgres \
  -d projectos_phase3_disposable_phase4_recheck -Atc 'SELECT current_database(),inet_server_addr();'
docker exec projectos-phase4-pg-recheck psql -h 127.0.0.1 -U postgres \
  -d projectos_phase2_disposable_phase4_recheck -Atc 'SELECT current_database(),inet_server_addr();'
```

Proceed only after confirming the new container is healthy and both identities
and the loopback mapping match. In this managed environment select the local
Docker socket explicitly as described by the runtime skill.

```bash
# Use this only in the isolated test shell; no live provider calls are needed.
export GEMINI_API_KEY=
DATABASE_URL=postgresql://postgres@127.0.0.1:55434/projectos_phase3_disposable_phase4_recheck npm run db:deploy
DATABASE_URL=postgresql://postgres@127.0.0.1:55434/projectos_phase2_disposable_phase4_recheck npm run db:deploy
DATABASE_URL=postgresql://postgres@127.0.0.1:55434/projectos_phase3_disposable_phase4_recheck PHASE3_DISPOSABLE_DB=projectos_phase3_disposable_phase4_recheck npm run test:simulation:postgres
DATABASE_URL=postgresql://postgres@127.0.0.1:55434/projectos_phase2_disposable_phase4_recheck PHASE2_DISPOSABLE_DB=projectos_phase2_disposable_phase4_recheck npm run test:core:postgres
npm run test:domain
npm run test:ai
npm run test:ai:client
npm run test:ui
npm run typecheck
npm run lint
npm run build
# Remove only the disposable container created above, after collecting evidence.
docker rm -f -v projectos-phase4-pg-recheck
```

Do not run `test:ai:live`, development resets or review-data seeds for this phase.

## Remaining limitations

- No current real-provider, quota-recovery, hosted-streaming or deployment claim
  follows from these tests. Historical live evidence remains historical.
- Unconditional AI rule drafts are currently rejected because the established
  create schema requires a condition of at least four characters. This phase
  does not broaden that API or silently invent a condition to make a draft save.
- Cancellation signals and iterator cleanup do not prove the provider immediately
  stopped processing or billing; that behavior was not verified live.
- Completed prose can still contain a model error or unsupported assertion;
  there is no semantic fact verifier. Deterministic numbers and approved changes
  remain authoritative, and generated drafts require review.
- 408/selected 5xx requests retain bounded SDK retries; user-triggered refresh or
  retry is still possible. There is no global/distributed quota circuit breaker.
- Transport may already have sent a 200 before a mid-stream error. Consumers must
  finish reading the body successfully; status alone never proves completion.
- Existing unlabeled stored notifications are unchanged. New provenance text is
  presentation metadata in the body, not cryptographic proof of a live response.
- Browser E2E, high-load timeout behavior and live provider output were not tested.
  Phase 3 history-size/lock-contention limits and existing framework warnings
  remain outside this reliability patch.

## Files changed

- `docs/ARCHITECTURE.md`
- `docs/LIVE-AI-VERIFICATION.md`
- `docs/PHASE-4-IMPLEMENTATION-REPORT.md`
- `scripts/test-ai-client.ts`
- `scripts/test-ai-routes.ts`
- `scripts/test-notification-narrator.ts`
- `scripts/test-simulation-postgres.ts`
- `scripts/test-ui.ts`
- `src/app/api/v1/ai/parse-task/route.ts`
- `src/app/api/v1/automations/interpret/route.ts`
- `src/app/api/v1/intelligence/projects/[projectId]/forecast/route.ts`
- `src/app/api/v1/intelligence/projects/[projectId]/narrative/route.ts`
- `src/app/api/v1/intelligence/projects/[projectId]/simulate/route.ts`
- `src/app/api/v1/projects/[projectId]/milestones/[milestoneId]/retrospective/route.ts`
- `src/app/automations/page.tsx`
- `src/app/intelligence/[projectId]/page.tsx`
- `src/components/ai-unavailable-notice.tsx`
- `src/components/projects/retrospective-modal.tsx`
- `src/lib/ai/automation-policy.ts`
- `src/lib/ai/client.ts`
- `src/lib/ai/notification-narrator.ts`
- `src/lib/automation/executor.ts`
- `src/lib/ui/use-forecast-stream.ts`

No private credentials, review documents or evidence logs are included.
