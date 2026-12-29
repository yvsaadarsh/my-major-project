/** Applies only a signed reviewed proposal. Consumption and all required
 * mutation/audit/required status-automation writes commit atomically. */
import type { Prisma } from "@/generated/prisma/client";
import type { TenantRequestContext } from "@/lib/auth/context";
import { ApiError, json, parseJson } from "@/lib/api/http";
import { withTenantGuard, type RouteContext } from "@/lib/api/tenant-guard";
import { assertPermission, Permission } from "@/lib/rbac";
import { applySimulationSchema, type SimulationChange } from "@/lib/validators";
import { requireProjectForTenant } from "@/lib/tenant/queries";
import { prisma } from "@/lib/db";
import { readReview, validateReview } from "@/lib/simulation/review";
import { verifyProposal } from "@/lib/simulation/proposal";
import { applyTaskUpdate } from "@/lib/tasks/update-task";
import { lockDependencyGraph } from "@/lib/dependencies/validation";
import { dependenciesRelevantToProject } from "@/lib/dependencies/scope";

type TxClient = Prisma.TransactionClient;
async function executeChange(tx: TxClient, change: SimulationChange, tenant: TenantRequestContext, projectId: string, now: Date) {
  const organizationId = tenant.tenantId, actorUserId = tenant.user.id;
  if (change.type === "task_status" || change.type === "task_reassign" || change.type === "task_due_date") {
    const input = change.type === "task_status" ? { status: change.status }
      : change.type === "task_reassign" ? { assignedToUserId: change.assignedToUserId }
      : { dueDate: change.dueDate };
    await applyTaskUpdate(tx, tenant, change.taskId, input, Object.keys(input), now);
    return;
  }
  let entityType = "task", entityId = projectId, action = "task.created";
  switch (change.type) {
    case "task_add": {
      const task = await tx.task.create({ data: {
        organizationId, projectId, title: change.title, status: change.status,
        priority: change.priority, dueDate: change.dueDate ? new Date(change.dueDate) : null,
        completedAt: change.status === "DONE" ? now : null, createdAt: now,
        assignedToUserId: change.assignedToUserId ?? null, milestoneId: change.milestoneId ?? null,
        createdByUserId: actorUserId,
      } });
      entityId = task.id;
      break;
    }
    case "task_remove":
      await tx.task.deleteMany({ where: { id: change.taskId, organizationId, projectId } });
      entityId = change.taskId; action = "task.deleted"; break;
    case "milestone_date":
      await tx.milestone.updateMany({ where: { id: change.milestoneId, organizationId, projectId }, data: { dueDate: new Date(change.dueDate) } });
      entityType = "milestone"; entityId = change.milestoneId; action = "milestone.updated"; break;
    case "dependency_add": {
      const edge = await tx.taskDependency.create({ data: { organizationId, sourceTaskId: change.sourceTaskId, targetTaskId: change.targetTaskId, type: change.depType, createdByUserId: actorUserId } });
      entityType = "dependency"; entityId = edge.id; action = "dependency.created"; break;
    }
    case "dependency_remove":
      await tx.taskDependency.deleteMany({ where: { id: change.dependencyId, ...dependenciesRelevantToProject(organizationId, projectId) } });
      entityType = "dependency"; entityId = change.dependencyId; action = "dependency.deleted"; break;
  }
  await tx.activityLog.create({ data: { organizationId, actorUserId, entityType, entityId, action, createdAt: now, metadata: { source: "simulation" } } });
}
const WRITE_CONFLICT_SQLSTATES = new Set(["40001", "40P01"]);
function isWriteConflict(error: unknown, depth = 0): boolean {
  if (typeof error !== "object" || error === null || depth > 4) return false;
  const e = error as { code?: unknown; originalCode?: unknown; kind?: unknown; cause?: unknown; meta?: { code?: unknown; driverAdapterError?: unknown } };
  if (e.code === "P2034") return true;
  if (typeof e.code === "string" && WRITE_CONFLICT_SQLSTATES.has(e.code)) return true;
  if (typeof e.originalCode === "string" && WRITE_CONFLICT_SQLSTATES.has(e.originalCode)) {
    return true;
  }
  if (e.kind === "TransactionWriteConflict") return true;
  // Raw SQL conflicts are wrapped as P2010 by PrismaPg. Inspect only known
  // structured causes/codes, never message substrings or every raw-query error.
  return isWriteConflict(e.cause, depth + 1) || (e.code === "P2010" && (isWriteConflict(e.meta, depth + 1) || isWriteConflict(e.meta?.driverAdapterError, depth + 1)));
}


export const POST = withTenantGuard<{ projectId: string }>(
  Permission.ProjectsApplySimulation,
  async (request, tenant, context: RouteContext<{ projectId: string }>) => {
    const { projectId } = await context.params;
    const { change, snapshotToken, proposalToken } = await parseJson(request, applySimulationSchema);
    const organizationId = tenant.tenantId, actorUserId = tenant.user.id;
    // Simulation approval is not an alternative route around task deletion RBAC.
    if (change.type === "task_remove") assertPermission(tenant.role, Permission.TasksDelete);
    await requireProjectForTenant(organizationId, projectId);
    const expected = { change, snapshotToken, organizationId, projectId, actorUserId };
    const proposal = verifyProposal(proposalToken, expected);
    const now = new Date(proposal.reviewedAt);
    try {
      const result = await prisma.$transaction(async tx => {
        // Shared with ordinary edge insertion. Combined with Serializable reads,
        // this protects cycles even when proposals come from different projects.
        if (change.type === "dependency_add" || change.type === "dependency_remove") {
          await lockDependencyGraph(tx, organizationId);
        }
        verifyProposal(proposalToken, expected);
        if (await tx.activityLog.findFirst({ where: { id: proposal.id, organizationId }, select: { id: true } })) {
          throw new ApiError(409, "proposal_consumed", "This proposal was already applied.");
        }
        const review = await readReview(tx, organizationId, projectId, change, now);
        if (review.token !== snapshotToken) throw new ApiError(409, "snapshot_stale", "The project changed. Run a new simulation.", { currentToken: review.token });
        await validateReview(tx, organizationId, projectId, change, review);
        // The existing unique primary key is the durable consumption record.
        // No preview write or schema migration is necessary. Never prune this
        // row before the signed proposal expires.
        try { await tx.activityLog.create({ data: {
          id: proposal.id, organizationId, actorUserId, entityType: "project", entityId: projectId,
          action: "project.simulation_applied", metadata: { changeType: change.type, snapshotToken, reviewedAt: proposal.reviewedAt },
        } }); } catch (error) {
          if ((error as { code?: string })?.code === "P2002") throw new ApiError(409, "proposal_consumed", "This proposal was already applied.");
          throw error;
        }
        await executeChange(tx, change, tenant, projectId, now);
        const after = await readReview(tx, organizationId, projectId, change, now);
        return { newSnapshotToken: after.token };
      }, { isolationLevel: "Serializable" });
      return json({ applied: true, changeType: change.type, newSnapshotToken: result.newSnapshotToken });
    } catch (error) {
      if (isWriteConflict(error)) return json({ error: "snapshot_stale", message: "A concurrent change conflicted. Run a new simulation." }, 409);
      if (error instanceof ApiError && error.code === "snapshot_stale") return json({ error: error.code, message: error.message, ...(error.details as { currentToken: string }) }, 409);
      throw error;
    }
  },
);
