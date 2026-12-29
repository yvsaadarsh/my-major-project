import type { Prisma } from "@/generated/prisma/client";
import { ApiError } from "@/lib/api/http";
import { wouldCreateCycle } from "@/lib/domain/dependency-risk";

/** Both endpoints must be tenant-owned, with at least one in the edited project.
 * Call under the organization lock on write paths; preview only reads. */
export async function validateDependencyAddition(
  client: Prisma.TransactionClient,
  organizationId: string,
  projectId: string,
  input: { sourceTaskId: string; targetTaskId: string; type: "BLOCKS" | "DEPENDS_ON" | "RELATED_TO" },
) {
  if (input.sourceTaskId === input.targetTaskId) throw new ApiError(422, "self_dependency", "A task cannot depend on itself.");
  const tasks = await client.task.findMany({
    where: { organizationId, id: { in: [input.sourceTaskId, input.targetTaskId] } },
    select: { id: true, projectId: true },
  });
  if (tasks.length !== 2) throw new ApiError(422, "invalid_dependency_tasks", "Both tasks must exist in this organization.");
  if (!tasks.some(t => t.projectId === projectId)) throw new ApiError(422, "dependency_outside_project", "At least one task must belong to this project.");
  const edges = await client.taskDependency.findMany({ where: { organizationId }, select: { id: true, sourceTaskId: true, targetTaskId: true, type: true } });
  if (edges.some(e => e.sourceTaskId === input.sourceTaskId && e.targetTaskId === input.targetTaskId && e.type === input.type)) {
    throw new ApiError(409, "duplicate_dependency", "This dependency already exists.");
  }
  const source = input.type === "DEPENDS_ON" ? input.targetTaskId : input.sourceTaskId;
  const target = input.type === "DEPENDS_ON" ? input.sourceTaskId : input.targetTaskId;
  if (input.type !== "RELATED_TO" && wouldCreateCycle(source, target, edges)) throw new ApiError(409, "circular_dependency", "This dependency would create a circular dependency chain.");
}

/** Serialize every dependency writer, including Read Committed ordinary routes
 * and Serializable Apply. SELECT FOR UPDATE alone is insufficient: a waiting
 * Serializable transaction retains its old snapshot if the lock row is unchanged.
 * This no-value-change UPDATE advances the row's MVCC version, forcing such a
 * waiter to abort (40001) instead of validating an obsolete graph. */
export async function lockDependencyGraph(client: Prisma.TransactionClient, organizationId: string) {
  await client.$executeRaw`UPDATE organizations SET updated_at = updated_at WHERE id = ${organizationId}`;
}
