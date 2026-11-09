# ProjectOS — Deployment Runbook

A practical handover for an engineer deploying and operating ProjectOS without access to the original setup session. It records the **verified** Phase 5 configuration and gives **forward-looking** guidance for a future Production rollout. Each section marks which is which.

> **Secrets policy:** this document contains **no** secret values — only environment-variable *names* and their purposes. Never paste real connection strings, API keys, session secrets, passwords, tokens, or cookies into this file or any committed file.

---

## 1. Repository and verified release commit

- **Repository:** `yvsaadarsh/my-major-project`
- **Verified release branch:** `finalisation/phase-5-integrated-verification`
- **Verified release commit (pinned):** `c34094c976398f4c3a709b3e44556cd16c43bedd`
- **Phase ancestry:** Phase1 `f30b8ab` → Phase2 `090ea69` → Phase3 `a23955f` → Phase4 `d3f94e8` → Phase5 `c34094c`

Deploy a specific, reviewed commit. Do not deploy a moving branch tip to Production.

## 2. Vercel project and framework configuration *(verified)*

- **Vercel project:** `my-major-project` (`prj_OrZTNgMQlDZgtcMevlKZzDYIoX64`)
- **Framework:** Next.js (App Router), React 19, TypeScript
- **Functions region (verified Preview):** `iad1`
- **Install command:** `npm install`
- **Build command:** `npm run build` → `prisma generate && next build`
- **Important:** the build runs `prisma generate` and `next build` only. It **never opens a database connection**, so a sleeping or unreachable database cannot fail an unrelated build. Database migrations are a **separate release step** (see §7).
- Prisma client is generated to `src/generated/prisma` (git-ignored; regenerated on install via `postinstall`).

## 3. Preview deployment procedure

**Verified Preview (reference):**
- Deployment ID: `dpl_2dwyDRKFvtqakNTSvD8WdcMCr6j7`
- Preview URL: `https://my-major-project-rfxtousue-yvsaadarshs-projects.vercel.app`
- Target: **Preview** (not Production), commit `c34094c`, state READY.

**To produce a new Preview:**
1. Push the commit to a non-production branch (or open a PR). Vercel builds a Preview automatically, **or** trigger a Preview deployment for the chosen branch/commit from the Vercel dashboard or MCP/API.
2. Ensure **branch-scoped Preview** environment variables exist for that branch (see §5–§6), especially a `DATABASE_URL` pointing at a **dedicated, disposable** Preview database — never Production.
3. Apply migrations to that Preview database (see §7) **before** exercising the app.
4. Run the smoke-test checklist (§8).

Preview deployments are protected (SSO / deployment protection). For automated checks, use a short-lived access/share mechanism rather than disabling protection.

## 4. Neon Preview and Production database separation *(verified principle)*

- **Verified dedicated Preview database (name only):** Neon project `misty-sunset-99266630`, display name **"projectos-phase5-preview"** — a **separate Neon project** from Production and from any review/demo database.
- **Rule:** every non-Production target (Preview, review, demo, CI) uses its **own** database. A Preview deployment must never point at the Production database, a shared team database, or a private demo database.
- The schema enforces tenant isolation structurally (composite foreign keys `(id, organization_id)`); this does **not** substitute for physical database separation between environments.
- **Before any destructive or migration operation, confirm the target database identity** (which Neon project / branch the `DATABASE_URL` resolves to).

## 5. Required environment variables — NAMES and purposes

Set these per Vercel environment (Production / Preview / Development). **Names only below — never commit values.**

| Name | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | Yes | PostgreSQL connection string (Neon). Must point at the database that matches the deployment's environment. Single datasource — there is no separate direct/shadow URL. |
| `SESSION_SECRET` | Yes | Secret (≥ 32 characters) used to sign HS256 JWT session cookies (`pm_session`). Must be **distinct per environment**; rotating it invalidates existing sessions. |
| `NODE_ENV` | Yes (platform-set) | `production` on deployed environments. Drives the cookie `Secure` flag (secure cookies when `production`). Vercel sets this for deployments. |
| `GEMINI_API_KEY` | Optional | Google Gemini key enabling AI narration features. **If absent, the app runs in a fully functional AI-unavailable mode** (deterministic analysis + manual workflows; AI endpoints return a controlled 501). |

