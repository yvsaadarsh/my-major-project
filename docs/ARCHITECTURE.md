# Architecture

How Project OS is structured and how a request flows through it.

## Principles

- **Modular monolith.** One Next.js app, clear internal boundaries. No premature
  microservices, queues, or event buses.
- **Thin edges, rich core.** Route handlers and React components stay thin;
  business logic lives in `src/lib` (domain + infrastructure).
- **Tenant isolation is structural**, not just procedural — enforced by the
  database schema as well as by runtime guards.
- **Deterministic core, AI at the edge.** The domain layer is pure and
  AI-free; the Stage 2 AI layer (`src/lib/ai/**`) sits above it and narrates its
  output. Model calls are server-side only — see `AGENTS.md`.

## Layers

```
┌───────────────────────────────────────────────────────────────┐
│ Presentation   src/app/**/page.tsx, src/components/**          │
│   React 19 (App Router). Renders data, hides unpermitted UI.   │
├───────────────────────────────────────────────────────────────┤
│ Application    src/app/api/v1/**/route.ts                      │
│   Parse + validate (Zod) → authorize (withTenantGuard) →       │
│   delegate to domain/infra → shape response (json/ApiError).   │
├───────────────────────────────────────────────────────────────┤
│ AI (Stage 2)   src/lib/ai/**                                   │
│   Server-only Google Gemini SDK wrapper + system prompts. Leaf     │
│   module: no Prisma, no React, no tenant logic. Reads domain   │
│   output; the domain never reads it.                           │
├───────────────────────────────────────────────────────────────┤
│ Domain         src/lib/domain/**                               │
│   Pure, deterministic functions: project health, workload,     │
│   milestone completion, dependency impact, search ranking.     │
├───────────────────────────────────────────────────────────────┤
│ Infrastructure src/lib/{auth,api,tenant,db,rbac,validators}    │
│   Sessions, password hashing, tenant context, query helpers,   │
│   permission matrix, HTTP envelope, Prisma client.             │
├───────────────────────────────────────────────────────────────┤
│ Persistence    Prisma 7 + PostgreSQL (prisma/schema.prisma)    │
└───────────────────────────────────────────────────────────────┘
```

## Request lifecycle (mutating API call)

```
Client
  → POST /api/v1/projects/:id/tasks
    → withTenantGuard(Permission.TasksCreate, handler)
        → requireTenantContext(permission)
            → cookies() → verifySessionToken()      (who are you?)
            → load user + active membership          (which tenant?)
            → assertPermission(role, permission)     (may you?)
        → handler(request, tenant, ctx)
            → parseJson(request, taskCreateSchema)   (is the body valid?)
            → requireProjectForTenant(tenantId, id)  (tenant-scoped fetch)
            → prisma.task.create({ ... organizationId })
            → json(created, 201)
  ← 201 { ... }   (or ApiError → safe JSON via handleApiError)
```

Every org-owned read/write is scoped by `organizationId` that originates from the
server-derived tenant context — never from the request body or query string.

## Key modules

