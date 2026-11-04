# Live Gemini Verification — Handoff Procedure

Latest dashboard and live workflow evidence: [project review](PROJECT-REVIEW-VALIDATION.md).

Earlier investigation: [2026-10-27 results](LIVE-AI-RESULTS-2026-10-27.md).
Completion metadata and explicit simulation provenance now gate live success.
The latest blocker is the provider daily free-tier request quota.

Run this from an **authorized environment with outbound access to
`generativelanguage.googleapis.com`** (your own machine or a deployment). The
Anthropic→Gemini swap, client hardening, and all seven AI features are already
verified for *safety and regression* in CI-style checks; the **only** thing that
cannot be verified without that egress is a **real model response**. This
procedure gets that evidence with the smallest, reproducible set of steps.

> Historical scope note: the original development sandbox could not reach Google's endpoint
> (DNS `ENOTFOUND` / proxy `403`), so live AI there is `BLOCKED`, never `PASS`.
> Nothing below changes application code — it only exercises the real client.

---

## Current evidence boundary (Phase 4, 2026-11-04)

Phase 4 used mocked provider failures, the real SDK with intercepted transport,
and fresh local PostgreSQL regression tests. **No live Gemini calls were made.**
Earlier model/rehearsal results below remain historical evidence for the commits
and configuration they exercised; they do not establish live success on Phase 4.
The procedure below is for a separately authorized future live run, not a task
performed during this phase. See `PHASE-4-IMPLEMENTATION-REPORT.md` for current
reliability tests and limitations.

## Cloud execution

The Codex cloud environment can run the same TypeScript live suite directly;
Windows and the PowerShell helper are **not required**. Use a dedicated disposable
database and run `npm run db:deploy`, `npm run db:seed`, `npm run build`, then
start the server with that database. Run `npm run test:ai:live` with the same
secure `GEMINI_API_KEY` binding and `LIVE_BASE` pointing to the test server.
Never infer PASS from exit code alone: the suite exits zero when its preflight
reports **NOT RUN**. The current cloud results are in `CLOUD-VALIDATION.md`.

Set the key through secure environment settings and allow outbound HTTPS to
`generativelanguage.googleapis.com`. Do not paste credentials into chat.

## 0. Prerequisites

| Requirement | Detail |
| --- | --- |
| Repo + deps | This repository at the branch you are verifying; `npm ci` once. |
| Node.js | The version the repo targets (Node 20+). |
| Database | A **disposable** PostgreSQL (local or a throwaway Neon branch). **Never** production/shared — the live suite writes rows. |
| Network | Outbound HTTPS to `generativelanguage.googleapis.com` must be allowed. |
| Key | A Google AI Studio `GEMINI_API_KEY` (the `AQ.` prefix is valid). Its project must have access to the models in use. |

The live-test harness (`scripts/test-ai-live.ts`) enforces its own prerequisites
and **self-skips to BLOCKED** (never a false pass) if any are missing:
`GEMINI_API_KEY` set, `DATABASE_URL` set, server reachable at `LIVE_BASE`, seed
accounts present, and an `interpret` probe returning `200`.

---

## 1. Configure secrets securely (never printed, never committed)

`.env` is gitignored — put secrets there, not in code or shell history.

```bash
cp .env.example .env         # then edit .env:
#   DATABASE_URL=...         # your DISPOSABLE database
#   SESSION_SECRET=...       # >= 32 chars
#   GEMINI_API_KEY=...       # paste without echoing (see below)
```

To add the key without echoing it to the terminal or history:

