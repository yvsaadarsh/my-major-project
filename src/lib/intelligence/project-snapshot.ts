/**
 * Loads everything the per-project intelligence analysis needs, in one place.
 *
 * This is the impure adapter that sits between Prisma and the pure engines in
 * `src/lib/domain/**`. It exists because two routes now need the identical
 * snapshot — the JSON endpoint and the AI narrative endpoint — and the queries
 * involved are subtle enough that a second hand-written copy would drift:
 *
 * - The dependency `where` is two-sided (`scope.ts`). Filtering one side returns
 *   a plausible-looking list that silently omits inbound cross-project
 *   constraints.
 * - Health and risk are deliberately fed **different** task sets. Health gets
 *   only this project's tasks (its signals are ratios over the project's own
 *   population); risk additionally gets the external endpoints of cross-project
 *   edges, or it under-counts what a bottleneck blocks.
 * - Activity is scoped to this project's task IDs before deriving schedule
 *   history; unrelated tenant activity cannot displace its records.
 *
 * Each of those failures produces a smaller, believable number rather than an
 * error, which is exactly why they should not be reimplemented per caller.
 *
 * Read-only: this issues SELECTs and nothing else.
 */

import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { ApiError } from "@/lib/api/http";
import {
  DEPENDENCY_SCOPE_SELECT,
  dependenciesRelevantToProject,
  flattenDependencies,
} from "@/lib/dependencies/scope";
import { analyzeDependencyRisk } from "@/lib/domain/dependency-risk";
import {
  analyzeProjectHealth,
  blockerIdsFrom,
  scheduleChangesFromActivity,
  type ScheduleChange,
} from "@/lib/domain/project-intelligence";

export type ProjectIntelligenceSnapshot = Awaited<
  ReturnType<typeof loadProjectIntelligenceSnapshot>
>;

export async function loadProjectIntelligenceSnapshot(
  organizationId: string,
  projectId: string,
  now: Date,
  client: Prisma.TransactionClient = prisma,
) {
  // 404s for another tenant's project, so a guessed id is indistinguishable
  // from a nonexistent one.
  const project = await client.project.findFirst({ where: { id: projectId, organizationId } });
  if (!project) throw new ApiError(404, "project_not_found", "Project not found.");

  const [tasks, milestones, dependencies] = await Promise.all([
    client.task.findMany({
      where: { organizationId, projectId },
      select: {
        id: true,
        title: true,
        status: true,
        priority: true,
        dueDate: true,
        completedAt: true,
        createdAt: true,
        assignedToUserId: true,
        parentTaskId: true,
        milestoneId: true,
      },
      orderBy: { createdAt: "asc" },
    }),
    client.milestone.findMany({
      where: { organizationId, projectId },
      select: { id: true, name: true, dueDate: true, status: true },
      orderBy: { dueDate: "asc" },
    }),
    // Either endpoint inside this project. An edge from another project that
    // blocks work in here is this project's problem too, and dropping it would
    // make the bottleneck list quietly wrong.
    client.taskDependency.findMany({
      where: dependenciesRelevantToProject(organizationId, projectId),
      select: DEPENDENCY_SCOPE_SELECT,
    }),
  ]);
  // Read the full project history: an arbitrary row cap makes preview/apply
  // diverge when the new event displaces an old event. All derived
  // schedule inputs (not arbitrary metadata) participate in proposal freshness.
  const activity = await client.activityLog.findMany({
    where: { organizationId, entityType: "task", entityId: { in: tasks.map(t => t.id) }, action: { in: ["task.updated", "task.status_changed"] } },
    select: { entityType: true, entityId: true, action: true, createdAt: true, metadata: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  const taskIds = new Set(tasks.map((task) => task.id));
  const openTaskIds = new Set(
    tasks.filter((task) => task.status !== "DONE").map((task) => task.id),
  );

  // The activity query is organization-wide, so drop rows for tasks outside
  // this project before deriving slippage.
  const scheduleChanges: ScheduleChange[] = scheduleChangesFromActivity(activity).filter(
    (change) => taskIds.has(change.taskId),
  );

  const scopedDependencies = flattenDependencies(dependencies);
  const blockerIds = blockerIdsFrom(scopedDependencies, openTaskIds);

  const health = analyzeProjectHealth(
    project,
    tasks,
    milestones,
    scheduleChanges,
    blockerIds,
    now,
  );

  const externalTaskIds = [
    ...new Set(
      scopedDependencies
        .flatMap((edge) => [edge.sourceTaskId, edge.targetTaskId])
        .filter((id) => !taskIds.has(id)),
    ),
  ];

  const externalTasks =
    externalTaskIds.length === 0
      ? []
      : await client.task.findMany({
          // Still tenant-scoped: an id harvested from an edge is only usable if
          // it belongs to this organization.
          where: { id: { in: externalTaskIds }, organizationId },
          select: {
            id: true,
            title: true,
            status: true,
            priority: true,
            dueDate: true,
            assignedToUserId: true,
            projectId: true,
            project: { select: { id: true, name: true } },
          },
        });

  const risk = analyzeDependencyRisk(
    [...tasks, ...externalTasks],
    scopedDependencies,
    now,
    { bottleneckLimit: 10 },
  );

  return {
    activityTruncated: false,
    blockerIds,
    externalTasks,
    health,
    milestones,
    openTaskIds,
    project,
    risk,
    scheduleChanges,
    scopedDependencies,
    taskIds,
    tasks,
  };
}
