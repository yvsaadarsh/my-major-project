/** Guard regressions: no browser login, seed or application write occurs here. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import { assertE2ePortAvailable, validateE2eEnvironment, verifyE2eDatabase } from "../e2e/safety";

let passed = 0;
function check(value: unknown, label: string) { assert.ok(value, label); passed++; console.log(`PASS ${label}`); }
const valid = {
  NODE_ENV: "test" as const,
  PW_E2E_TEST_MODE: "1",
  DATABASE_URL: "postgresql://postgres@127.0.0.1:55435/projectos_e2e_disposable_guard_20261105",
  PW_DISPOSABLE_DB: "projectos_e2e_disposable_guard_20261105",
  PW_BASE_URL: "http://127.0.0.1:3145",
};
async function main() {
  check(validateE2eEnvironment(valid).port === 3145, "explicit local disposable configuration accepted");
  const invalid: Array<[string, Record<string, string | undefined>]> = [
    ["missing test-mode acknowledgement", {PW_E2E_TEST_MODE: undefined}],
    ["missing database URL", {DATABASE_URL: undefined}],
    ["missing database acknowledgement", {PW_DISPOSABLE_DB: undefined}],
    ["database acknowledgement mismatch", {PW_DISPOSABLE_DB: "projectos_e2e_disposable_other_20261105"}],
    ["production URL", {PW_BASE_URL: "https://projectos.vercel.app"}],
    ["external HTTP hostname", {PW_BASE_URL: "http://example.com:3145"}],
    ["HTTPS loopback", {PW_BASE_URL: "https://127.0.0.1:3145"}],
    ["production database name", {DATABASE_URL: "postgresql://postgres@127.0.0.1:55435/projectos_production", PW_DISPOSABLE_DB: "projectos_production"}],
    ["remote Neon database host", {DATABASE_URL: "postgresql://postgres@project.neon.tech/projectos_e2e_disposable_guard_20261105"}],
    ["external database IP", {DATABASE_URL: "postgresql://postgres@192.0.2.1/projectos_e2e_disposable_guard_20261105"}],
    ["database query override", {DATABASE_URL: `${valid.DATABASE_URL}?host=project.neon.tech`}],
    ["database protocol mismatch", {DATABASE_URL: valid.DATABASE_URL.replace("postgresql:", "https:")}],
    ["short nonunique disposable name", {DATABASE_URL: "postgresql://postgres@127.0.0.1/projectos_e2e_disposable_x", PW_DISPOSABLE_DB: "projectos_e2e_disposable_x"}],
    ["browser credentials", {PW_BASE_URL: "http://secret@127.0.0.1:3145"}],
    ["browser path", {PW_BASE_URL: "http://127.0.0.1:3145/review"}],
    ["browser query", {PW_BASE_URL: "http://127.0.0.1:3145/?target=production"}],
    ["privileged browser port", {PW_BASE_URL: "http://127.0.0.1:80"}],
  ];
  for (const [label, patch] of invalid) {
    assert.throws(() => validateE2eEnvironment({...valid, ...patch}), /E2E safety:/);
    check(true, `${label} rejected before I/O`);
  }
  const occupied = createServer();
  occupied.listen(0, "127.0.0.1");
  await once(occupied, "listening");
  const address = occupied.address();
  assert.ok(address && typeof address !== "string");
  const occupiedEnv = {...valid, PW_BASE_URL: `http://127.0.0.1:${address.port}`};
  try {
    await assert.rejects(assertE2ePortAvailable(validateE2eEnvironment(occupiedEnv)), /existing server cannot be reused/);
    check(true, "occupied application port rejected");
    // Execute the real launcher: occupied port must terminate it before its
    // database check or seed, even though the configured database does not exist.
    const child = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "e2e/guarded-server.ts"], {
      env: {...process.env, ...occupiedEnv, PW_E2E_RUN_ID: randomBytes(24).toString("hex"), GEMINI_API_KEY: ""},
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 10000);
    const [code] = await once(child, "exit");
    clearTimeout(timeout);
    check(code !== 0 && /existing server cannot be reused/.test(output), "real guarded launcher refuses arbitrary existing server");
    check(!output.includes("fixtures seeded") && !output.includes("verified disposable database"), "occupied-server refusal occurs before seed or database use");
  } finally { await new Promise<void>((resolve, reject) => occupied.close(error => error ? reject(error) : resolve())); }
  // Inspect the actual exported config, not a copied assertion of its policy.
  const saved = {...process.env};
  try {
    Object.assign(process.env, valid);
    const {default: config} = await import("../playwright.config");
    const server = config.webServer;
    assert.ok(server && !Array.isArray(server));
    check(server.reuseExistingServer === false, "Playwright cannot reuse a server");
    check(server.command === "npx tsx e2e/guarded-server.ts", "Playwright starts only the guarded server launcher");
    check(server.env?.GEMINI_API_KEY === "" && server.env?.DATABASE_URL === valid.DATABASE_URL, "server gets the verified explicit database and no Gemini credential");
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  // This last part uses the caller's explicitly acknowledged disposable DB and
  // performs SELECT only. Missing configuration is a failure, never a skip.
  const real = validateE2eEnvironment(process.env);
  const identity = await verifyE2eDatabase(real, true);
  check(identity?.name === real.databaseName, "actual PostgreSQL identity verified before tests");
  await assert.rejects(verifyE2eDatabase({...real, databaseName: `${real.databaseName}_wrong`}), /identity does not match/);
  check(true, "connected database identity mismatch rejected");
  console.log(`E2E SAFETY: ${passed} checks passed`);
}
main().catch(error => { console.error(error instanceof Error ? error.message : "E2E safety test failed"); process.exitCode = 1; });
