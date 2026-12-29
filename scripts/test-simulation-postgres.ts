import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client";
import { NextRequest } from "next/server";
import { withSession } from "./integration/request-context";
import type { SimulationChange } from "../src/lib/validators";

const url = new URL(process.env.DATABASE_URL ?? "http://missing");
assert.ok(["127.0.0.1", "localhost"].includes(url.hostname));
assert.match(url.pathname, /^\/projectos_phase3_disposable_[a-z0-9_]+$/);
assert.equal(process.env.PHASE3_DISPOSABLE_DB, url.pathname.slice(1));
process.env.SESSION_SECRET = randomBytes(48).toString("hex");
process.env.GEMINI_API_KEY = "";
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
const other = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
let before: (model: string, operation: string, args: unknown) => Promise<void> = async () => {};
(globalThis as unknown as { prisma: unknown }).prisma = db.$extends({ query: { $allModels: { async $allOperations({ model, operation, args, query }) {
  await before(model, operation, args); return query(args);
} } } });
const request = (body: unknown, method = "POST") => new NextRequest("http://localhost/api/test", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const params = (projectId: string) => ({ params: Promise.resolve({ projectId }) });
const orgs: string[] = [], users: string[] = [];
let checks = 0;
function check(value: unknown, label: string) { assert.ok(value, label); checks++; console.log(`PASS ${label}`); }
function gate(n: number) {
  let count = 0, resolve!: () => void;
  const done = new Promise<void>(r => { resolve = r; });
  return async () => { if (++count === n) resolve(); await Promise.race([done, new Promise<void>((_, reject) => { const timer = setTimeout(() => reject(new Error("barrier timeout")), 15000); timer.unref(); void done.then(() => clearTimeout(timer)); })]); };
}
async function main() {
  const identity = await db.$queryRaw<Array<{ name: string; pid: number }>>`SELECT current_database() AS name, pg_backend_pid() AS pid`;
  assert.equal(identity[0].name, process.env.PHASE3_DISPOSABLE_DB);
  const second = await other.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
  check(identity[0].pid !== second[0].pid, "Independent PostgreSQL connections verified");
  console.log(`Disposable database: ${identity[0].name}; host: ${url.hostname}; port: ${url.port}`);
  const { createSessionToken } = await import("../src/lib/auth/session");
  const { POST: simulate } = await import("../src/app/api/v1/intelligence/projects/[projectId]/simulate/route");
  const { POST: apply } = await import("../src/app/api/v1/intelligence/projects/[projectId]/apply/route");
  const { POST: createDependency } = await import("../src/app/api/v1/projects/[projectId]/dependencies/route");
  const { PATCH: updateTask } = await import("../src/app/api/v1/tasks/[taskId]/route");
  const { loadProjectIntelligenceSnapshot } = await import("../src/lib/intelligence/project-snapshot");
  const { signProposal } = await import("../src/lib/simulation/proposal");
  async function fixture() {
    const user = await db.user.create({ data: { name: "Simulation fixture", email: `${randomUUID()}@example.test`, passwordHash: "unused-fixture" } }); users.push(user.id);
    const org = await db.organization.create({ data: { name: "Simulation isolated", slug: randomUUID(), createdByUserId: user.id } }); orgs.push(org.id);
    await db.organizationMember.create({ data: { organizationId: org.id, userId: user.id, role: "ADMIN" } });
    const project = await db.project.create({ data: { organizationId: org.id, name: "Reviewed", createdByUserId: user.id, startDate: new Date(Date.now() - 40 * 86400000), endDate: new Date(Date.now() + 10 * 86400000) } });
    const sibling = await db.project.create({ data: { organizationId: org.id, name: "Sibling", createdByUserId: user.id } });
    const milestone = await db.milestone.create({ data: { organizationId: org.id, projectId: project.id, name: "Release", dueDate: new Date(Date.now() + 5 * 86400000), createdByUserId: user.id } });
    const tasks = [];
    for (let i = 0; i < 4; i++) tasks.push(await db.task.create({ data: { organizationId: org.id, projectId: i < 2 ? project.id : sibling.id, title: `Task ${i}`, status: "TODO", dueDate: new Date(Date.now() + 86400000), milestoneId: i < 2 ? milestone.id : null, createdByUserId: user.id } }));
    const token = await createSessionToken({ userId: user.id, activeOrganizationId: org.id, sessionEpoch: 0 });
    return { user, org, project, sibling, milestone, tasks, token };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  type Proposal = { change: SimulationChange; snapshotToken: string; proposalToken: string; reviewedAt: string; diff: { modified: { score: number; band: string } }; aiProvenance: { interpretation: string; narration: string } };
  async function preview(f: Fixture, change: unknown): Promise<Proposal> {
    const response = await withSession(f.token, () => simulate(request({ scenario: "Deterministic fixture", change }), params(f.project.id)));
    assert.equal(response.status, 200, `preview failed: ${await response.clone().text()}`);
    const body = await response.json(); assert.equal(body.status, "simulated"); return body;
  }
  const execute = (f: Fixture, p: Proposal) => withSession(f.token, () => apply(request({ change: p.change, snapshotToken: p.snapshotToken, proposalToken: p.proposalToken }), params(f.project.id)));
  const statusChange = (f: Fixture) => ({ type: "task_status", taskId: f.tasks[0].id, status: "DONE" });
  async function persisted(f: Fixture) {
    return JSON.stringify(await Promise.all([
      db.task.findMany({ where: { organizationId: f.org.id }, orderBy: { id: "asc" } }),
      db.milestone.findMany({ where: { organizationId: f.org.id }, orderBy: { id: "asc" } }),
      db.taskDependency.findMany({ where: { organizationId: f.org.id }, orderBy: { id: "asc" } }),
      db.activityLog.findMany({ where: { organizationId: f.org.id }, orderBy: { id: "asc" } }),
    ]));
  }
  async function parity(f: Fixture, p: Proposal) {
    const after = await loadProjectIntelligenceSnapshot(f.org.id, f.project.id, new Date(p.reviewedAt));
    check(after.health.score === p.diff.modified.score && after.health.band === p.diff.modified.band, "Preview health equals persisted analysis at reviewed time");
  }

  for (const kind of ["task_status", "task_reassign", "task_due_date", "task_add", "task_remove", "milestone_date", "dependency_add", "dependency_remove"] as const) {
    const f = await fixture();
    const edge = kind === "dependency_remove" ? await db.taskDependency.create({ data: { organizationId: f.org.id, sourceTaskId: f.tasks[0].id, targetTaskId: f.tasks[1].id, type: "BLOCKS", createdByUserId: f.user.id } }) : null;
    const change = kind === "task_status" ? statusChange(f)
      : kind === "task_reassign" ? { type: kind, taskId: f.tasks[0].id, assignedToUserId: f.user.id }
      : kind === "task_due_date" ? { type: kind, taskId: f.tasks[0].id, dueDate: new Date(Date.now() + 8 * 86400000).toISOString() }
      : kind === "task_add" ? { type: kind, title: "New completed task", status: "DONE" }
      : kind === "task_remove" ? { type: kind, taskId: f.tasks[0].id }
      : kind === "milestone_date" ? { type: kind, milestoneId: f.milestone.id, dueDate: new Date(Date.now() - 86400000).toISOString() }
      : kind === "dependency_add" ? { type: kind, sourceTaskId: f.tasks[0].id, targetTaskId: f.tasks[1].id, depType: "BLOCKS" }
      : { type: kind, dependencyId: edge!.id };
    const beforeState = await persisted(f), p = await preview(f, change);
    check(await persisted(f) === beforeState, `${kind} preview makes zero persistent changes`);
    check(p.aiProvenance.interpretation === "fallback" && p.aiProvenance.narration === "fallback", "No Gemini request; fallback explicitly labelled");
    check((await execute(f, p)).status === 200, `${kind} Apply succeeds`);
    await parity(f, p);
    const after = await persisted(f);
    check((await execute(f, p)).status === 409 && await persisted(f) === after, `${kind} repeated Apply rejected without writes`);
    check(await db.activityLog.count({ where: { organizationId: f.org.id, action: "project.simulation_applied" } }) === 1, "Exactly one consumption audit");
  }
  for (const status of ["TODO", "IN_PROGRESS", "DONE"] as const) {
    const f = await fixture(), p = await preview(f, { type: "task_add", title: "Completion invariant", status });
    check((await execute(f, p)).status === 200, `Create ${status}`);
    const task = await db.task.findFirstOrThrow({ where: { organizationId: f.org.id, title: "Completion invariant" } });
    check(task.status === status && (status === "DONE" ? task.completedAt?.toISOString() === p.reviewedAt : task.completedAt === null), `${status} completion timestamp invariant`);
    await parity(f, p);
  }
  // Every relevant persisted input must invalidate a reviewed proposal.
  const mutations: Array<[string, (f: Fixture) => Promise<unknown>]> = [
    ["task status", f => other.task.update({ where: { id: f.tasks[1].id }, data: { status: "BLOCKED" } })],
    ["task priority", f => other.task.update({ where: { id: f.tasks[1].id }, data: { priority: "URGENT" } })],
    ["task date", f => other.task.update({ where: { id: f.tasks[1].id }, data: { dueDate: new Date(0) } })],
    ["completion timestamp", f => other.task.update({ where: { id: f.tasks[1].id }, data: { completedAt: new Date() } })],
    ["project start", f => other.project.update({ where: { id: f.project.id }, data: { startDate: new Date(0) } })],
    ["project deadline", f => other.project.update({ where: { id: f.project.id }, data: { endDate: new Date(0) } })],
    ["milestone date", f => other.milestone.update({ where: { id: f.milestone.id }, data: { dueDate: new Date(0) } })],
    ["milestone status", f => other.milestone.update({ where: { id: f.milestone.id }, data: { status: "DONE" } })],
    ["dependency", f => other.taskDependency.create({ data: { organizationId: f.org.id, sourceTaskId: f.tasks[0].id, targetTaskId: f.tasks[1].id, createdByUserId: f.user.id } })],
    ["schedule history", f => other.activityLog.create({ data: { organizationId: f.org.id, actorUserId: f.user.id, entityType: "task", entityId: f.tasks[1].id, action: "task.updated", metadata: { fromDueDate: f.tasks[1].dueDate!.toISOString(), toDueDate: new Date(Date.now() + 9 * 86400000).toISOString() } } })],
  ];
  for (const [name, mutate] of mutations) {
    const f = await fixture(), p = await preview(f, statusChange(f)); await mutate(f); const state = await persisted(f);
    check((await execute(f, p)).status === 409 && await persisted(f) === state, `${name} invalidates proposal without writes`);
  }
  {
    const f = await fixture(); await db.taskDependency.create({ data: { organizationId: f.org.id, sourceTaskId: f.tasks[2].id, targetTaskId: f.tasks[0].id, createdByUserId: f.user.id } });
    const p = await preview(f, statusChange(f)); await other.task.update({ where: { id: f.tasks[2].id }, data: { status: "DONE" } });
    check((await execute(f, p)).status === 409, "External endpoint invalidates proposal");
  }
  {
    const f = await fixture(), p = await preview(f, statusChange(f));
    await other.task.update({ where: { id: f.tasks[0].id }, data: { description: "Unrelated prose" } });
    await other.task.update({ where: { id: f.tasks[3].id }, data: { priority: "HIGH" } });
    check((await execute(f, p)).status === 200, "Irrelevant description and unconnected sibling task do not invalidate");
  }
  // Invalid dependency scenarios are rejected before any successful preview.
  for (const test of ["self", "duplicate", "cycle", "unrelated", "cross-tenant", "wrong-remove", "cross-project"] as const) {
    const f = await fixture(); let source = f.tasks[0].id, target = f.tasks[1].id;
    let change: unknown;
    if (test === "self") target = source;
    if (test === "unrelated") { source = f.tasks[2].id; target = f.tasks[3].id; }
    if (test === "cross-project") target = f.tasks[2].id;
    if (test === "cross-tenant") target = (await fixture()).tasks[0].id;
    if (["duplicate", "cycle"].includes(test)) await db.taskDependency.create({ data: { organizationId: f.org.id, sourceTaskId: test === "cycle" ? target : source, targetTaskId: test === "cycle" ? source : target, createdByUserId: f.user.id } });
    if (test === "wrong-remove") {
      const edge = await db.taskDependency.create({ data: { organizationId: f.org.id, sourceTaskId: f.tasks[2].id, targetTaskId: f.tasks[3].id, createdByUserId: f.user.id } });
      change = { type: "dependency_remove", dependencyId: edge.id };
    } else change = { type: "dependency_add", sourceTaskId: source, targetTaskId: target, depType: "BLOCKS" };
    const state = await persisted(f);
    const response = await withSession(f.token, () => simulate(request({ scenario: "Dependency check", change }), params(f.project.id)));
    if (test === "cross-project") { check(response.status === 200, "Supported cross-project preview"); const p = await response.json(); check((await execute(f, p)).status === 200, "Supported cross-project Apply"); await parity(f, p); }
    else check(response.status === ({ self: 422, duplicate: 409, cycle: 409, unrelated: 422, "cross-tenant": 422, "wrong-remove": 404 } as const)[test] && await persisted(f) === state, `${test} dependency rejected read-only`);
  }
  {
    const f = await fixture();
    for (const change of [{ type: "task_status", taskId: f.tasks[0].id, status: "TODO" }, { type: "task_reassign", taskId: f.tasks[0].id, assignedToUserId: null }, { type: "task_due_date", taskId: f.tasks[0].id, dueDate: f.tasks[0].dueDate!.toISOString() }, { type: "milestone_date", milestoneId: f.milestone.id, dueDate: f.milestone.dueDate.toISOString() }]) {
      const response = await withSession(f.token, () => simulate(request({ scenario: "No-op", change }), params(f.project.id)));
      check(response.status === 409 && !(await response.json()).proposalToken, "No-op cannot issue a reusable proposal");
    }
    const p = await preview(f, statusChange(f));
    check((await execute(f, { ...p, change: { ...p.change, status: "BLOCKED" } as SimulationChange })).status === 409, "Alternate payload rejected");
    check((await execute(f, { ...p, proposalToken: p.proposalToken.slice(0, -4) + "abcd" })).status === 409, "Tampered signature rejected");
    const expired = signProposal({ organizationId: f.org.id, projectId: f.project.id, actorUserId: f.user.id, change: p.change, snapshotToken: p.snapshotToken, reviewedAt: new Date(Date.now() - 3600000).toISOString() });
    check((await execute(f, { ...p, proposalToken: expired })).status === 409, "Expired proposal rejected");
    check((await execute(f, p)).status === 200, "Original signed change succeeds");
    await other.task.update({ where: { id: f.tasks[0].id }, data: { status: "TODO", completedAt: null } });
    check((await execute(f, p)).status === 409, "Consumed proposal rejected after state returns to prior value");
  }
  {
    const f = await fixture(), p = await preview(f, statusChange(f)); const meet = gate(2);
    before = async (model, op, args) => { if (model === "ActivityLog" && op === "create" && (args as { data: { action: string } }).data.action === "project.simulation_applied") await meet(); };
    const results = await Promise.all([execute(f, p), execute(f, p)]); before = async () => {};
    check(results.filter(r => r.status === 200).length === 1 && results.filter(r => r.status === 409).length === 1, "Concurrent Apply: exactly one success and one 409");
    check(await db.activityLog.count({ where: { organizationId: f.org.id, action: "project.simulation_applied" } }) === 1, "Concurrent consumption persists once");
  }
  {
    const f = await fixture();
    const body = (reverse: boolean) => ({ sourceTaskId: f.tasks[reverse ? 1 : 0].id, targetTaskId: f.tasks[reverse ? 0 : 1].id, type: "BLOCKS" });
    const meet = gate(2); before = async (model, op) => { if (model === "User" && op === "findUnique") await meet(); };
    const responses = await Promise.all([false, true].map(reverse => withSession(f.token, () => createDependency(request(body(reverse)), params(f.project.id))))); before = async () => {};
    check(responses.filter(r => r.status === 201).length === 1 && responses.filter(r => r.status === 409).length === 1, "Concurrent ordinary opposite edges reject cycle");
    check(await db.taskDependency.count({ where: { organizationId: f.org.id } }) === 1, "Only one opposite edge persisted");
  }
  {
    const f = await fixture();
    const a = await preview(f, { type: "dependency_add", sourceTaskId: f.tasks[0].id, targetTaskId: f.tasks[1].id, depType: "BLOCKS" });
    const b = await preview(f, { type: "dependency_add", sourceTaskId: f.tasks[1].id, targetTaskId: f.tasks[0].id, depType: "BLOCKS" });
    const responses = await Promise.all([execute(f, a), execute(f, b)]);
    check(responses.filter(r => r.status === 200).length === 1 && responses.filter(r => r.status === 409).length === 1, "Concurrent opposite-edge proposals cannot create cycle");
  }
  {
    const f = await fixture(), p = await preview(f, statusChange(f));
    const siblingToken = await createSessionToken({ userId: f.user.id, activeOrganizationId: f.org.id });
    check((await withSession(siblingToken, () => apply(request(p), params(f.sibling.id)))).status === 409, "Signed proposal cannot move to a sibling project");
    const foreign = await fixture();
    check((await withSession(foreign.token, () => apply(request(p), params(f.project.id)))).status === 404, "Foreign tenant cannot consume proposal");
    await db.organizationMember.create({ data: { organizationId: f.org.id, userId: foreign.user.id, role: "MANAGER" } });
    const managerToken = await createSessionToken({ userId: foreign.user.id, activeOrganizationId: f.org.id });
    check((await withSession(managerToken, () => apply(request(p), params(f.project.id)))).status === 409, "Different reviewer cannot consume proposal");
    const removalResponse = await withSession(managerToken, () => simulate(request({ scenario: "Remove a task", change: { type: "task_remove", taskId: f.tasks[0].id } }), params(f.project.id)));
    assert.equal(removalResponse.status, 200);
    const removal = await removalResponse.json();
    check((await withSession(managerToken, () => apply(request(removal), params(f.project.id)))).status === 403, "Manager simulation cannot bypass ordinary task-deletion permission");
  }
  {
    const f = await fixture();
    const p = await preview(f, { type: "dependency_add", sourceTaskId: f.tasks[0].id, targetTaskId: f.tasks[1].id, depType: "BLOCKS" });
    let ready!: () => void, release!: () => void;
    const holding = new Promise<void>(resolve => { ready = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    before = async (model, op, args) => {
      if (model === "TaskDependency" && op === "create" && (args as { data: { sourceTaskId: string } }).data.sourceTaskId === f.tasks[1].id) {
        ready(); await resume;
      }
    };
    const ordinary = withSession(f.token, () => createDependency(request({ sourceTaskId: f.tasks[1].id, targetTaskId: f.tasks[0].id, type: "BLOCKS" }), params(f.project.id)));
    await holding;
    const simulated = execute(f, p);
    let waiting = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const rows = await other.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%organizations%'`;
      if (Number(rows[0].count) > 0) { waiting = true; break; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    release();
    const responses = await Promise.all([simulated, ordinary]); before = async () => {};
    check(waiting, "Independent Apply transaction demonstrably waited on ordinary edge writer");
    check(responses.filter(r => r.ok).length === 1 && responses.filter(r => r.status === 409).length === 1, `Mixed ordinary/Apply opposite-edge race is safe (statuses=${responses.map(r => r.status).join(",")}, persisted=${await db.taskDependency.count({ where: { organizationId: f.org.id } })})`);
    check(await db.taskDependency.count({ where: { organizationId: f.org.id } }) === 1, "Mixed race persists one edge");
  }
  {
    const f = await fixture(), p = await preview(f, { type: "task_reassign", taskId: f.tasks[0].id, assignedToUserId: f.user.id });
    await other.organizationMember.updateMany({ where: { organizationId: f.org.id, userId: f.user.id }, data: { status: "DISABLED" } });
    check((await execute(f, p)).status === 403, "Disabled membership cannot Apply");
  }
  {
    const f = await fixture();
    await db.activityLog.createMany({ data: Array.from({ length: 2005 }, (_, i) => ({ organizationId: f.org.id, actorUserId: f.user.id, entityType: "task", entityId: f.tasks[0].id, action: "task.updated", createdAt: new Date(Date.now() - (2006 - i) * 1000), metadata: { fromDueDate: "2026-11-01T00:00:00Z", toDueDate: "2026-11-02T00:00:00Z" } })) });
    const p = await preview(f, { type: "task_due_date", taskId: f.tasks[0].id, dueDate: "2026-12-01T00:00:00Z" });
    check((await execute(f, p)).status === 200, "History beyond old cap applies consistently"); await parity(f, p);
  }
  for (const kind of ["rule", "preference", "assignee"] as const) {
    const f = await fixture();
    const target = await fixture();
    await db.organizationMember.create({ data: { organizationId: f.org.id, userId: target.user.id, role: "MEMBER" } });
    const rule = await db.automationRule.create({ data: { organizationId: f.org.id, name: "Status notification", trigger: "TASK_STATUS_CHANGED", action: "NOTIFY_MANAGER", condition: "status == DONE", enabled: true, createdByUserId: f.user.id } });
    const p = await preview(f, kind === "assignee" ? { type: "task_reassign", taskId: f.tasks[0].id, assignedToUserId: target.user.id } : statusChange(f));
    if (kind === "rule") await other.automationRule.update({ where: { id: rule.id }, data: { enabled: false } });
    else if (kind === "preference") await other.notificationPreference.create({ data: { organizationId: f.org.id, userId: f.user.id, inAppEnabled: false } });
    else await other.organizationMember.updateMany({ where: { organizationId: f.org.id, userId: target.user.id }, data: { status: "DISABLED" } });
    check((await execute(f, p)).status === 409, `${kind} semantic change invalidates proposal`);
  }
  // Required status effects, rollback, and ordinary/simulation parity.
  for (const simulated of [false, true]) {
    const f = await fixture();
    await db.task.update({ where: { id: f.tasks[1].id }, data: { status: "DONE", completedAt: new Date() } });
    for (const action of ["UPDATE_MILESTONE_PROGRESS", "NOTIFY_MANAGER", "WRITE_AUDIT_EVENT"] as const) await db.automationRule.create({ data: { organizationId: f.org.id, name: action, trigger: "TASK_STATUS_CHANGED", action, condition: "status == DONE", enabled: true, createdByUserId: f.user.id } });
    const p = await preview(f, statusChange(f));
    const run = () => simulated ? execute(f, p) : withSession(f.token, () => updateTask(request({ status: "DONE" }, "PATCH"), { params: Promise.resolve({ taskId: f.tasks[0].id }) }));
    const beforeState = await persisted(f);
    before = async (model, op) => { if (model === "Notification" && op === "create") throw new Error("Injected notification persistence failure"); };
    const failed = await run(); before = async () => {};
    check(failed.status === 500 && await persisted(f) === beforeState, `${simulated ? "Apply" : "ordinary"} required-effect failure rolls back task, milestone and audit`);
    check(await db.automationRun.count({ where: { organizationId: f.org.id } }) === 0, "Failed transaction leaves no automation claim");
    check((await run()).status === 200, "Retry after rollback succeeds");
    check((await db.milestone.findUniqueOrThrow({ where: { id: f.milestone.id } })).status === "DONE", "Milestone completion effect persisted");
    check(await db.notification.count({ where: { organizationId: f.org.id } }) === 1, "One manager notification");
    check(await db.automationRun.count({ where: { organizationId: f.org.id } }) === 3, "Each status rule executes once");
    check(await db.activityLog.count({ where: { organizationId: f.org.id, action: "task.status_changed" } }) === 1, "One task-status activity");
    if (simulated) { await parity(f, p); check((await run()).status === 409, "Replay cannot duplicate effects"); }
    else check((await run()).status === 200, "Ordinary same-status update remains supported");
    check(await db.notification.count({ where: { organizationId: f.org.id } }) === 1, "Repeated request adds no notification");
  }
  for (const simulated of [false, true]) {
    const f = await fixture(), dueDate = new Date(Date.now() + 8 * 86400000).toISOString();
    const p = await preview(f, { type: "task_due_date", taskId: f.tasks[0].id, dueDate });
    const response = simulated ? await execute(f, p) : await withSession(f.token, () => updateTask(request({ dueDate }, "PATCH"), { params: Promise.resolve({ taskId: f.tasks[0].id }) }));
    check(response.status === 200, `${simulated ? "Apply" : "ordinary"} due-date update succeeds`);
    const after = await loadProjectIntelligenceSnapshot(f.org.id, f.project.id, new Date(p.reviewedAt));
    check(after.scheduleChanges.length === 1 && after.scheduleChanges[0].fromDueDate?.getTime() === f.tasks[0].dueDate!.getTime(), "Schedule slippage receives correct before/after history");
    if (simulated) await parity(f, p);
  }
  {
    const f = await fixture(); await db.task.update({ where: { id: f.tasks[1].id }, data: { parentTaskId: f.tasks[0].id } });
    const p = await preview(f, { type: "task_remove", taskId: f.tasks[0].id }); check((await execute(f, p)).status === 200, "Parent removal applies");
    check(await db.task.count({ where: { projectId: f.project.id } }) === 0, "Descendants cascade as previewed"); await parity(f, p);
  }
  {
    const f = await fixture(), meet = gate(2);
    before = async (model, op) => { if (model === "User" && op === "findUnique") await meet(); };
    const responses = await Promise.all([5, 9].map(days => withSession(f.token, () => updateTask(request({ dueDate: new Date(Date.now() + days * 86400000).toISOString() }, "PATCH"), { params: Promise.resolve({ taskId: f.tasks[0].id }) }))));
    before = async () => {};
    check(responses.every(r => r.status === 200), "Concurrent ordinary due-date updates both serialize successfully");
    const after = await loadProjectIntelligenceSnapshot(f.org.id, f.project.id, new Date());
    const events = after.scheduleChanges;
    check(events.length === 2 && events[0].fromDueDate?.getTime() === f.tasks[0].dueDate!.getTime() && events[1].fromDueDate?.getTime() === events[0].toDueDate?.getTime(), "Concurrent date history chains from the committed predecessor");
  }
  // Phase 4: real scheduled executor + persisted notification fallback. Only
  // the SDK client is replaced; no provider network request is possible here.
  const { runScheduledAutomations } = await import("../src/lib/automation/executor");
  const { __setClientFactoryForTests } = await import("../src/lib/ai/client");
  for (const generated of [false, true]) {
    const f = await fixture();
    const priorKey = process.env.GEMINI_API_KEY;
    let providerRequests = 0;
    const generatedText = "Reviewed has changed health; review the computed project signals.";
    __setClientFactoryForTests(() => ({ models: {
      generateContent() {
        providerRequests++;
        if (!generated) throw new Error("fake provider quota exhausted");
        return { text: generatedText, candidates: [{ finishReason: "STOP" }] };
      },
      generateContentStream() { throw new Error("Unexpected stream in notification test"); },
    } } as never));
    process.env.GEMINI_API_KEY = "dummy-fixture-key-never-sent-to-provider";
    try {
      // Two matching rules share the same narrator; both claims persist, while
      // recipient notification dedupe must still produce only one alert.
      for (let i = 0; i < 2; i++) await db.automationRule.create({ data: {
        organizationId: f.org.id, createdByUserId: f.user.id, name: `Health notification ${i}`,
        trigger: "PROJECT_HEALTH_CHANGED", action: "NOTIFY_MANAGER", condition: "", enabled: true,
      } });
      // Establish the actual executor's baseline before forcing a transition.
      await runScheduledAutomations(db, f.org.id);
      check(providerRequests === 0, "Health baseline observation does not call the provider");
      const observed = await db.project.findFirstOrThrow({ where: { id: f.project.id, organizationId: f.org.id } });
      assert.ok(observed.lastHealthBand);
      const previousBand = observed.lastHealthBand === "Healthy" ? "Critical" : "Healthy";
      await db.project.update({ where: { id: f.project.id }, data: { lastHealthBand: previousBand } });
      const summary = await runScheduledAutomations(db, f.org.id);
      const notifications = await other.notification.findMany({ where: { organizationId: f.org.id } });
      check(summary.failed === 0 && notifications.length === 1 && notifications[0].recipientUserId === f.user.id,
        `${generated ? "Generated" : "Fallback"} notification is delivered and persisted despite optional AI outcome`);
      const expectedBody = generated
        ? `AI-generated summary: ${generatedText}`
        : `Computed summary (AI unavailable): "${f.project.name}" health is now ${observed.lastHealthBand} (was ${previousBand}).`;
      check(notifications[0].body === expectedBody, `${generated ? "Generated" : "Fallback"} persisted notification has accurate source label and body`);
      check(providerRequests === 1, "Multiple notification rules share one provider request, including failures");
      check(await other.automationRun.count({ where: { organizationId: f.org.id, status: "SUCCESS" } }) === 2,
        "Both deterministic notification rule runs remain successful");
      await runScheduledAutomations(db, f.org.id);
      // Even restoring the earlier band cannot revive an already-consumed rule
      // claim for this destination band, or bill the narrator a second time.
      await db.project.update({ where: { id: f.project.id }, data: { lastHealthBand: previousBand } });
      await runScheduledAutomations(db, f.org.id);
      check(providerRequests === 1 && await other.notification.count({ where: { organizationId: f.org.id } }) === 1,
        "Scheduled replay dedupes notification and skips repeated provider requests");
    } finally {
      if (priorKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = priorKey;
      __setClientFactoryForTests(null);
    }
  }
  console.log(`SIMULATION POSTGRES: ${checks} checks passed`);
}
main().finally(async () => {
  before = async () => {};
  for (const id of orgs) await db.organization.delete({ where: { id } });
  for (const id of users) await db.user.delete({ where: { id } });
  await other.$disconnect(); await db.$disconnect();
}).catch(error => { console.error(error); process.exitCode = 1; });