```bash
# bash/zsh
read -rs GEMINI_API_KEY && printf 'GEMINI_API_KEY="%s"\n' "$GEMINI_API_KEY" >> .env && unset GEMINI_API_KEY
```
```powershell
# PowerShell
$k=Read-Host -AsSecureString "GEMINI_API_KEY"; $p=[System.Net.NetworkCredential]::new('',$k).Password
Add-Content .env "GEMINI_API_KEY=`"$p`""; Remove-Variable p,k
```

The key is server-side only (no `NEXT_PUBLIC_` prefix; CSP `connect-src 'self'`),
so it never reaches browser code.

---

## 2. Confirm the database is disposable — REQUIRED before any write

Several steps below **write** to the database (migrate, seed, the live apply
flow, the feature‑7 rule). Do them only against a database you created to throw
away. Do **not** rely on eyeballing `DATABASE_URL`. Run this gate — it prints
**only** the database name and host (never the user or password) and refuses
obvious production markers:

```bash
node -e 'const u=require("url");require("fs").readFileSync(".env","utf8").split("\n").forEach(l=>{if(l.startsWith("DATABASE_URL=")){const v=l.slice(13).trim().replace(/^"|"$/g,"");const p=new u.URL(v);const db=p.pathname.replace(/^\//,"").split("?")[0];const host=p.hostname;const bad=/(prod|production|live|main)/i.test(db+host);console.log("db =",db,"| host =",host);if(bad){console.error("ABORT: name/host looks production-like — do not write here.");process.exit(1);}console.log(host==="localhost"||host==="127.0.0.1"?"local disposable OK":"NON-LOCAL host — proceed ONLY if this is a throwaway branch you created.");}})'
```

Proceed only if the printed name/host is a throwaway you own (a local DB or a
disposable Neon **branch**, never the pooled production database from
`docs/DEPLOYMENT.md`). If anything is uncertain, stop — do not write.

> **`npm run db:seed` WIPES the target database** (it deletes the demo org and
> reseeds). The name/host gate above is a safety *signal*, not proof — it would
> happily pass your normal dev database (`projectos_e` on localhost). Point
> `DATABASE_URL` at a database **created solely for this run**, not your working
> dev DB. The automated script `scripts/live-verify.ps1` does this for you: it
> **creates a dedicated `projectos_liveverify_<ts>` database, uses it
> exclusively, and drops it at the end**, never touching your configured DB — so
> prefer the script unless you have deliberately provisioned a throwaway DB for
> these manual steps.

Then prepare the schema and build:

```bash
npm ci
npm run db:deploy      # prisma migrate deploy  (applies the 9 migrations)
npm run db:seed        # WRITES: wipes + seeds org "northwind-labs" + ada/grace/linus@northwind.test
npm run build          # prisma generate && next build  (needs normal network)
```

---

## 3. Start the server the live suite expects

```bash
npx next start --port 3123     # leave running in terminal A
```

`LIVE_BASE` defaults to `http://127.0.0.1:3123`. To use `next dev` on 3000
instead, set `export LIVE_BASE=http://127.0.0.1:3000` before step 4/5.

The server loads `.env`, so it uses the **real** Gemini client — the test double
(`scripts/doubles/ai-client.ts`) is wired **only** into `npm run test:ai` via
`tsconfig.test.json`, never into `next start`/`next dev`.

---

## 4. Live smoke + the live suite (Policy Studio + Simulation)

In terminal B:

```bash
npm run test:ai:live
```

This performs a real `interpret` smoke in preflight, then exercises **Policy
Studio** (structured draft from free text, unsupported→422, conflict detection)
and **What-If Simulation** (interpretation, narration ≥40 chars, deterministic
diff, snapshot token, no-mutation, apply, **stale→409**, **replay→409**) — all
against the disposable DB, capped at **12 model calls**.

**Write effects (why the DB must be disposable):** interpret and simulate write
**nothing** (asserted). The apply flow **persists**: it sets one real task to
`DONE` and inserts one `project.simulation_applied` audit row; it also toggles a
bystander task's status and restores it. Net lasting change: **one task → DONE +
one audit row.** Re-seed afterwards (see Cleanup) if you want a pristine state.