**Optional AI tuning overrides** (names only; defaults are safe — set only to override):
`GEMINI_QUALITY_MODEL`, `GEMINI_FAST_MODEL` (default model `gemini-3.8-flash`), `GEMINI_QUALITY_MAX_TOKENS`, `GEMINI_FAST_MAX_TOKENS`, `GEMINI_TIMEOUT_MS`, `GEMINI_RETRY_ATTEMPTS`.

`.env.example` in the repo lists the core names (`DATABASE_URL`, `SESSION_SECRET`, `NODE_ENV`, `GEMINI_API_KEY`). The real `.env` is git-ignored and must never be committed.

## 6. How to configure encrypted environment variables

- Set variables in **Vercel → Project → Settings → Environment Variables** (or via the Vercel API/MCP). Vercel stores them **encrypted**; values are write-mostly and should not be routinely decrypted or printed.
- Scope each variable to the correct **target**: Production, Preview, or Development. A Preview-only value can additionally be **branch-scoped** (target = Preview + a specific Git branch) — this is how the verified Phase 5 Preview isolates its `DATABASE_URL` and `SESSION_SECRET` to the `finalisation/phase-5-integrated-verification` branch.
- Keep `SESSION_SECRET` and `DATABASE_URL` different across Production and Preview. Never reuse a Production secret in a Preview.
- `GEMINI_API_KEY` is server-only (no `NEXT_PUBLIC_` prefix). The Content-Security-Policy is `connect-src 'self'`, so the browser never contacts the model provider — all AI calls are server-side.

## 7. Prisma migration deployment procedure

- **Migrations are a release step, not a build step.** Apply them deliberately **before** promoting the release that depends on them.
- **Command:** `npm run db:deploy` → `prisma migrate deploy` (applies all pending migrations in `prisma/migrations`). It is forward-only and idempotent for already-applied migrations.
- **Do not** use `prisma db push` or `prisma migrate reset` against a shared, Preview-shared, or Production database. Never edit an already-applied migration; add a new one instead (`npm run db:migrate` in development).
- Migrations must be **backward-compatible** with the currently running code (old and new code overlap during a rollout): add a column before code reads it; drop one only after the last release referencing it is gone.
- **Verified state:** at `c34094c` there are **9** migrations. On the Preview database they are all applied and finished, with `_prisma_migrations.checksum` matching the SHA-256 of each committed `migration.sql`, none rolled back, none unfinished.

**Verifying migration integrity (read-only):** compare the nine `prisma/migrations/*/migration.sql` SHA-256 hashes against the `_prisma_migrations` ledger (`checksum`, `finished_at`, `rolled_back_at`). Where the environment can reach the database, `prisma migrate status` should report "up to date."

## 8. Preview smoke-test checklist

Run against the Preview URL with **synthetic** test accounts (never real, review, or demo credentials):

- [ ] App serves (HTTP 200); security headers present (CSP `connect-src 'self'`, HSTS, `X-Frame-Options: DENY`).
- [ ] Unauthenticated protected API → 401; invalid password → 401; valid login → 200.
- [ ] Session cookie `pm_session` is `HttpOnly`, `SameSite=Lax`, `Secure` (production runtime).
- [ ] RBAC: member cannot create projects/rules (403); manager cannot do admin-only ops (403); admin can.
- [ ] Tenant isolation: cross-tenant resource → 404; client-supplied `organizationId` is ignored.
- [ ] Core workflows: project/task CRUD, task status, milestones (progress computed from task completion), dependency create, **dependency cycle rejected**, notifications read-state.
- [ ] What-If: simulate is **read-only** (no mutation); apply persists; replay → 409; stale proposal → 409; unauthorized apply → 403.
- [ ] AI-unavailable (no `GEMINI_API_KEY`): narrative/forecast/parse-task → 501 with manual fallback; deterministic analytics/intelligence → 200; Policy Studio manual rule creation works.
- [ ] Mobile (375 px): no horizontal overflow; nav usable on key pages.

## 9. Production deployment checklist

