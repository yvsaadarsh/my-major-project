import fs from "node:fs";
import path from "node:path";
import { validateE2eEnvironment, verifyE2eDatabase } from "./safety";
import { request, type FullConfig } from "@playwright/test";

import { ACCOUNTS, ROLE_STORAGE_DIR, storageStatePath, type RoleName } from "./fixtures";

/**
 * Authenticate each seeded role through the REAL login endpoint and persist a
 * storageState per role. This uses the login API; it does not inspect or modify
 * signup/login code. If the guarded server is unreachable or fixtures are not
 * seeded, this throws so the run fails loudly rather than reporting false
 * passes.
 *
 * A fresh request context per role keeps each role's cookies isolated.
 */
async function globalSetup(config: FullConfig) {
  const guarded = validateE2eEnvironment(process.env);
  await verifyE2eDatabase(guarded);
  const baseURL = config.projects[0]?.use?.baseURL;
  if (baseURL !== guarded.baseURL) throw new Error("E2E safety: Playwright target differs from verified target.");
  const marker = JSON.parse(fs.readFileSync(path.join(ROLE_STORAGE_DIR, "guarded-run.json"), "utf8")) as {runId: string; databaseName: string; baseURL: string; pid: number};
  if (marker.runId !== process.env.PW_E2E_RUN_ID || marker.databaseName !== guarded.databaseName || marker.baseURL !== guarded.baseURL || !Number.isInteger(marker.pid)) throw new Error("E2E safety: Server was not started by this guarded invocation.");
  process.kill(marker.pid, 0);

  fs.mkdirSync(ROLE_STORAGE_DIR, { recursive: true });

  for (const role of Object.keys(ACCOUNTS) as RoleName[]) {
    const { email, password } = ACCOUNTS[role];
    const ctx = await request.newContext({ baseURL });
    try {
      const res = await ctx.post("/api/v1/auth/login", { data: { email, password } });
      if (!res.ok()) {
        throw new Error(
          `login failed for ${role} (${email}): HTTP ${res.status()}. ` +
            `The guarded server must seed its fresh disposable database before tests.`,
        );
      }
      const state = await ctx.storageState();
      if (!state.cookies.some((c) => c.name === "pm_session")) {
        throw new Error(`login for ${role} returned no pm_session cookie`);
      }
      fs.writeFileSync(storageStatePath(role), JSON.stringify(state, null, 2), { mode: 0o600 });
    } finally {
      await ctx.dispose();
    }
  }
}

export default globalSetup;
