/** Fail-closed prerequisites for every mutating browser test invocation. */
import { createServer } from "node:net";
import { Client } from "pg";

export type E2eEnvironment = {
  databaseUrl: string;
  databaseName: string;
  baseURL: string;
  hostname: string;
  port: number;
};
const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);
const refuse = (message: string): never => { throw new Error(`E2E safety: ${message}`); };

export function validateE2eEnvironment(env: NodeJS.ProcessEnv): E2eEnvironment {
  if (env.PW_E2E_TEST_MODE !== "1") refuse("PW_E2E_TEST_MODE=1 is required.");
  if (!env.DATABASE_URL) refuse("An explicit disposable DATABASE_URL is required.");
  let db: URL;
  let target: URL;
  try { db = new URL(env.DATABASE_URL!); } catch { return refuse("Invalid database URL."); }
  try { target = new URL(env.PW_BASE_URL ?? "http://127.0.0.1:3123"); } catch { return refuse("Invalid browser target URL."); }
  if (!["postgres:", "postgresql:"].includes(db.protocol) || !loopback.has(db.hostname)) refuse("The database must use PostgreSQL on a loopback host.");
  // libpq-style query parameters can override connection host/database options.
  // No such overrides are necessary in an isolated local test database.
  if (db.search || db.hash) refuse("Database URL overrides are not permitted.");
  const databaseName = db.pathname.slice(1);
  if (!/^projectos_e2e_disposable_[a-z0-9][a-z0-9_]{7,}$/.test(databaseName)) refuse("Database name must have the unique projectos_e2e_disposable_ prefix.");
  if (env.PW_DISPOSABLE_DB !== databaseName) refuse("PW_DISPOSABLE_DB must exactly acknowledge the database name.");
  if (target.protocol !== "http:" || !loopback.has(target.hostname) || target.username || target.password || target.search || target.hash || target.pathname !== "/") refuse("Browser target must be a plain HTTP loopback origin.");
  const port = Number(target.port || 80);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) refuse("Use an explicit unprivileged browser port.");
  return { databaseUrl: db.toString(), databaseName, baseURL: target.origin, hostname: target.hostname.replace(/^\[|\]$/g, ""), port };
}

export async function verifyE2eDatabase(config: E2eEnvironment, requireEmpty = false) {
  const db = new Client({ connectionString: config.databaseUrl, connectionTimeoutMillis: 5000 });
  try {
    await db.connect();
    const result = await db.query<{ name: string; host: string; port: number }>("SELECT current_database() AS name, inet_server_addr()::text AS host, inet_server_port() AS port");
    const identity = result.rows[0];
    if (identity?.name !== config.databaseName) refuse("Connected database identity does not match the acknowledged name.");
    if (requireEmpty) {
      const existing = await db.query<{ populated: boolean }>("SELECT EXISTS(SELECT 1 FROM users) OR EXISTS(SELECT 1 FROM organizations) AS populated");
      if (existing.rows[0]?.populated !== false) refuse("A new empty migrated E2E database is required; existing data will not be reseeded.");
    }
    return identity;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("E2E safety:")) throw error;
    refuse("Database identity/empty-schema verification failed; no test writes are authorized.");
  } finally {
    await db.end();
  }
}

/** An occupied port fails before seeding; Playwright also prohibits reuse. */
export async function assertE2ePortAvailable(config: E2eEnvironment) {
  await new Promise<void>((resolve, reject) => {
    const server = createServer();
    server.once("error", () => reject(new Error("E2E safety: Browser port is occupied; an existing server cannot be reused.")));
    server.listen({ host: config.hostname, port: config.port, exclusive: true }, () => server.close(error => error ? reject(error) : resolve()));
  });
}
