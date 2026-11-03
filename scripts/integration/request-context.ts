// Supply request cookies outside a Next server. Authentication, JWT verification,
// tenant resolution, RBAC and all database operations remain production code.
import { AsyncLocalStorage } from "node:async_hooks";
const context = new AsyncLocalStorage<string | undefined>();
export function withSession<T>(token: string | undefined, action: () => T): T {
  return context.run(token, action);
}
export async function cookies() {
  return { get: (name: string) => name === "pm_session" && context.getStore()
    ? { value: context.getStore()! } : undefined };
}
