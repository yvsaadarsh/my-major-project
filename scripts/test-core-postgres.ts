import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type User } from "../src/generated/prisma/client";
import { NextRequest } from "next/server";
import { withSession } from "./integration/request-context";

// Fail closed before importing application handlers or issuing any writes.
const url = new URL(process.env.DATABASE_URL ?? "http://missing");
assert.equal(process.env.PHASE2_DISPOSABLE_DB, url.pathname.slice(1), "Explicit disposable database acknowledgement required");
assert.match(url.pathname, /^\/projectos_phase2_disposable_[a-z0-9_]+$/);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname), "Only loopback test databases permitted");
process.env.SESSION_SECRET = randomBytes(48).toString("hex");
process.env.GEMINI_API_KEY = "";
const baseline = process.argv.includes("--baseline");
const makeClient = () => new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
const db = makeClient();
const independent = makeClient();
let observer: (model: string, operation: string, args: unknown) => Promise<void> = async () => {};
const instrumented = db.$extends({ query: { $allModels: { async $allOperations({ model, operation, args, query }) {
  const result = await query(args);
  await observer(model, operation, args);
  return result;
} } } });
(globalThis as unknown as { prisma: unknown }).prisma = instrumented;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  const bounded = Promise.race([promise, new Promise<void>((_, reject) => {
    const timer = setTimeout(() => reject(new Error("Concurrency barrier timed out")), 15_000);
    timer.unref();
    void promise.then(() => clearTimeout(timer));
  })]);
  return { promise: bounded, resolve };
}
function barrier(parties: number) {
  const gate = deferred(); let count = 0;
  return async () => { if (++count === parties) gate.resolve(); await gate.promise; };
}
const request = (method: string, body?: unknown) => new NextRequest("http://localhost/api/test", {
  method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
});
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });
let passed = 0;
function check(value: unknown, message: string) { assert.ok(value, message); passed++; console.log(`PASS ${message}`); }
const createdOrgs: string[] = [], createdUsers: string[] = [];
async function main() {
  const identity = await db.$queryRaw<Array<{ name: string; host: string }>>`SELECT current_database() AS name, inet_server_addr()::text AS host`;
  assert.equal(identity[0].name, process.env.PHASE2_DISPOSABLE_DB);
  console.log(`Disposable PostgreSQL verified: database=${identity[0].name}, client host=${url.hostname}, port=${url.port}, server=${identity[0].host}`);
  const [connectionA, connectionB] = await Promise.all([
    db.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`,
    independent.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`,
  ]);
  check(connectionA[0].pid !== connectionB[0].pid, "Independent PostgreSQL connections verified");
  const { hasPermission, assertPermission, Permission } = await import("../src/lib/rbac");
  for (const role of [undefined, null, "", "OWNER", "admin", "__proto__", "constructor"]) {
    check(!hasPermission(role as never, Permission.ProjectsRead), "Unknown backend role receives no permission");
    let denied = false;
    try { assertPermission(role as never, Permission.ProjectsRead); } catch (error) { denied = (error as {status?: number}).status === 403; }
    check(denied, "Unknown backend role returns forbidden instead of throwing TypeError");
  }
  const { hashPassword, verifyPassword } = await import("../src/lib/auth/password");
  const { createSessionToken, verifySessionToken } = await import("../src/lib/auth/session");
  const { requireTenantContext, requireAuthenticatedUser } = await import("../src/lib/auth/context");
  const { updateTaskForTenant } = await import("../src/lib/tasks/update-task");
  const { applyLoginFailure, applyLoginSuccess } = await import("../src/lib/auth/login-guard");
  const passwordRoute = await import("../src/app/api/v1/auth/password/route");
  const roleRoute = await import("../src/app/api/v1/members/[memberId]/role/route");
  const memberRoute = await import("../src/app/api/v1/members/[memberId]/route");
  const { assessPassword } = await import("../src/lib/domain/auth-policy");
  function freshPassword() {
    for (;;) {
      const value = `J!${randomBytes(24).toString("base64url")}`;
      if (assessPassword(value).acceptable) return value;
    }
  }
  const password = freshPassword();
  const passwordHash = await hashPassword(password);
  const users: User[] = [];
  for (let i = 0; i < 4; i++) {
    const user = await db.user.create({ data: { name: `Fixture ${i}`, email: `${randomUUID()}@example.test`, passwordHash } });
    users.push(user); createdUsers.push(user.id);
  }
  const org = await db.organization.create({ data: { name: "Phase 2 fixture", slug: randomUUID(), createdByUserId: users[0].id } });
  createdOrgs.push(org.id);
  const roles = ["ADMIN", "ADMIN", "MEMBER", "MANAGER"] as const;
  const members = await Promise.all(users.map((user, i) => db.organizationMember.create({ data: { organizationId: org.id, userId: user.id, role: roles[i] } })));
  const tokens = await Promise.all(users.map(user => createSessionToken({ userId: user.id, activeOrganizationId: org.id, sessionEpoch: 0 })));
  const project = await db.project.create({ data: { organizationId: org.id, name: "Concurrency", createdByUserId: users[0].id } });
  const task = await db.task.create({ data: { organizationId: org.id, projectId: project.id, title: "Assignment race", assignedToUserId: users[2].id, createdByUserId: users[0].id } });
  const tenant = await withSession(tokens[2], requireTenantContext);

  // A: pause production code after its old assignment read; commit reassignment
  // on a genuinely independent client, then allow the original request to write.
  const loaded = deferred(), resume = deferred(); let paused = false;
  observer = async (model, operation) => {
    if (model === "Task" && operation === "findFirst" && !paused) { paused = true; loaded.resolve(); await resume.promise; }
  };
  const pending = updateTaskForTenant(tenant, task.id, { status: "DONE" }).then(() => "accepted", (e: { code: string }) => e.code);
  await loaded.promise;
  await independent.task.update({ where: { id: task.id }, data: { assignedToUserId: users[3].id } });
  resume.resolve();
  const taskOutcome = await pending; observer = async () => {};
  const persistedTask = await db.task.findUniqueOrThrow({ where: { id: task.id } });
  check(baseline ? taskOutcome === "accepted" && persistedTask.status === "DONE" : taskOutcome === "assignment_changed" && persistedTask.status === "TODO", baseline ? "REPRODUCED stale assignee can write" : "Stale assignment rejected; persisted status unchanged");
  if (!baseline) check(await db.activityLog.count({ where: { organizationId: org.id, entityId: task.id } }) === 0, "Rejected assignment writes no activity");

  // B: both authenticated admins attempt to change each other. Baseline count
  // barrier guarantees both observed two admins before either mutation.
  for (const remove of [false, true]) {
    await db.organizationMember.updateMany({ where: { id: { in: members.slice(0, 2).map(m => m.id) } }, data: { role: "ADMIN", status: "ACTIVE" } });
    const meet = barrier(2);
    observer = async (model, operation) => {
      if (baseline && model === "OrganizationMember" && operation === "count") await meet();
      if (!baseline && model === "User" && operation === "findUnique") await meet();
    };
    const responses = await Promise.all([0, 1].map(i => withSession(tokens[i], () => remove
      ? memberRoute.DELETE(request("DELETE"), params({ memberId: members[1 - i].id }))
      : roleRoute.PATCH(request("PATCH", { role: "MEMBER" }), params({ memberId: members[1 - i].id })) )));
    observer = async () => {};
    if (!baseline) {
      const rejected = responses.find(r => !r.ok)!;
      check(rejected.status === 409 && (await rejected.json()).error.code === "membership_changed", "Concurrent administrator loses stale authority with explicit 409");
    }
    const remaining = await db.organizationMember.count({ where: { organizationId: org.id, role: "ADMIN", status: "ACTIVE" } });
    check(baseline ? remaining === 0 : remaining === 1 && responses.filter(r => r.ok).length === 1 && responses.some(r => r.status === 409 || r.status === 403), `${baseline ? "REPRODUCED zero" : "Preserved one"} active admin under concurrent ${remove ? "removal" : "demotion"}`);
  }
  await db.organizationMember.updateMany({ where: { id: { in: members.slice(0, 2).map(m => m.id) } }, data: { role: "ADMIN", status: "ACTIVE" } });

  // C: concurrent requests all carry the same pre-verification account snapshot.
  const staleUser = await db.user.findUniqueOrThrow({ where: { id: users[3].id } });
  const now = new Date();
  await Promise.all(Array.from({ length: 8 }, () => applyLoginFailure(staleUser, now)));
  const failed = await db.user.findUniqueOrThrow({ where: { id: staleUser.id } });
  check(baseline ? failed.failedLoginCount === 1 : failed.failedLoginCount === 8 && failed.lockedUntil!.getTime() > now.getTime(), baseline ? "REPRODUCED lost concurrent failure increments (8 became 1)" : "All eight failures persisted and account locked");
  await applyLoginSuccess(staleUser, now);
  const cleared = await db.user.findUniqueOrThrow({ where: { id: staleUser.id } });
  check(baseline ? cleared.failedLoginCount === 1 : cleared.failedLoginCount === 0 && cleared.lockedUntil === null, baseline ? "REPRODUCED stale success snapshot fails to reset counter" : "Successful login resets actual stored failure state");

  if (!baseline) {
    // The rolling window must still expire after failures have been serialized.
    const expired = new Date(now.getTime() + 16 * 60 * 1000);
    await applyLoginFailure(staleUser, expired);
    const rolled = await db.user.findUniqueOrThrow({ where: { id: staleUser.id } });
    check(rolled.failedLoginCount === 1 && rolled.lockedUntil === null, "Expired failure window restarts at one");
    await applyLoginSuccess(staleUser, expired);
  }

  // D: hold both password reads before hashing/writing, while real bcrypt, JWT,
  // epoch validation, and PostgreSQL persistence run unchanged.
  const meetPassword = barrier(2);
  observer = async (model, operation, args) => {
    if (model === "User" && operation === "findUnique" && (args as { select?: { passwordHash?: boolean } }).select?.passwordHash) await meetPassword();
  };
  const newPasswords = [freshPassword(), freshPassword()];
  const changes = await Promise.all(newPasswords.map(newPassword => withSession(tokens[0], () => passwordRoute.POST(request("POST", { currentPassword: password, newPassword })))));
  observer = async () => {};
  const changedUser = await db.user.findUniqueOrThrow({ where: { id: users[0].id } });
  check(baseline ? changes.every(r => r.ok) && changedUser.sessionEpoch === 1 : changes.filter(r => r.ok).length === 1 && changes.some(r => r.status === 409) && changedUser.sessionEpoch === 1, baseline ? "REPRODUCED two password writes sharing one epoch" : "Exactly one concurrent password change commits; stale writer gets 409");
  await assert.rejects(() => withSession(tokens[0], requireAuthenticatedUser), { code: "session_revoked" }); passed++;
  for (let i = 0; i < changes.length; i++) {
    const response = changes[i];
    if (!response.ok) { check(!response.headers.has("set-cookie"), "Rejected password change issues no session"); continue; }
    const token = response.headers.get("set-cookie")!.match(/pm_session=([^;]+)/)![1];
    const claims = await verifySessionToken(token);
    check(claims?.sessionEpoch === changedUser.sessionEpoch, "Issued session has persisted epoch");
    await withSession(token, requireAuthenticatedUser);
    if (!baseline) check(await verifyPassword(newPasswords[i], changedUser.passwordHash), "Winning password matches persisted hash");
  }
  if (!baseline) {
    // Exercise real route handlers, session verification, tenant/RBAC guards and
    // persisted records. Only Next's request-cookie transport is supplied above.
    const register = await import("../src/app/api/v1/auth/register/route");
    const login = await import("../src/app/api/v1/auth/login/route");
    const logout = await import("../src/app/api/v1/auth/logout/route");
    const organizations = await import("../src/app/api/v1/organizations/route");
    const projects = await import("../src/app/api/v1/projects/route");
    const projectRoute = await import("../src/app/api/v1/projects/[projectId]/route");
    const tasks = await import("../src/app/api/v1/projects/[projectId]/tasks/route");
    const taskRoute = await import("../src/app/api/v1/tasks/[taskId]/route");
    const milestones = await import("../src/app/api/v1/projects/[projectId]/milestones/route");
    const dependencies = await import("../src/app/api/v1/projects/[projectId]/dependencies/route");
    const comments = await import("../src/app/api/v1/tasks/[taskId]/comments/route");
    const activity = await import("../src/app/api/v1/tasks/[taskId]/activity/route");
    const views = await import("../src/app/api/v1/views/route");
    const view = await import("../src/app/api/v1/views/[viewId]/route");
    const notifications = await import("../src/app/api/v1/notifications/route");
    const notification = await import("../src/app/api/v1/notifications/[notificationId]/route");
    const cookie = (r: Response) => r.headers.get("set-cookie")!.match(/pm_session=([^;]+)/)![1];
    const admin = <T>(fn: () => T) => withSession(tokens[1], fn);
    const manager = <T>(fn: () => T) => withSession(tokens[3], fn);
    const member = <T>(fn: () => T) => withSession(tokens[2], fn);
    const expectResponse = async (r: Response, status: number, label: string) => {
      check(r.status === status, `${label}: HTTP ${r.status} expected ${status}`);
      return status === 204 ? null : r.json();
    };
    const email = `${randomUUID()}@example.test`;
    const registered = await register.POST(request("POST", { name: "New Person", email, password }));
    const registeredBody = await expectResponse(registered, 200, "Registration");
    createdUsers.push(registeredBody.user.id);
    await withSession(cookie(registered), requireAuthenticatedUser); passed++;
    const signedIn = await login.POST(request("POST", { email, password }));
    await expectResponse(signedIn, 200, "Login");
    await withSession(cookie(signedIn), requireAuthenticatedUser); passed++;
    await expectResponse(await login.POST(request("POST", { email, password: "incorrect" })), 401, "Invalid password");
    const meetFailures = barrier(5);
    observer = async (model, operation, args) => {
      if (model === "User" && operation === "findUnique" && (args as { select?: { passwordHash?: boolean } }).select?.passwordHash) await meetFailures();
    };
    const invalidAttempts = await Promise.all(Array.from({ length: 5 }, () => login.POST(request("POST", { email, password: "incorrect" }))));
    observer = async () => {};
    const lockedUser = await db.user.findUniqueOrThrow({ where: { id: registeredBody.user.id } });
    check(lockedUser.failedLoginCount === 6 && invalidAttempts.every(r => [401, 423].includes(r.status)), "Concurrent login routes retain every failure");
    await expectResponse(await login.POST(request("POST", { email, password })), 423, "Correct password refused while locked");
    check((await db.user.findUniqueOrThrow({ where: { id: registeredBody.user.id } })).failedLoginCount === 6, "Locked attempt does not increment counter");
    const signedOut = await withSession(cookie(signedIn), () => logout.POST(new NextRequest("http://localhost/api/v1/auth/logout?everywhere=1", { method: "POST" })));
    check(signedOut.status === 200 && signedOut.headers.get("set-cookie")!.includes("Max-Age=0"), "Logout clears cookie");
    await assert.rejects(() => withSession(cookie(signedIn), requireAuthenticatedUser), { code: "session_revoked" }); passed++;
    await expectResponse(await withSession(undefined, () => projects.GET(request("GET"), params({}))), 401, "Unauthenticated request");

    const created = await expectResponse(await manager(() => projects.POST(request("POST", { name: "Managed project" }), params({}))), 201, "Manager creates project");
    const projectParams = params({ projectId: created.project.id });
    await expectResponse(await member(() => projects.POST(request("POST", { name: "Forbidden project" }), params({}))), 403, "Member project create denied");
    await expectResponse(await manager(() => projectRoute.PATCH(request("PATCH", { name: "Updated project" }), projectParams)), 200, "Manager edits project");
    const milestone = await expectResponse(await manager(() => milestones.POST(request("POST", { name: "Delivery", dueDate: "2026-12-10T00:00:00Z" }), projectParams)), 201, "Create milestone");
    await expectResponse(await member(() => milestones.GET(request("GET"), projectParams)), 200, "Read milestones");
    const taskBody = await expectResponse(await manager(() => tasks.POST(request("POST", { title: "Assigned work", assignedToUserId: users[2].id, milestoneId: milestone.milestone.id }), projectParams)), 201, "Manager creates assigned task");
    const taskParams = params({ taskId: taskBody.task.id });
    await expectResponse(await member(() => taskRoute.PATCH(request("PATCH", { status: "DONE" }), taskParams)), 200, "Assigned member changes status");
    const done = await db.task.findUniqueOrThrow({ where: { id: taskBody.task.id } });
    check(done.status === "DONE" && done.completedAt !== null, "Completed status and timestamp persist");
    await expectResponse(await member(() => taskRoute.PATCH(request("PATCH", { title: "Forbidden title" }), taskParams)), 403, "Member non-status edit denied");
    await expectResponse(await manager(() => taskRoute.PATCH(request("PATCH", { assignedToUserId: users[3].id, dueDate: "2026-12-09T00:00:00Z" }), taskParams)), 200, "Manager reassignment and date update");
    await expectResponse(await member(() => taskRoute.PATCH(request("PATCH", { status: "TODO" }), taskParams)), 403, "Former assignee status update denied");
    const commentBody = await expectResponse(await member(() => comments.POST(request("POST", { body: "Review note" }), taskParams)), 201, "Member comment");
    check(await db.taskComment.count({ where: { id: commentBody.comment.id, organizationId: org.id } }) === 1, "Comment persisted in tenant");
    const history = await expectResponse(await member(() => activity.GET(request("GET"), taskParams)), 200, "Task history");
    check(history.activity.some((a: { action: string }) => a.action === "task.status_changed"), "Status history preserved");
    const second = await expectResponse(await manager(() => tasks.POST(request("POST", { title: "Dependent work" }), projectParams)), 201, "Second task");
    await expectResponse(await manager(() => dependencies.POST(request("POST", { sourceTaskId: taskBody.task.id, targetTaskId: second.task.id }), projectParams)), 201, "Dependency create");
    await expectResponse(await member(() => dependencies.GET(request("GET"), projectParams)), 200, "Dependency read");
    await expectResponse(await manager(() => dependencies.POST(request("POST", { sourceTaskId: second.task.id, targetTaskId: taskBody.task.id }), projectParams)), 409, "Dependency cycle rejected");
    const saved = await expectResponse(await member(() => views.POST(request("POST", { name: "My work", viewType: "LIST", config: {}, projectId: created.project.id }), params({}))), 201, "Saved view create");
    const viewParams = params({ viewId: saved.view.id });
    await expectResponse(await member(() => view.PATCH(request("PATCH", { name: "Renamed view" }), viewParams)), 200, "Saved view update");
    await expectResponse(await member(() => views.GET(request("GET"), params({}))), 200, "Saved view list");
    await expectResponse(await manager(() => view.DELETE(request("DELETE"), viewParams)), 403, "Private view ownership enforced");
    await expectResponse(await member(() => view.DELETE(request("DELETE"), viewParams)), 204, "Saved view delete");
    const note = await db.notification.create({ data: { organizationId: org.id, recipientUserId: users[2].id, title: "Fixture", body: "Notification fixture", href: "/notifications" } });
    const list = await expectResponse(await member(() => notifications.GET(request("GET"), params({}))), 200, "Notification list");
    check(list.notifications.some((n: { id: string }) => n.id === note.id), "Recipient sees persisted notification");
    await expectResponse(await manager(() => notification.PATCH(request("PATCH", { read: true }), params({ notificationId: note.id }))), 403, "Other recipient denied");
    await expectResponse(await member(() => notification.PATCH(request("PATCH", { read: true }), params({ notificationId: note.id }))), 200, "Mark notification read");
    check((await db.notification.findUniqueOrThrow({ where: { id: note.id } })).readAt !== null, "Read state persisted");

    const other = await db.organization.create({ data: { name: "Other tenant", slug: randomUUID(), createdByUserId: users[1].id } }); createdOrgs.push(other.id);
    await db.organizationMember.create({ data: { organizationId: other.id, userId: users[1].id, role: "ADMIN" } });
    const otherProject = await db.project.create({ data: { organizationId: other.id, name: "Other project", createdByUserId: users[1].id } });
    const otherTask = await db.task.create({ data: { organizationId: other.id, projectId: otherProject.id, title: "Other task", createdByUserId: users[1].id } });
    await expectResponse(await manager(() => taskRoute.PATCH(request("PATCH", { status: "DONE" }), params({ taskId: otherTask.id }))), 404, "Cross-tenant task update denied");
    check((await db.task.findUniqueOrThrow({ where: { id: otherTask.id } })).status === "TODO", "Other tenant's state unchanged");
    await expectResponse(await manager(() => roleRoute.PATCH(request("PATCH", { role: "ADMIN" }), params({ memberId: members[2].id }))), 403, "Manager cannot manage roles");
    await expectResponse(await admin(() => roleRoute.PATCH(request("PATCH", { role: "MANAGER" }), params({ memberId: members[2].id }))), 200, "Admin role change");
    await expectResponse(await admin(() => memberRoute.DELETE(request("DELETE"), params({ memberId: members[2].id }))), 204, "Admin disables member");
    await expectResponse(await member(() => projects.GET(request("GET"), params({}))), 403, "Disabled membership denied");
    await expectResponse(await manager(() => taskRoute.DELETE(request("DELETE"), taskParams)), 403, "Manager task deletion denied");
    await expectResponse(await admin(() => taskRoute.DELETE(request("DELETE"), taskParams)), 204, "Admin task deletion");
    await expectResponse(await admin(() => projectRoute.DELETE(request("DELETE"), projectParams)), 204, "Admin project deletion");

    // An epoch-bearing session must survive creating a new organization.
    const winner = cookie(changes.find(r => r.ok)!);
    const newOrgResponse = await withSession(winner, () => organizations.POST(request("POST", { name: "After password change" })));
    const newOrg = await expectResponse(newOrgResponse, 201, "Organization creation after password change");
    createdOrgs.push(newOrg.organization.id);
    await withSession(cookie(newOrgResponse), requireAuthenticatedUser);
    check((await verifySessionToken(cookie(newOrgResponse)))?.sessionEpoch === changedUser.sessionEpoch, "Organization creation preserves authenticated session epoch");
    const winnerIndex = changes.findIndex(r => r.ok);
    const rotatedAgain = await withSession(winner, () => passwordRoute.POST(request("POST", { currentPassword: newPasswords[winnerIndex], newPassword: freshPassword() })));
    await expectResponse(rotatedAgain, 200, "Subsequent password change");
    check((await db.user.findUniqueOrThrow({ where: { id: users[0].id } })).sessionEpoch === 2, "Subsequent rotation increments epoch again");
    await assert.rejects(() => withSession(winner, requireAuthenticatedUser), { code: "session_revoked" }); passed++;
    await withSession(cookie(rotatedAgain), requireAuthenticatedUser); passed++;
  }

  console.log(`${baseline ? "BASELINE REPRODUCTION" : "REGRESSION"}: ${passed} checks passed`);
}
main().finally(async () => {
  observer = async () => {};
  // Delete only fixtures created by this invocation, never reset a database.
  for (const id of createdOrgs) await db.organization.delete({ where: { id } });
  for (const id of createdUsers) await db.user.delete({ where: { id } });
  await independent.$disconnect(); await db.$disconnect();
}).catch(error => { console.error(error); process.exitCode = 1; });
