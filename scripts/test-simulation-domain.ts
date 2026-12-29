import assert from "node:assert/strict";
import { computeSnapshotToken, type SnapshotTokenInput } from "../src/lib/domain/simulation/snapshot-token";
import { runSimulation } from "../src/lib/domain/simulation/engine";
import { analyzeProjectHealth, type IntelTask } from "../src/lib/domain/project-intelligence";
import type { ProjectIntelligenceSnapshot } from "../src/lib/intelligence/project-snapshot";
let passed = 0;
const check = (condition: unknown, label: string) => { assert.ok(condition, label); passed++; };
const when = new Date("2026-11-04T12:00:00Z");
const input: SnapshotTokenInput = { project: { id: "p", status: "ACTIVE" }, tasks: [
  { id: "b", status: "TODO", priority: "HIGH", dueDate: when, completedAt: null, assignedToUserId: null },
  { id: "a", status: "TODO", priority: "MEDIUM", dueDate: null, completedAt: null, assignedToUserId: null },
], milestones: [], dependencies: [], reviewInputs: { endDate: when, history: [] } };
const base = computeSnapshotToken(input);
check(base === computeSnapshotToken({ ...input, tasks: [...input.tasks].reverse() }), "Row ordering cannot change fingerprint");
check(base === computeSnapshotToken({ ...input, tasks: input.tasks.map(t => ({ ...t, dueDate: t.dueDate ? new Date(t.dueDate).toISOString() : null })) }), "Date transport normalization preserves fingerprint");
check(base !== computeSnapshotToken({ ...input, reviewInputs: { endDate: new Date(0), history: [] } }), "Scheduling change invalidates fingerprint");
check(base !== computeSnapshotToken({ ...input, reviewInputs: { endDate: when, history: [{ taskId: "a", from: null, to: when }] } }), "Schedule-history change invalidates fingerprint");
const tasks = input.tasks.map(t => ({ ...t, status: t.status as IntelTask["status"], priority: t.priority as IntelTask["priority"], dueDate: t.dueDate as Date | null, completedAt: null, title: t.id, createdAt: new Date("2026-10-01"), parentTaskId: t.id === "a" ? "b" : null, milestoneId: null }));
const project = { id: "p", name: "Fixture", status: "ACTIVE" as const, startDate: new Date("2026-10-01"), endDate: null };
const health = analyzeProjectHealth(project, tasks, [], [], new Set(), when);
const snapshot = { project, tasks, milestones: [], externalTasks: [], scopedDependencies: [], scheduleChanges: [], health } as unknown as ProjectIntelligenceSnapshot;
const before = JSON.stringify(snapshot);
const removed = runSimulation(snapshot, { type: "task_remove", taskId: "b" }, when);
const emptyHealth = analyzeProjectHealth(project, [], [], [], new Set(), when);
check(removed.modified.score === emptyHealth.score && removed.affectedTaskCount === 2, "Parent deletion previews descendants and empty-project health");
check(JSON.stringify(snapshot) === before, "Simulation leaves source snapshot unchanged");
const cross = { ...snapshot, externalTasks: [{ id: "outside", projectId: "q", title: "Outside", status: "TODO", priority: "MEDIUM", dueDate: null, assignedToUserId: null }] } as ProjectIntelligenceSnapshot;
const edge = runSimulation(cross, { type: "dependency_add", sourceTaskId: "outside", targetTaskId: "b", depType: "BLOCKS" }, when);
check(edge.affectedTaskCount === 2, "Cross-project endpoint is included rather than silently ignored");
const due = runSimulation(snapshot, { type: "task_due_date", taskId: "b", dueDate: "2026-11-14T12:00:00Z" }, when);
const expected = analyzeProjectHealth(project, tasks.map(t => t.id === "b" ? { ...t, dueDate: new Date("2026-11-14T12:00:00Z") } : t), [], [{ taskId: "b", fromDueDate: when, toDueDate: new Date("2026-11-14T12:00:00Z"), changedAt: when }], new Set(), when);
check(due.modified.score === expected.score, "Due-date preview includes slippage from the new history event");
console.log(`${passed} simulation domain checks passed`);
