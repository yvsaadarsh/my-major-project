import { NextRequest } from "next/server";

import { json, parseJson } from "@/lib/api/http";
import { withTenantGuard } from "@/lib/api/tenant-guard";
import type { RouteContext } from "@/lib/api/tenant-guard";
import { prisma } from "@/lib/db";
import { Permission } from "@/lib/rbac";
import { requireProjectForTenant } from "@/lib/tenant/queries";
import { dependencyCreateSchema } from "@/lib/validators";
import { lockDependencyGraph, validateDependencyAddition } from "@/lib/dependencies/validation";

type Params = {
  projectId: string;
};

/**
 * Edges relevant to a project.
 *
 * Since dependencies became tenant-scoped rather than project-scoped, "this
 * project's dependencies" means an edge with EITHER endpoint in the project.
 * Filtering on one side only would hide inbound constraints from other projects
 * — the precise blindness cross-project dependencies were added to remove.
 */
const relevantToProject = (organizationId: string, projectId: string) => ({
  organizationId,
  OR: [{ sourceTask: { projectId } }, { targetTask: { projectId } }],
});

/** Both endpoints, with their project, so the UI can label crossings. */
const EDGE_SELECT = {
  id: true,
  type: true,
  createdAt: true,
  sourceTask: {
    select: {
      id: true,
      title: true,
      status: true,
      projectId: true,
      project: { select: { id: true, name: true } },
    },
  },
  targetTask: {
    select: {
      id: true,
      title: true,
      status: true,
      projectId: true,
      project: { select: { id: true, name: true } },
    },
  },
} as const;

export const GET = withTenantGuard<Params>(
  Permission.TasksRead,
  async (_request, tenant, context: RouteContext<Params>) => {
    const { projectId } = await context.params;

    await requireProjectForTenant(tenant.tenantId, projectId);

    const rows = await prisma.taskDependency.findMany({
      where: relevantToProject(tenant.tenantId, projectId),
      orderBy: { createdAt: "desc" },
      select: EDGE_SELECT,
    });

    // Classify each edge relative to *this* project, so the UI can distinguish
    // "we are blocking someone else" from "someone else is blocking us" — the
    // two need different actions from the viewer.
    const dependencies = rows.map((row) => {
      const sourceInside = row.sourceTask.projectId === projectId;
      const targetInside = row.targetTask.projectId === projectId;

      return {
        ...row,
        crossProject: !sourceInside || !targetInside,
        direction: sourceInside && targetInside ? "internal" : sourceInside ? "outbound" : "inbound",
      };
    });

    return json({
      dependencies,
      summary: {
        inbound: dependencies.filter((d) => d.direction === "inbound").length,
        internal: dependencies.filter((d) => d.direction === "internal").length,
        outbound: dependencies.filter((d) => d.direction === "outbound").length,
        total: dependencies.length,
      },
    });
  },
);

export const POST = withTenantGuard<Params>(
  Permission.TasksUpdate,
  async (request: NextRequest, tenant, context: RouteContext<Params>) => {
    const { projectId } = await context.params;
    const input = await parseJson(request, dependencyCreateSchema);

    await requireProjectForTenant(tenant.tenantId, projectId);

    const dependency = await prisma.$transaction(async (tx) => {
      await lockDependencyGraph(tx, tenant.tenantId);
      await validateDependencyAddition(tx, tenant.tenantId, projectId, input);
      const created = await tx.taskDependency.create({
        data: {
          createdByUserId: tenant.user.id,
          organizationId: tenant.tenantId,
          sourceTaskId: input.sourceTaskId,
          targetTaskId: input.targetTaskId,
          type: input.type,
        },
        select: EDGE_SELECT,
      });

      await tx.activityLog.create({
        data: {
          action: "dependency.created",
          actorUserId: tenant.user.id,
          entityId: created.id,
          entityType: "dependency",
          metadata: {
            // The project the edit was made from, plus both endpoints' projects,
            // so a cross-project link is legible in the audit trail without
            // re-querying the tasks.
            crossProject: created.sourceTask.projectId !== created.targetTask.projectId,
            editedFromProjectId: projectId,
            sourceProjectId: created.sourceTask.projectId,
            sourceTaskId: input.sourceTaskId,
            targetProjectId: created.targetTask.projectId,
            targetTaskId: input.targetTaskId,
            type: created.type,
          },
          organizationId: tenant.tenantId,
        },
      });

      return created;
    });

    return json(
      {
        dependency: {
          ...dependency,
          crossProject: dependency.sourceTask.projectId !== dependency.targetTask.projectId,
        },
      },
      201,
    );
  },
);
