import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type User } from "../src/generated/prisma/client";
import { NextRequest } from "next/server";
import { withSession } from "./integration/request-context";

// Refuse redirects/connection overrides before loading handlers or writing fixtures.
const url = new URL(process.env.DATABASE_URL ?? "http://missing");
assert.ok(["postgres:", "postgresql:"].includes(url.protocol));
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
assert.equal(url.search, ""); assert.equal(url.hash, "");
assert.match(url.pathname, /^\/projectos_phase5_disposable_[a-z0-9_]+$/);
assert.equal(process.env.PHASE5_DISPOSABLE_DB, url.pathname.slice(1));
process.env.SESSION_SECRET = randomBytes(48).toString("hex");
process.env.GEMINI_API_KEY = "";
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
const reader = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
(globalThis as unknown as { prisma: unknown }).prisma = db;
const orgs: string[] = [], users: string[] = [];
let checks = 0;
function check(value: unknown, message: string) { assert.ok(value, message); checks++; console.log(`PASS ${message}`); }
type Handler = (request: NextRequest, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
const handler = (value: unknown) => value as Handler;
async function invoke(route: unknown, token: string, method = "GET", body?: unknown, params: Record<string, string> = {}) {
  return withSession(token, () => handler(route)(new NextRequest("http://localhost/api/test", {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  }), { params: Promise.resolve(params) }));
}
async function expect(response: Response, status: number, label: string) {
  check(response.status === status, `${label}: expected ${status}, received ${response.status}`);
  return response.status === 204 ? null : response.json();
}
async function main() {
  const [[identity], [second]] = await Promise.all([
    db.$queryRaw<Array<{name: string; pid: number}>>`SELECT current_database() AS name, pg_backend_pid() AS pid`,
    reader.$queryRaw<Array<{name: string; pid: number}>>`SELECT current_database() AS name, pg_backend_pid() AS pid`,
  ]);
  assert.equal(identity.name, process.env.PHASE5_DISPOSABLE_DB);
  assert.equal(second.name, identity.name);
  check(identity.pid !== second.pid, "Actual database identity and independent connections verified");
  console.log(`Disposable target: ${url.hostname}:${url.port}/${identity.name}`);
  const { createSessionToken } = await import("../src/lib/auth/session");
  const projects = await import("../src/app/api/v1/projects/route");
  const projectRoute = await import("../src/app/api/v1/projects/[projectId]/route");
  const tasks = await import("../src/app/api/v1/projects/[projectId]/tasks/route");
  const taskRoute = await import("../src/app/api/v1/tasks/[taskId]/route");
  const milestones = await import("../src/app/api/v1/projects/[projectId]/milestones/route");
  const dependencies = await import("../src/app/api/v1/projects/[projectId]/dependencies/route");
  const automations = await import("../src/app/api/v1/automations/route");
  const automationRoute = await import("../src/app/api/v1/automations/[ruleId]/route");
  const organizationRoute = await import("../src/app/api/v1/organizations/current/route");
  const memberRole = await import("../src/app/api/v1/members/[memberId]/role/route");
  const memberRoute = await import("../src/app/api/v1/members/[memberId]/route");
  const notifications = await import("../src/app/api/v1/notifications/route");
  const notificationRoute = await import("../src/app/api/v1/notifications/[notificationId]/route");
  const simulate = await import("../src/app/api/v1/intelligence/projects/[projectId]/simulate/route");
  const apply = await import("../src/app/api/v1/intelligence/projects/[projectId]/apply/route");
  const intelligence = await import("../src/app/api/v1/intelligence/projects/[projectId]/route");
  const roleNames = ["ADMIN", "MANAGER", "MEMBER"] as const;
  const actors: User[] = [];
  for (const role of [...roleNames, "MEMBER", "ADMIN"] as const) {
    const user = await db.user.create({data: {email: `${randomUUID()}@example.test`, name: `Integration ${role}`, passwordHash: "not-a-login-fixture"}});
    users.push(user.id); actors.push(user);
  }
  for (const name of ["Integration tenant", "FOREIGN_TENANT_SENTINEL"]) {
    const org = await db.organization.create({data: {name, slug: randomUUID(), createdByUserId: actors[0].id}}); orgs.push(org.id);
  }
  const memberships = [];
  for (let i = 0; i < actors.length; i++) memberships.push(await db.organizationMember.create({data: {
    organizationId: orgs[i === 4 ? 1 : 0], userId: actors[i].id, role: i < 3 ? roleNames[i] : i === 4 ? "ADMIN" : "MEMBER",
  }}));
  const tokens = await Promise.all(actors.map((user, i) => createSessionToken({userId: user.id, activeOrganizationId: orgs[i === 4 ? 1 : 0], sessionEpoch: 0})));
  const foreignProject = await db.project.create({data: {organizationId: orgs[1], createdByUserId: actors[4].id, name: "FOREIGN_PROJECT_SENTINEL"}});
  const foreignTask = await db.task.create({data: {organizationId: orgs[1], projectId: foreignProject.id, title: "FOREIGN_TASK_SENTINEL", createdByUserId: actors[4].id}});
  const foreignMilestone = await db.milestone.create({data: {organizationId: orgs[1], projectId: foreignProject.id, name: "Foreign milestone", dueDate: new Date(), createdByUserId: actors[4].id}});
  const foreignRule = await db.automationRule.create({data: {organizationId: orgs[1], createdByUserId: actors[4].id, name: "Foreign rule", trigger: "TASK_STATUS_CHANGED", condition: "status == DONE", action: "WRITE_AUDIT_EVENT"}});
  const foreignNotification = await db.notification.create({data: {organizationId: orgs[1], recipientUserId: actors[4].id, title: "Foreign notice", body: "FOREIGN_NOTICE_SENTINEL", type: "test", href: "/", priority: "MEDIUM"}});

  // Three real authenticated roles hit the production handlers, never mocked RBAC.
  for (const [i, role] of roleNames.entries()) {
    const token = tokens[i], elevated = role !== "MEMBER", admin = role === "ADMIN";
    const project = await db.project.create({data: {organizationId: orgs[0], createdByUserId: actors[0].id, name: `${role} fixture`}});
    const task = await db.task.create({data: {organizationId: orgs[0], projectId: project.id, title: `${role} owned task`, assignedToUserId: actors[i].id, createdByUserId: actors[0].id}});
    const target = await db.task.create({data: {organizationId: orgs[0], projectId: project.id, title: `${role} target`, createdByUserId: actors[0].id}});
    const projectParams = {projectId: project.id}, taskParams = {taskId: task.id};
    const listed = await expect(await invoke(projects.GET, token), 200, `${role} project list`);
    check(!JSON.stringify(listed).includes("FOREIGN_"), `${role} project list excludes other tenant`);
    await expect(await invoke(projectRoute.GET, token, "GET", undefined, projectParams), 200, `${role} project read`);
    const created = await expect(await invoke(projects.POST, token, "POST", {name: `${role} API project`, organizationId: orgs[1]}), elevated ? 201 : 403, `${role} project create`);
    if (elevated) check((await reader.project.findUniqueOrThrow({where: {id: created.project.id}})).organizationId === orgs[0], `${role} client tenant override ignored`);
    await expect(await invoke(projectRoute.PATCH, token, "PATCH", {name: `${role} updated`}, projectParams), elevated ? 200 : 403, `${role} project edit`);
    check((await reader.project.findUniqueOrThrow({where: {id: project.id}})).name === `${role} ${elevated ? "updated" : "fixture"}`, `${role} project edit persistence/denial`);
    await expect(await invoke(tasks.POST, token, "POST", {title: "Created by route", status: "DONE"}, projectParams), elevated ? 201 : 403, `${role} task create`);
    const createdTask = await reader.task.findFirst({where: {projectId: project.id, title: "Created by route"}});
    check(elevated ? !!createdTask?.completedAt : createdTask === null, `${role} task creation persistence/completion invariant`);
    await expect(await invoke(taskRoute.PATCH, token, "PATCH", {status: "DONE"}, taskParams), 200, `${role} assigned task completion`);
    check((await reader.task.findUniqueOrThrow({where: {id: task.id}})).completedAt !== null, `${role} status completion persisted`);
    await expect(await invoke(taskRoute.PATCH, token, "PATCH", {title: "Edited title"}, taskParams), elevated ? 200 : 403, `${role} task title authorization`);
    check((await reader.task.findUniqueOrThrow({where: {id: task.id}})).title === (elevated ? "Edited title" : `${role} owned task`), `${role} task edit persistence/denial`);
    await expect(await invoke(taskRoute.PATCH, token, "PATCH", {assignedToUserId: actors[3].id}, taskParams), elevated ? 200 : 403, `${role} task reassignment`);
    check((await reader.task.findUniqueOrThrow({where: {id: task.id}})).assignedToUserId === actors[elevated ? 3 : i].id, `${role} assignment persistence/denial`);
    await expect(await invoke(milestones.POST, token, "POST", {name: "API milestone", dueDate: new Date(Date.now() + 86400000).toISOString()}, projectParams), elevated ? 201 : 403, `${role} milestone create`);
    check(await reader.milestone.count({where: {projectId: project.id}}) === (elevated ? 1 : 0), `${role} milestone persistence/denial`);
    await expect(await invoke(dependencies.POST, token, "POST", {sourceTaskId: task.id, targetTaskId: target.id, type: "BLOCKS"}, projectParams), elevated ? 201 : 403, `${role} dependency create`);
    check(await reader.taskDependency.count({where: {organizationId: orgs[0], sourceTaskId: task.id}}) === (elevated ? 1 : 0), `${role} dependency persistence/denial`);
    await expect(await invoke(automations.POST, token, "POST", {name: `${role} manual rule`, trigger: "TASK_STATUS_CHANGED", action: "WRITE_AUDIT_EVENT", condition: "status == DONE"}), elevated ? 201 : 403, `${role} automation create`);
    const rule = await reader.automationRule.findFirst({where: {organizationId: orgs[0], name: `${role} manual rule`}});
    check(elevated ? rule?.enabled === false : rule === null, `${role} rules persist disabled or are denied`);
    await expect(await invoke(organizationRoute.PATCH, token, "PATCH", {name: `${role} organization`}), admin ? 200 : 403, `${role} organization administration`);
    await expect(await invoke(memberRole.PATCH, token, "PATCH", {role: "MANAGER"}, {memberId: memberships[3].id}), admin ? 200 : 403, `${role} member role update`);
    await db.organizationMember.update({where: {id: memberships[3].id}, data: {role: "MEMBER", status: "ACTIVE"}});
    await expect(await invoke(memberRoute.DELETE, token, "DELETE", undefined, {memberId: memberships[3].id}), admin ? 204 : 403, `${role} member deactivation`);
    check((await reader.organizationMember.findUniqueOrThrow({where: {id: memberships[3].id}})).status === (admin ? "DISABLED" : "ACTIVE"), `${role} deactivation persistence/denial`);
    await db.organizationMember.update({where: {id: memberships[3].id}, data: {status: "ACTIVE"}});
    const proposal = await expect(await invoke(simulate.POST, token, "POST", {scenario: "Remove selected task", change: {type: "task_remove", taskId: target.id}}, projectParams), elevated ? 200 : 403, `${role} simulation preview`);
    check(!!await reader.task.findUnique({where: {id: target.id}}), `${role} preview leaves task unchanged`);
    if (elevated) {
      await expect(await invoke(apply.POST, token, "POST", {change: proposal.change, snapshotToken: proposal.snapshotToken, proposalToken: proposal.proposalToken}, projectParams), admin ? 200 : 403, `${role} simulation delete permission`);
      check(!!await reader.task.findUnique({where: {id: target.id}}) === !admin, `${role} simulated deletion persistence/denial`);
    } else await expect(await invoke(apply.POST, token, "POST", {} , projectParams), 403, "MEMBER simulation Apply denied before payload processing");
    await expect(await invoke(taskRoute.DELETE, token, "DELETE", undefined, taskParams), admin ? 204 : 403, `${role} ordinary task deletion`);
    check(!!await reader.task.findUnique({where: {id: task.id}}) === !admin, `${role} ordinary deletion persistence/denial`);

    // IDOR probes use identifiers which genuinely exist in the other tenant.
    for (const [name, route, params] of [
      ["project", projectRoute.GET, {projectId: foreignProject.id}],
      ["task", taskRoute.GET, {taskId: foreignTask.id}],
      ["milestones", milestones.GET, {projectId: foreignProject.id}],
      ["dependencies", dependencies.GET, {projectId: foreignProject.id}],
      ["intelligence", intelligence.GET, {projectId: foreignProject.id}],
    ] as const) await expect(await invoke(route, token, "GET", undefined, params), 404, `${role} cross-tenant ${name} read`);
    await expect(await invoke(taskRoute.PATCH, token, "PATCH", {status: "DONE"}, {taskId: foreignTask.id}), 404, `${role} cross-tenant task write`);
    await expect(await invoke(notificationRoute.PATCH, token, "PATCH", {read: true}, {notificationId: foreignNotification.id}), 404, `${role} cross-tenant notification write`);
    const notice = await db.notification.create({data: {organizationId: orgs[0], recipientUserId: actors[i].id, title: "Private notice", body: "Visible to recipient", type: "test", href: "/", priority: "MEDIUM"}});
    await expect(await invoke(notificationRoute.PATCH, token, "PATCH", {read: true}, {notificationId: notice.id}), 200, `${role} own notification read state`);
    await expect(await invoke(notificationRoute.PATCH, tokens[3], "PATCH", {read: true}, {notificationId: notice.id}), 403, `${role} notice ownership enforced within tenant`);
    const notificationList = await expect(await invoke(notifications.GET, token), 200, `${role} notification list`);
    check(!JSON.stringify(notificationList).includes("FOREIGN_NOTICE_SENTINEL"), `${role} notification list tenant-scoped`);
    await expect(await invoke(projectRoute.DELETE, token, "DELETE", undefined, projectParams), admin ? 204 : 403, `${role} project deletion`);
  }
  // Reference validation and SQL composite constraints are distinct boundaries.
  const localProject = await db.project.create({data: {organizationId: orgs[0], createdByUserId: actors[0].id, name: "Reference tests"}});
  for (const field of [{milestoneId: foreignMilestone.id}, {parentTaskId: foreignTask.id}, {assignedToUserId: actors[4].id}]) {
    await expect(await invoke(tasks.POST, tokens[0], "POST", {title: "Invalid reference", ...field}, {projectId: localProject.id}), 422, `Cross-tenant task reference ${Object.keys(field)[0]}`);
  }
  check(await reader.task.count({where: {projectId: localProject.id}}) === 0, "Invalid references create no partial tasks");
  await expect(await invoke(automationRoute.PATCH, tokens[0], "PATCH", {name: "No overwrite"}, {ruleId: foreignRule.id}), 404, "Cross-tenant automation mutation denied");
  await expect(await invoke(memberRole.PATCH, tokens[0], "PATCH", {role: "MEMBER"}, {memberId: memberships[4].id}), 404, "Cross-tenant membership mutation denied");
  for (const data of [
    {organizationId: orgs[0], projectId: foreignProject.id},
    {organizationId: orgs[0], projectId: localProject.id, milestoneId: foreignMilestone.id},
    {organizationId: orgs[0], projectId: localProject.id, parentTaskId: foreignTask.id},
  ]) {
    let rejected = false;
    try { await db.task.create({data: {...data, title: "Must reject", createdByUserId: actors[0].id}}); } catch (e) { rejected = (e as {code?:string}).code === "P2003"; }
    check(rejected, "Composite foreign key rejects cross-tenant relationship");
  }
  const rollbackTask = await db.task.create({data: {organizationId: orgs[0], projectId: localProject.id, title: "Rollback", createdByUserId: actors[0].id}});
  let rolledBack = false;
  try { await db.$transaction(async tx => {
    await tx.task.update({where: {id: rollbackTask.id}, data: {status: "DONE"}});
    await tx.activityLog.create({data: {organizationId: orgs[0], actorUserId: actors[0].id, action: "test.rollback", entityType: "task", entityId: rollbackTask.id}});
    await tx.taskDependency.create({data: {organizationId: orgs[0], sourceTaskId: rollbackTask.id, targetTaskId: foreignTask.id, type: "BLOCKS", createdByUserId: actors[0].id}});
  }); } catch (e) { rolledBack = (e as {code?:string}).code === "P2003"; }
  check(rolledBack && (await reader.task.findUniqueOrThrow({where: {id: rollbackTask.id}})).status === "TODO", "Relationship failure rolls back prior task mutation");
  check(await reader.activityLog.count({where: {entityId: rollbackTask.id}}) === 0, "Relationship failure rolls back prior audit insert");
  check((await reader.task.findUniqueOrThrow({where: {id: foreignTask.id}})).status === "TODO", "Cross-tenant probes leave foreign records unchanged");
  await expect(await invoke(projects.GET, "malformed.session.token"), 401, "Malformed session rejected before tenant read");
  console.log(`INTEGRATED POSTGRES: ${checks} checks passed`);
}
main().finally(async () => {
  for (const id of orgs) await db.organization.delete({where: {id}});
  for (const id of users) await db.user.delete({where: {id}});
  await reader.$disconnect(); await db.$disconnect();
}).catch(error => { console.error(error); process.exitCode = 1; });