**What proves a real response — objective, not log-based (all must hold):**
- The run is **not** `LIVE AI SUITE — NOT RUN`, i.e. the preflight `interpret`
  probe returned **HTTP 200**. This is the anchor evidence: `interpret` (and
  simulate's first call, and `parse-task`) have **no deterministic fallback** —
  when the model is unreachable they return **502**, never 200. A 200 with a
  model‑chosen `draft.trigger`/`draft.action` therefore cannot be produced by a
  fallback and is positive proof a real Gemini response was received and parsed.
- Final line `model calls used: N of 12` with **N ≥ 1**.
- `PASS draft.trigger is one of the supported triggers` and
  `PASS [D-3] interpreted intent references the actual target` (model output
  consumed by the app).
- *Secondary cross-check only:* terminal A shows no
  `could not reach Gemini. Check network egress.` line. Use this to corroborate,
  not as primary evidence.

---

## 5. Targeted checks for the other five features

Authenticate once. **Important:** under `next start` (`NODE_ENV=production`) the
`pm_session` cookie is `Secure`, so a curl **cookie jar** (`-c/-b`) will refuse
to resend it over plain `http://` and every call will 401. Instead capture the
cookie from the login response headers and send it as an explicit `Cookie:`
header (this is what `scripts/test-ai-live.ts` does, and why it works over http):

```bash
BASE=http://127.0.0.1:3123
COOKIE=$(curl -s -D - -o /dev/null -X POST "$BASE/api/v1/auth/login" \
  -H 'content-type: application/json' \
  -d '{"email":"ada@northwind.test","password":"Password123!"}' \
  | tr -d '\r' | sed -n 's/^set-cookie: \(pm_session=[^;]*\).*/\1/p')
test -n "$COOKIE" || { echo "login failed — seed the DB"; exit 1; }

# Grab a project id (and a milestone id for the retrospective):
PID=$(curl -s -H "Cookie: $COOKIE" "$BASE/api/v1/projects" | python3 -c 'import sys,json;print(json.load(sys.stdin)["projects"][0]["id"])')
MID=$(curl -s -H "Cookie: $COOKIE" "$BASE/api/v1/projects/$PID/milestones" | python3 -c 'import sys,json;print(json.load(sys.stdin)["milestones"][0]["id"])')
```

In every per-feature `curl` below, replace `-b cj.txt` with `-H "Cookie: $COOKIE"`.

**3. AI task parsing / compose** — `POST /api/v1/ai/parse-task`
```bash
curl -s -b cj.txt -X POST "$BASE/api/v1/ai/parse-task" \
  -H 'content-type: application/json' \
  -d "{\"text\":\"draft the launch checklist, high priority, due next Friday\",\"projectId\":\"$PID\"}"
# PASS: HTTP 200 with a structured task (title/priority/dueDate) parsed from the sentence.
```

**4. Milestone retrospective** — `GET …/retrospective` (streamed prose)
> **Precondition (verified):** the route only runs for a **closed** milestone
> (`status` ∈ `DONE`|`MISSED`). The seed creates only `AT_RISK`/`ON_TRACK`
> milestones and there is **no milestone-update API**, so a seeded milestone
> returns `400 milestone_not_closed`. To exercise it, close one on the
> **disposable** DB first (reverted by the final re-seed):
> ```bash
> PG=$(grep '^DATABASE_URL=' .env | cut -d= -f2- | tr -d '"' | sed 's/?schema=public//')
> psql "$PG" -c "UPDATE milestones SET status='MISSED' WHERE id='$MID';"
> ```
```bash
curl -s -H "Cookie: $COOKIE" "$BASE/api/v1/projects/$PID/milestones/$MID/retrospective"
# PASS: a non-empty streamed narrative. (501 = no key; 400 = milestone not closed; empty = AI unreachable.)
```

**5. Project health narrative** — `GET …/narrative` (streamed prose)
```bash
curl -s -b cj.txt "$BASE/api/v1/intelligence/projects/$PID/narrative"
# PASS: streamed narrative text referencing the project's real metrics.
```

**6. Forecast** — `GET …/forecast` (streamed prose)
```bash
curl -s -b cj.txt "$BASE/api/v1/intelligence/projects/$PID/forecast"
# PASS: streamed forecast text. ({"insufficient":true,...} = not enough history, not a failure.)
```

**7. Smart notification narration** — requires a precondition the seed does NOT
provide. Verified against the code: the narrator (`healthChangeNarrator`) only
runs inside `runScheduledAutomations` when **an enabled `PROJECT_HEALTH_CHANGED`
rule exists** and a project's computed health differs from its previously recorded
health band. An initial observation establishes a baseline without notifying. The seed creates only enabled `TASK_OVERDUE` / `TASK_STATUS_CHANGED`
rules. **The previous natural-language condition example was not executable**:
conditions must use the engine DSL, and health transitions have no task-field
condition context. The ordinary create API currently requires a nonempty
condition, so it cannot create the unconditional health rule this test needs.
Record this setup path as **BLOCKED** rather than using an invalid condition.

Phase 4 verifies this executor path locally by directly creating an explicitly
isolated test fixture with an empty condition and forcing a recorded band
transition; its SDK client is fake, so that is **not live verification**. A future
live run needs a separately reviewed disposable fixture/precondition. Do not
create it in a review or production database or bypass normal user approval.

- **PASS (real AI):** a newly created health-change notification associated with
  this run and prefixed `AI-generated summary:`. Corroborate with evidence of a
  successful real provider completion for that transition. Fluent prose or an
  unrelated successful interpretation request alone does not establish provenance.
- **Fallback (NOT real AI):** when the narrator can't reach the model it resolves
  to `null` and the **deterministic** body is used, prefixed `Computed summary (AI unavailable):`.
  Do not record this as real-AI.
- **WRITE EFFECTS:** a future isolated fixture/run may insert rules, notifications
  and audit rows. Remove only its disposable resources after collecting evidence.

**Streamed features (4–6) — objective evidence:** `narrative`, `forecast` and
`retrospective` stream model prose. When Gemini is unreachable the route emits
**no completed prose** (501, 502 or a rejected stream body). A live PASS
requires substantive text **and successful completion of the entire body**.
Partial text followed by failure is not a completed response. There is no prose
fallback; the UI shows an unavailable notice while computed project data remains
available. Absence of a log error is not evidence of success.

---

## 6. Expected outcome classification

**Provenance comes from each route's contract, NOT from a missing log line.**
Only two route shapes can *prove* a real model response:

| Route shape | Features | Proof of real AI |
| --- | --- | --- |
| **No fallback** (returns `502` when the model is unreachable) | Policy Studio `interpret`, task `parse-task` | **`200` with the required fields** (`draft.trigger`+`draft.action` from the supported enums / a non-empty `title`) — a fallback cannot produce it → **PASS (real)** |
| **502-not-prose on failure** | `narrative`, `forecast`, `retrospective` | **`200` with substantive prose and a successfully completed body** — initial failures yield 502; mid-stream failure rejects the body → **PASS (real)** |
| **Explicit provenance with deterministic fallback** | What-If Simulation | Require both `aiProvenance.interpretation` and `aiProvenance.narration` to be `gemini`. The simulation diff is a separate deterministic check. Any `fallback` value fails live provenance. |
| **Explicitly marked fallback for new notifications** | Smart notification body | `200` alone is UNVERIFIED. Require a new `AI-generated summary:` body belonging to the tested transition and corroborating real-provider evidence. Old unmarked rows cannot prove provenance. |

Current adapter diagnostics are fixed categories and deliberately omit raw provider
responses. They are operator clues, not proof of the underlying network cause:

| Diagnostic category | Meaning and next check |
| --- | --- |
| `Could not reach the AI provider` | Network failure; inspect platform egress/DNS evidence before classifying BLOCKED. |
| `Provider rejected the API key or permission` | Authentication/authorization failure; verify the secure binding and provider access without printing credentials. |
| `Provider rejected the request` | Non-retryable provider rejection, including bad request or unavailable model. Inspect safe provider-side metadata; the browser receives no raw response. |
| `Provider rate limited the request (429). No quota retry performed.` | Quota/rate failure; stop calls and wait for recovery rather than repeatedly testing. |
| `AI request timed out or was cancelled` | Deadline/cancellation; distinguish explicit cancellation from latency. |
| `Provider service error; retryable after recovery` | Provider 5xx; bounded SDK retry may have been attempted for non-streaming calls. |

Historical logs may contain older diagnostic wording. Do not alter model defaults
or treat a network error as proof that a key/model is invalid.

Models: `gemini-3.8-flash` (default for both quality/streamed and fast/structured),
overridable via `GEMINI_QUALITY_MODEL`/`GEMINI_FAST_MODEL`. Total output budgets
(including thinking) can be set with `GEMINI_FAST_MAX_TOKENS` and
`GEMINI_QUALITY_MAX_TOKENS` (capped at 8192; defaults 512/1024). The latest
3.6 test used 4096 for each. Non-STOP or missing completion markers fail; a
mid-stream failure aborts the response body instead of cleanly closing it.
For simulation, require `aiProvenance.interpretation` and
`aiProvenance.narration` both equal `gemini`; fallbacks are never live PASS.
Reliability:
`GEMINI_TIMEOUT_MS` (30000, capped at 120000), `GEMINI_RETRY_ATTEMPTS`
(3 total attempts, capped at 5; only 408/500/502/503/504). Quota 429 is never
retried automatically. Streaming has one attempt and empty/whitespace-only
completed output is rejected.

**Record live AI as PASS only where the route contract proves provenance (rows 1–2
above). Never mark a deterministic fallback, a cached/generic body, or a bare
`200` on a degrading endpoint as PASS — label it UNVERIFIED.**

---

## 7. Cleanup

The live suite and feature‑7 leave writes on the disposable DB (a task set to
`DONE`, audit rows, the health rule, notifications). To reset:

```bash
# stop the server (Ctrl-C in terminal A)
npm run db:seed        # re-seed to a pristine state (wipes + reseeds), OR
#   drop the disposable database entirely if it was created just for this run.
rm -f cj.txt           # remove the cookie jar
```
Never commit `.env` or paste the key into chat, a PR, or logs. Do not run any of
the writing steps against a database whose disposability you did not confirm in
step 2.


## Phase 3 protocol note (2026-11-04)

Simulation can now run with no Gemini configuration, returning **fallback**
interpretation/narration and a deterministic diff. HTTP 200 alone is therefore
never live-provider evidence. The live harness still requires real Gemini
provenance for its live checks; it was updated for the proposal protocol but was
**not executed during Phase 3**.

Apply must echo `proposalToken`, `snapshotToken` and the validated `change` from
one successful simulation. A locally computed digest is no longer sufficient.
Stale state returns 409; successful consumption cannot be replayed, even after
restoring prior state. For an unconsumed proposal, restoring the exact reviewed
content can make it valid again within its 15-minute window. Do not call Gemini
merely to test these deterministic guards: use `test:simulation:postgres` with a
verified new disposable PostgreSQL database as documented in the Phase 3 report.
