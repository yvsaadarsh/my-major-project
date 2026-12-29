import { test, expect } from "@playwright/test";

import { apiFetch, storageStatePath } from "./fixtures";

/** Real browser simulation with Gemini disabled. Deterministic preview and
 * signed Apply are required to work; no provider-dependent skips are permitted. */
test.use({ storageState: storageStatePath("ADMIN") });

async function firstProjectId(page: import("@playwright/test").Page): Promise<string> {
  const projects = await apiFetch(page, "GET", "/api/v1/projects");
  const id = (projects.json as { projects?: Array<{ id: string }> })?.projects?.[0]?.id;
  expect(id, "a seeded project exists").toBeTruthy();
  return id as string;
}

test("simulation workspace renders with its expected controls [no AI needed]", async ({ page }) => {
  await page.goto("/automations");
  const projectId = await firstProjectId(page);

  await page.goto(`/intelligence/${projectId}`);
  await expect(page.getByRole("heading", { name: "What-If Simulation" })).toBeVisible();
  await expect(page.locator("textarea").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Run simulation" })).toBeVisible();
  // The change-type select offers all eight supported change types.
  const changeType = page.getByRole("combobox", {name:"Change type", exact:true});
  await expect(changeType).toBeVisible();
  for (const label of [
    "Change task status",
    "Reassign task",
    "Change task due date",
    "Add new task",
    "Remove task",
    "Change milestone date",
    "Add dependency",
    "Remove dependency",
  ]) {
    await expect(changeType.locator("option", { hasText: label })).toHaveCount(1);
  }
});

async function simulationFixture(page: import("@playwright/test").Page) {
  await page.goto("/projects");
  const project = await apiFetch(page, "POST", "/api/v1/projects", {name: `Browser simulation ${Date.now()}`});
  expect(project.status).toBe(201);
  const projectId = (project.json as {project: {id: string}}).project.id;
  const task = await apiFetch(page, "POST", `/api/v1/projects/${projectId}/tasks`, {title: "Browser simulation task", status: "TODO", priority: "MEDIUM"});
  expect(task.status).toBe(201);
  return {projectId, taskId: (task.json as {task: {id: string}}).task.id};
}

async function previewInBrowser(page: import("@playwright/test").Page, projectId: string, taskId: string) {
  await page.goto(`/intelligence/${projectId}`);
  await expect(page.getByRole("heading", {name: "What-If Simulation"})).toBeVisible();
  await page.locator("textarea").first().fill("Mark this task as done");
  await expect(page.getByRole("combobox", {name:"Task",exact:true}).locator("option",{hasText:"Browser simulation task"})).toHaveCount(1);
  await page.getByRole("combobox",{name:"Task",exact:true}).selectOption(taskId);
  await page.getByRole("combobox",{name:"New status",exact:true}).selectOption("DONE");
  const result = page.waitForResponse(r => r.url().endsWith(`/projects/${projectId}/simulate`) && r.request().method() === "POST");
  await page.getByRole("button", {name: "Run simulation"}).click();
  const response = await result;
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.aiProvenance).toEqual({interpretation: "fallback", narration: "fallback"});
  await expect(page.getByText("Change to apply", {exact: true})).toBeVisible();
  await expect(page.getByText("Deterministic summary — AI narration unavailable", {exact: true})).toBeVisible();
  return body;
}

test("browser preview is read-only, signed Apply persists, and replay is rejected", async ({page}) => {
  // Fixture creation is API-only; preview/review/Apply are actual UI actions.
  const {projectId, taskId} = await simulationFixture(page);
  const before = await apiFetch(page, "GET", `/api/v1/tasks/${taskId}`);
  const activityBefore = await apiFetch(page, "GET", `/api/v1/tasks/${taskId}/activity`);
  const proposal = await previewInBrowser(page, projectId, taskId);
  expect((await apiFetch(page, "GET", `/api/v1/tasks/${taskId}`)).json).toEqual(before.json);
  expect((await apiFetch(page, "GET", `/api/v1/tasks/${taskId}/activity`)).json).toEqual(activityBefore.json);
  const applied = page.waitForResponse(r => r.url().endsWith(`/projects/${projectId}/apply`) && r.request().method() === "POST");
  await page.getByRole("button", {name: "Apply change", exact: true}).click();
  expect((await applied).status()).toBe(200);
  await expect(page.getByText("Change to apply", {exact: true})).toHaveCount(0);
  await page.reload();
  const after = await apiFetch(page, "GET", `/api/v1/tasks/${taskId}`);
  expect((after.json as {task: {status: string}}).task.status).toBe("DONE");
  const replay = await apiFetch(page, "POST", `/api/v1/intelligence/projects/${projectId}/apply`, {change: proposal.change, snapshotToken: proposal.snapshotToken, proposalToken: proposal.proposalToken});
  expect(replay.status).toBe(409);
  expect((replay.json as {error: {code: string}}).error.code).toBe("proposal_consumed");
});

test("browser Apply reports a stale reviewed proposal without writing the proposed status", async ({page}) => {
  const {projectId, taskId} = await simulationFixture(page);
  await previewInBrowser(page, projectId, taskId);
  // An independent ordinary API write invalidates what the open UI reviewed.
  expect((await apiFetch(page, "PATCH", `/api/v1/tasks/${taskId}`, {priority: "HIGH"})).status).toBe(200);
  const rejected = page.waitForResponse(r => r.url().endsWith(`/projects/${projectId}/apply`) && r.request().method() === "POST");
  await page.getByRole("button", {name: "Apply change", exact: true}).click();
  expect((await rejected).status()).toBe(409);
  await expect(page.getByText("Snapshot is stale", {exact: true})).toBeVisible();
  await expect(page.getByRole("button", {name: "Apply change", exact: true})).toHaveCount(0);
  await expect(page.getByRole("button", {name: "Re-run simulation", exact: true})).toBeVisible();
  const persisted = await apiFetch(page, "GET", `/api/v1/tasks/${taskId}`);
  expect((persisted.json as {task: {status: string; priority: string}}).task).toMatchObject({status: "TODO", priority: "HIGH"});
});