1. Choose a specific reviewed commit (do not deploy a branch tip blindly).
2. Confirm **Production** env vars are set and scoped to Production: `DATABASE_URL` → the Production Neon database (never a Preview/demo DB), a Production-only `SESSION_SECRET`, and `GEMINI_API_KEY` only if AI is intended.
3. **Apply migrations to the Production database first** with `npm run db:deploy`, confirming the target is Production and that migrations are backward-compatible with the currently deployed code.
4. Deploy/promote the release to Production.
5. Run a Production smoke test (subset of §8) with synthetic accounts.
6. Confirm no Preview-only variable or database leaked into Production scope.

## 10. Backup and rollback precautions

- **Before migrating Production:** take a Neon backup/branch (point-in-time) of the Production database so you can restore if a migration misbehaves.
- **Database rollback:** prefer forward-fixing migrations. Only restore from a Neon branch/backup if a migration caused data loss or corruption; coordinate with a maintenance window because a restore is destructive to data written after the snapshot.
- **Deployment rollback:** Vercel keeps prior deployments — roll back by promoting the previous known-good deployment. Ensure the schema is still compatible with the code you roll back to (another reason migrations must be backward-compatible).
- Never roll back by editing applied migrations or by resetting the Production database.

## 11. Gemini API configuration and verification

- **Enable AI:** set `GEMINI_API_KEY` (server-side, no `NEXT_PUBLIC_` prefix) in the target environment. Optionally override model/token/timeout/retry via the `GEMINI_*` names in §5. Default model: `gemini-3.8-flash`.
- **Verify enabled:** AI endpoints (`/api/v1/intelligence/projects/[id]/narrative`, `/forecast`, `/api/v1/ai/parse-task`, milestone `/retrospective`) return model-backed output; What-If narration shows real AI provenance (not `fallback`).
- **Verify graceful absence:** with the key **unset**, those endpoints return **501** ("AI not configured" / manual fallback), the UI shows "AI is not enabled for this environment," deterministic health/analytics still work, and Policy Studio shows "AI policy interpretation is not configured… Use the manual form below." The app must remain fully usable without AI.
- **Do not** widen CSP `connect-src` to reach the model provider — AI calls are server-side only; a client-side model call is a defect to fix, not a CSP change.
- Keep the key out of the client bundle and out of version control; configure it only as an encrypted Vercel env var.

## 12. Common deployment errors and troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| Runtime error: relation/column does not exist | Migrations not applied to the target DB | Run `npm run db:deploy` against the correct database; verify with the migration ledger |
| App builds but 500s on data routes | `DATABASE_URL` missing/wrong for that environment | Check the env var is set and scoped to the right target; confirm it points at the intended Neon project |
| All sessions invalid after deploy | `SESSION_SECRET` changed or differs between instances | Use one stable `SESSION_SECRET` per environment; rotating it logs everyone out |
| Login works locally but not on deploy | Cookie `Secure` requires HTTPS/`NODE_ENV=production` | Ensure the deployment runs with `NODE_ENV=production` and is served over HTTPS |
| AI endpoints return 501 | `GEMINI_API_KEY` not set | Expected if AI is intentionally disabled; set the key to enable |
| `pg` warning: SSL modes treated as `verify-full` | `pg` forward-compat advisory (non-blocking) | Optional: set `sslmode=verify-full` explicitly on the connection string |
| Preview console: `vercel.live/feedback.js` blocked by CSP | App CSP correctly blocks the Vercel preview-toolbar script | Expected; Preview-only, not a defect |
| Migration fails midway | Non-idempotent change or drift | Do not edit applied migrations; investigate drift, add a corrective forward migration, restore from backup if data was affected |

---

### Verified vs. future

- **Verified (Phase 5, 2026-11-08/09):** repository/commit (§1), Vercel build config (§2), the reference Preview deployment and its isolated Neon Preview database (§3–§4), the environment-variable *names* and AI-absent behaviour (§5, §11), and the 9-migration integrity state (§7). See `PHASE-5-PREVIEW-VERIFICATION-REPORT.md` and `PHASE-5-FINAL-ACCEPTANCE-AUDIT.md`.
- **Future / forward-looking:** the Production deployment, backup/rollback, and Production env configuration steps (§9–§10 and the Production portions of §5–§7, §11) describe the intended Production process and have **not** been executed as part of Phase 5 verification.