| Module | Responsibility |
| --- | --- |
| `src/lib/auth/session.ts` | Sign/verify session JWTs, cookie options |
| `src/lib/auth/context.ts` | `requireAuthenticatedUser`, `requireTenantContext` |
| `src/lib/auth/password.ts` | bcrypt hash/verify |
| `src/lib/rbac.ts` | Permission enum, role→permission matrix, assertions |
| `src/lib/api/http.ts` | `json`, `empty`, `parseJson`, `ApiError`, `handleApiError` |
| `src/lib/api/tenant-guard.ts` | `withTenantGuard` handler wrapper |
| `src/lib/tenant/queries.ts` | Tenant-scoped fetch/guards (project, task, member) |
| `src/lib/domain/work-intelligence.ts` | Deterministic health/workload/ranking |
| `src/lib/domain/view-engine.ts` | Pure filter → sort → group pipeline + timeline layout |
| `src/lib/domain/analytics.ts` | Pure analytics: throughput, cycle time, workload, aging, milestone performance (injectable `now`) |
| `src/lib/domain/search.ts` | Pure query parsing, weighted scoring, snippets/highlight ranges, total-order ranking + grouping |
| `src/lib/domain/auth-policy.ts` | Pure password assessment (score + reasons), exponential lockout backoff with a rolling window, session-epoch comparison |
| `src/lib/domain/project-intelligence.ts` | Pure health scoring: six size-normalized signals weighted to 100, ranked explainable factors, velocity trend, schedule slippage, data-sufficiency confidence. Supersedes `calculateProjectHealth` |
| `src/lib/domain/dependency-risk.ts` | Pure blocking-graph analysis: normalized edges, iterative cycle detection with paths, critical chain, ranked bottlenecks, plus tenant-wide portfolio analysis with per-project attribution and cross-project detection |
| `src/lib/dependencies/scope.ts` | The two-sided project-relevance rule for tenant-scoped edges. Single source for the `OR` on both endpoints — filtering one side silently hides inbound cross-project constraints |
| `src/lib/auth/login-guard.ts` | Impure adapter: loads/persists lockout state, appends the sign-in attempt log, salted IP hashing, decoy hash for constant-cost sign-in |
| `src/lib/security/headers.ts` | Pure security header policy (CSP, HSTS, Permissions-Policy, CORP/COOP) |
| `src/middleware.ts` | Applies security headers to every response. Deliberately no auth — Edge runtime has no Prisma |
| `src/lib/ui/commands.ts` | Typed, permission-filtered ⌘K command registry + `g`-prefix navigation map |
| `src/lib/ui/use-goto-shortcuts.ts` | `g` + key navigation hook (ignores fields, expiring prefix) |
| `src/lib/domain/automation-engine.ts` | Pure trigger→condition→action planning + deterministic dedupe keys |
| `src/lib/automation/executor.ts` | Idempotent persistence of automation plans (AutomationRun ledger); inline + scheduled dispatch |
| `src/lib/notifications/service.ts` | Notification creation with preference filtering + unread dedupe |
| `src/lib/ai/client.ts` | Server-only Gemini wrapper: `streamQuality` (gemini-3.8-flash, streamed) and `callFast` (gemini-3.8-flash, buffered). Bounded timeout, transient-only retries, redacted errors and injected-client test seam |
| `src/lib/ai/prompts.ts` | Named system-prompt constants. One place to review and diff prompt wording |
| `src/lib/validators.ts` | Zod request schemas |
| `src/lib/db.ts` | Prisma client (pg driver adapter, hot-reload safe) |
| `src/components/app-shell.tsx` | Authenticated layout shell |
| `src/components/command-center.tsx` | ⌘K command surface |
| `src/components/views/**` | Board / List / Table / Timeline views + shared toolbar |

## API surface (v1)

Auth: `auth/register`, `auth/login`, `auth/logout`, `auth/me`.
Org: `organizations`, `organizations/current`.
Members: `members`, `members/roster`, `members/invite`, `members/:id`,
`members/:id/role`.
Projects: `projects`, `projects/:id`, `projects/:id/tasks`,
`projects/:id/milestones`, `projects/:id/dependencies`.
Tasks: `tasks/:id`, `tasks/:id/comments`, `tasks/:id/activity`.
Views: `views`, `views/:id`.
Dashboard: `dashboard/summary`, `dashboard/my-tasks`, `dashboard/project-progress`.
Analytics: `analytics/overview`, `analytics/projects/:id`.
Intelligence: `intelligence/overview`, `intelligence/projects/:id` — read-only
health scoring and dependency risk. Both declare `readOnly: true`.
Work OS: `work-os/overview`.
Search: `command/search` (`?q=`, `?types=`, `?projectId=`) — tenant-scoped, and
each entity type gated on its own permission rather than one blanket flag.
Automations: `automations`, `automations/:id`, `automations/run`.
Notifications: `notifications`, `notifications/:id`, `notifications/read-all`,
`notifications/preferences`.

## Conventions

- **Versioning.** All endpoints live under `/api/v1`. Breaking changes go to a new
  version namespace; do not silently change `v1` contracts.
- **Validation.** No handler trusts a raw body — always `parseJson(req, schema)`.
- **Errors.** Throw `ApiError`; let `handleApiError` translate. Distinguish
  validation (422), auth (401), forbidden (403), not-found (404), conflict (409),
  DB-unavailable (503), internal (500).
- **Caching.** API responses are `no-store` by default.
- **Naming.** DB columns are snake_case via Prisma `@map`; TS is camelCase.

## AI layer (Stage 2)

`src/lib/ai/**` is a leaf module wrapping the Google Gemini SDK. Two entry points:
`streamQuality` (gemini-3.8-flash, streamed, for prose a user watches appear)
and `callFast` (gemini-3.8-flash, buffered, for short or structured output).

Non-negotiables:

- **Server-side only.** `GEMINI_API_KEY` is a server env var with no `NEXT_PUBLIC_`
  prefix, so it cannot reach a client bundle. Importing this module into a Client
  Component is a bug.
- **CSP unchanged.** `connect-src 'self'` still holds: the browser talks to our API,
  our server talks to Gemini. Needing to widen `connect-src` would mean a model
  call escaped to the client.
- **The domain layer never imports it.** Numbers stay deterministic; AI describes them.
- **Output is untrusted.** Anything JSON-shaped gets parsed and Zod-validated before
  it goes near Prisma.

### Implemented AI workflows

