import type { Prisma } from "@/generated/prisma/client";
import { ApiError } from "@/lib/api/http";
import { validateDependencyAddition } from "@/lib/dependencies/validation";
import { loadProjectIntelligenceSnapshot } from "@/lib/intelligence/project-snapshot";
import { snapshotTokenFromSnapshot } from "@/lib/intelligence/snapshot-token";
import type { SimulationChange } from "@/lib/validators";

/** Reads the exact analysis and change-validation inputs. Safe in a read-only
 * repeatable-read preview or in the Apply serializable transaction. */
export async function readReview(client: Prisma.TransactionClient, organizationId: string, projectId: string, change: SimulationChange, now: Date) {
  const snapshot = await loadProjectIntelligenceSnapshot(organizationId, projectId, now, client);
  const assigneeId = (change.type === "task_add" || change.type === "task_reassign") ? change.assignedToUserId : null;
  const assignee = assigneeId ? await client.organizationMember.findFirst({ where: { organizationId, userId: assigneeId }, select: { userId: true, status: true } }) : null;
  const milestone = change.type === "task_add" && change.milestoneId ? await client.milestone.findFirst({ where: { organizationId, id: change.milestoneId }, select: { id: true, projectId: true } }) : null;
  const endpoints = change.type === "dependency_add" ? await client.task.findMany({
    where: { organizationId, id: { in: [change.sourceTaskId, change.targetTaskId] } },
    select: { id: true, title: true, status: true, priority: true, dueDate: true, assignedToUserId: true, projectId: true, project: { select: { id: true, name: true } } },
  }) : [];
  // Prospective external endpoints must be available to preview, even before
  // the new edge exists. Health still uses only the selected project's tasks.
  for (const task of endpoints) if (task.projectId !== projectId && !snapshot.externalTasks.some(t => t.id === task.id)) snapshot.externalTasks.push(task);
  const graph = change.type === "dependency_add" ? await client.taskDependency.findMany({ where: { organizationId }, select: { id: true, sourceTaskId: true, targetTaskId: true, type: true } }) : [];
  // Only the connected component can affect the proposed edge's cycle validity.
  const connected = new Set(endpoints.map(t => t.id));
  let grew = true;
  while (grew) {
    grew = false;
    for (const edge of graph) {
      if (connected.has(edge.sourceTaskId) || connected.has(edge.targetTaskId)) {
        for (const id of [edge.sourceTaskId, edge.targetTaskId]) if (!connected.has(id)) { connected.add(id); grew = true; }
      }
    }
  }
  const rules = change.type === "task_status" ? await client.automationRule.findMany({ where: { organizationId, enabled: true, trigger: "TASK_STATUS_CHANGED" }, select: { id: true, trigger: true, action: true, condition: true }, orderBy: { id: "asc" } }) : [];
  const runs = change.type === "task_status" && rules.length ? await client.automationRun.findMany({ where: { organizationId, ruleId: { in: rules.map(r => r.id) }, dedupeKey: `task_status:${change.taskId}:${change.status}` }, select: { ruleId: true, dedupeKey: true }, orderBy: { ruleId: "asc" } }) : [];
  const managers = rules.some(r => r.action === "NOTIFY_MANAGER") ? await client.organizationMember.findMany({ where: { organizationId, status: "ACTIVE", role: { in: ["ADMIN", "MANAGER"] } }, select: { userId: true }, orderBy: { userId: "asc" } }) : [];
  const preferences = managers.length ? await client.notificationPreference.findMany({ where: { organizationId, userId: { in: managers.map(m => m.userId) } }, select: { userId: true, inAppEnabled: true, mutedTypes: true }, orderBy: { userId: "asc" } }) : [];
  const unread = managers.length && change.type === "task_status" ? await client.notification.findMany({ where: { organizationId, recipientUserId: { in: managers.map(m => m.userId) }, dedupeKey: `task_status:${change.taskId}:${change.status}`, readAt: null }, select: { recipientUserId: true }, orderBy: { recipientUserId: "asc" } }) : [];
  const notificationContext = managers.map(m => {
    const preference = preferences.find(p => p.userId === m.userId);
    return { userId: m.userId, enabled: preference?.inAppEnabled ?? true, muted: preference?.mutedTypes.includes("task.status_changed") ?? false, duplicateUnread: unread.some(n => n.recipientUserId === m.userId) };
  });
  const statusAutomations = { rules, runs };
  const validationContext = { notificationContext, statusAutomations, assignee, milestone, endpoints: [...endpoints].sort((a, b) => a.id.localeCompare(b.id)), graph: graph.filter(e => connected.has(e.sourceTaskId)).sort((a, b) => a.id.localeCompare(b.id)) };
  return { snapshot: { ...snapshot, statusAutomations }, token: snapshotTokenFromSnapshot(snapshot, validationContext), assignee, milestone };
}
export async function validateReview(client: Prisma.TransactionClient, organizationId: string, projectId: string, change: SimulationChange, review: Awaited<ReturnType<typeof readReview>>) {
  const { snapshot, assignee, milestone } = review;
  const fail = (status: number, code: string, message: string): never => { throw new ApiError(status, code, message); };
  const noOp = () => fail(409, "simulation_noop", "This change does not change the current state.");
  if ("taskId" in change) {
    const task = snapshot.tasks.find(t => t.id === change.taskId);
    if (!task) fail(404, "task_not_found", "Task not found in this project.");
    if (change.type === "task_status" && task!.status === change.status) noOp();
    if (change.type === "task_reassign" && task!.assignedToUserId === change.assignedToUserId) noOp();
    if (change.type === "task_due_date" && (task!.dueDate?.getTime() ?? null) === (change.dueDate ? new Date(change.dueDate).getTime() : null)) noOp();
  }
  if ((change.type === "task_add" || change.type === "task_reassign") && change.assignedToUserId && assignee?.status !== "ACTIVE") fail(422, "invalid_member", "The selected user is not an active member of this organization.");
  if (change.type === "task_add" && change.milestoneId && milestone?.projectId !== projectId) fail(422, "invalid_milestone", "The milestone must belong to this project and organization.");
  if (change.type === "milestone_date") {
    const target = snapshot.milestones.find(m => m.id === change.milestoneId);
    if (!target) fail(404, "milestone_not_found", "Milestone not found in this project.");
    if (target!.dueDate.getTime() === new Date(change.dueDate).getTime()) noOp();
  }
  if (change.type === "dependency_add") await validateDependencyAddition(client, organizationId, projectId, { ...change, type: change.depType });
  if (change.type === "dependency_remove" && !snapshot.scopedDependencies.some(e => e.id === change.dependencyId)) fail(404, "dependency_not_found", "Dependency not found in this project.");
}
