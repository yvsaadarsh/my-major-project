/** The only server launcher used by Playwright. Never uses a caller's server. */
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { assertE2ePortAvailable, validateE2eEnvironment, verifyE2eDatabase } from "./safety";

async function main() {
  const config = validateE2eEnvironment(process.env);
  const runId = process.env.PW_E2E_RUN_ID;
  if (!runId || !/^[a-f0-9]{48}$/.test(runId)) throw new Error("E2E safety: Launch must originate from the guarded Playwright config.");
  await assertE2ePortAvailable(config);
  const identity = await verifyE2eDatabase(config, true);
  console.log(`E2E verified disposable database: ${identity!.name}; browser: ${config.baseURL}`);
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: config.databaseUrl, GEMINI_API_KEY: "", SESSION_SECRET: randomBytes(48).toString("hex"), NODE_ENV: "production" };
  // dotenv/Next cannot replace these explicit values with a saved .env binding.
  await new Promise<void>((resolve, reject) => {
    const seed = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "prisma/seed.ts"], { env, stdio: ["ignore", "ignore", "ignore"] });
    seed.once("error", () => reject(new Error("E2E fixture seed could not start.")));
    seed.once("exit", code => code === 0 ? resolve() : reject(new Error(`E2E fixture seed failed (exit ${code}); browser tests stopped.`)));
  });
  console.log("E2E disposable fixtures seeded successfully.");
  const directory = path.join(process.cwd(), "e2e/.auth");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const marker = path.join(directory, "guarded-run.json");
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", config.hostname, "--port", String(config.port)], { env, stdio: "inherit" });
  // Only invocation metadata; never the session secret or database URL.
  fs.writeFileSync(marker, JSON.stringify({ runId, databaseName: config.databaseName, baseURL: config.baseURL, pid: server.pid }), { mode: 0o600 });
  const stop = () => { server.kill("SIGTERM"); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  server.once("error", () => { fs.rmSync(marker, { force: true }); process.exitCode = 1; });
  server.once("exit", code => { fs.rmSync(marker, { force: true }); process.exitCode = code ?? 1; });
}
main().catch(error => { console.error(error instanceof Error ? error.message : "E2E guarded startup failed."); process.exitCode = 1; });