- **Policy Studio:** interprets text into a validated rule draft; saving and
  activation are separate, authorized actions. AI-created rules start disabled.
- **What-If Simulation:** computes deterministic diffs without mutating the
  project; a separately authorized apply operation verifies a signed proposal,
  its state fingerprint, transaction conflicts and one-time consumption. AI interpretation/narration can fall back;
  a successful simulation is not proof of a live model response.
- **Task composition:** validates parsed task suggestions before the user saves.
- **Retrospectives, health narratives and forecasts:** narrate already-scoped
  project data. Retrospectives require closed milestones; forecasts require
  sufficient history. Missing keys or provider failures are not successful prose.
- **Notifications:** optional Gemini narration; deterministic fallback on failure.

`GEMINI_QUALITY_MODEL` and `GEMINI_FAST_MODEL` override model selection.
`GEMINI_TIMEOUT_MS` defaults to 30000; `GEMINI_RETRY_ATTEMPTS` defaults to 3,
with a cap of 5; timeout is capped at 120000 ms. Only 408/500/502/503/504
are eligible for SDK retries: 429 quota, 400 malformed requests and 401/403
permission failures are not retried. Streaming always has one attempt and must
produce meaningful text plus a STOP completion marker. Empty and interrupted
output is unavailable, never successful prose. Simulation skips its narration
call when its interpretation request fails, while retaining the deterministic
diff and Phase 3 approval contract.

Provider errors use fixed categories without raw upstream response/configuration
text. Policy and task-drafting failures produce clear unavailable states with
manual alternatives. Policy drafts must also satisfy the ordinary create
schema and supported condition grammar; unsavable drafts are unavailable rather
than presented for activation. Brief/forecast sections show missing-key and incomplete-
output notices rather than silently disappearing; failed partial prose is
cleared. New health-notification bodies explicitly distinguish AI-generated
summaries from computed fallback summaries; existing rows are unchanged.

The live provider remains separately verifiable from injected-client,
intercepted-transport and route-double tests. Phase 4 makes no live-provider
claim; see `PHASE-4-IMPLEMENTATION-REPORT.md`.

Client data requests use `useApiQuery` on the main reporting/search surfaces:
request keys include tenant/project context, loading is derived on key changes,
and aborted or obsolete responses cannot replace the active result. Project
view preferences subscribe to browser storage through `useSyncExternalStore`.

## Extensibility hooks for later (built, not yet wired)

- `ActivityLog` and audit-style writes give the AI/analytics layer a clean
  event history to consume.
- The permission matrix is the single seam for evolving to custom roles and, later,
  plan entitlements — without touching call sites.
- Domain functions are pure and side-effect-free, so they are trivially testable
  and reusable by future services.

See `docs/SECURITY.md` and `docs/DATABASE.md` for deeper detail, and
`docs/SHORTCUTS.md` for the keyboard surface and search ranking rules.

### Simulation integrity (Phase 3)

Preview runs a PostgreSQL read-only Repeatable Read transaction. The structured
change is validated before optional narration; missing AI configuration still
returns a deterministic diff with explicit fallback provenance. No proposal row
is created during preview.

The response contains `snapshotToken` (a canonical SHA-256 content digest),
`proposalToken` (HMAC-SHA256 authenticated review) and `reviewedAt`. Apply requires
the same validated change and both tokens. The signature binds tenant, project,
reviewer, change, digest, effective review time, expiry and a random nonce.
Neither the digest nor a client-provided change is independent authorization.

The signed review time freezes clock-dependent analysis for a 15-minute approval
window. New task creation/completion timestamps and generated due-date-history
entries use that effective time; the consumption audit has its actual database
write time. Expired or no-op proposals must be simulated again. This defines
an as-reviewed comparison, not a promise that today's clock can never change a
health assessment later.

Apply runs at Serializable isolation. Its existing `ActivityLog` primary key,
set to the proposal nonce, is the one-time consumption record; audit insertion,
mutation, task history and deterministic task-status automation effects commit
or roll back together. No new schema is required. Retain consumption rows at
least until their token expires. Key rotation invalidates outstanding proposals.

Dependency writes share a tenant-level organization row-version lock. A harmless
`updated_at = updated_at` SQL UPDATE advances MVCC state without changing visible
metadata, so a Serializable waiter cannot silently use a snapshot predating an
ordinary dependency writer. Preview never obtains this write lock. Cycles use
the existing normalized tenant graph (`DEPENDS_ON` reverses direction;
`RELATED_TO` is non-ordering). Both endpoints must be tenant-owned and at least
one must participate in the selected project.

See [Phase 3 report](PHASE-3-IMPLEMENTATION-REPORT.md) for fingerprint fields,
side-effect policy, PostgreSQL evidence and remaining limitations.
