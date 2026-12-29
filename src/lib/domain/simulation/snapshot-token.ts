/** A content digest, NOT an authorization signature or one-use token. */
import { createHash } from "node:crypto";
export type SnapshotTokenInput = {
  project: { id: string; status: string };
  tasks: ReadonlyArray<{ id: string; status: string; priority: string; dueDate: Date | string | null; completedAt: Date | string | null; assignedToUserId: string | null }>;
  milestones: ReadonlyArray<{ id: string; status: string; dueDate: Date | string | null }>;
  dependencies: ReadonlyArray<{ id: string; sourceTaskId: string; targetTaskId: string; type: string }>;
  /** Explicit additional fields consumed by the reviewed result/validation. */
  reviewInputs?: unknown;
};
export function canonical(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}
function ordered<T extends { id: string }>(rows: ReadonlyArray<T>) { return [...rows].sort((a, b) => a.id.localeCompare(b.id)); }
const date = (d: Date | string | null) => d ? new Date(d).toISOString() : null;
export function computeSnapshotToken(input: SnapshotTokenInput): string {
  return createHash("sha256").update(canonical({
    version: 2,
    project: input.project,
    tasks: ordered(input.tasks).map(t => ({ ...t, dueDate: date(t.dueDate), completedAt: date(t.completedAt) })),
    milestones: ordered(input.milestones).map(m => ({ ...m, dueDate: date(m.dueDate) })),
    dependencies: ordered(input.dependencies),
    reviewInputs: input.reviewInputs,
  })).digest("hex");
}
