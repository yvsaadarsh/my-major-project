import type { Prisma } from "@/generated/prisma/client";
import { canonical, computeSnapshotToken, type SnapshotTokenInput } from "@/lib/domain/simulation/snapshot-token";
import { loadProjectIntelligenceSnapshot, type ProjectIntelligenceSnapshot } from "./project-snapshot";

/** Canonical persisted inputs actually used by health, graph analysis or the
 * manager's review. Descriptions, updatedAt and unrelated audit metadata are
 * excluded. The clock is fixed by the signed proposal, not hashed as live time. */
export function tokenInputFromSnapshot(snapshot: ProjectIntelligenceSnapshot, validationContext?: unknown): SnapshotTokenInput {
  const { project, tasks, milestones, scopedDependencies, externalTasks, scheduleChanges } = snapshot;
  const sorted = (rows: readonly unknown[]) => [...rows].sort((a, b) => canonical(a).localeCompare(canonical(b)));
  return {
    project: { id: project.id, status: project.status },
    tasks: tasks.map(t => ({ id: t.id, status: t.status, priority: t.priority, dueDate: t.dueDate, completedAt: t.completedAt, assignedToUserId: t.assignedToUserId })),
    milestones,
    dependencies: scopedDependencies,
    reviewInputs: {
      project: { name: project.name, startDate: project.startDate, endDate: project.endDate, createdAt: project.createdAt },
      tasks: sorted(tasks.map(t => ({ id: t.id, title: t.title, createdAt: t.createdAt, parentTaskId: t.parentTaskId, milestoneId: t.milestoneId }))),
      externalTasks: sorted(externalTasks),
      scheduleChanges: sorted(scheduleChanges),
      activityTruncated: snapshot.activityTruncated,
      validationContext,
    },
  };
}
export function snapshotTokenFromSnapshot(snapshot: ProjectIntelligenceSnapshot, validationContext?: unknown) {
  return computeSnapshotToken(tokenInputFromSnapshot(snapshot, validationContext));
}
export async function readTokenInput(client: Prisma.TransactionClient, organizationId: string, projectId: string, now = new Date()) {
  return tokenInputFromSnapshot(await loadProjectIntelligenceSnapshot(organizationId, projectId, now, client));
}
export async function readSnapshotToken(client: Prisma.TransactionClient, organizationId: string, projectId: string, now = new Date()) {
  return computeSnapshotToken(await readTokenInput(client, organizationId, projectId, now));
}
