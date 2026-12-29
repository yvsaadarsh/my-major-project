import {test, expect, type Page} from "@playwright/test";
import {ACCOUNTS, apiFetch, storageStatePath} from "./fixtures";

// These are actual browser interactions with the production-mode local server.
// API calls explicitly noted below establish fixtures or corroborate persistence.
test.use({storageState: storageStatePath("ADMIN")});

async function createProjectUi(page: Page, name: string) {
  await page.goto("/projects");
  await page.getByRole("textbox", {name: "Project name", exact: true}).fill(name);
  const response = page.waitForResponse(r => r.url().endsWith("/api/v1/projects") && r.request().method() === "POST");
  await page.getByRole("button", {name: "Create project", exact: true}).click();
  const saved = await response;
  expect(saved.status()).toBe(201);
  const {project} = await saved.json();
  await expect(page.getByRole("button", {name, exact: true})).toHaveAttribute("aria-pressed", "true");
  return project.id as string;
}

async function createTaskUi(page: Page, projectId: string, title: string) {
  await page.getByRole("textbox", {name: "Task title", exact: true}).fill(title);
  await page.getByRole("combobox", {name: "Task priority"}).selectOption("HIGH");
  const response = page.waitForResponse(r => r.url().endsWith(`/projects/${projectId}/tasks`) && r.request().method() === "POST");
  await page.getByRole("button", {name: "Add task", exact: true}).click();
  const saved = await response;
  expect(saved.status()).toBe(201);
  const taskId = (await saved.json()).task.id as string;
  await expect(page.getByRole("textbox", {name: "Task title", exact: true})).toHaveValue("");
  return taskId;
}

for (const role of ["ADMIN", "MANAGER", "MEMBER"] as const) {
  test(`${role} signs in through the browser and sees role-specific project controls`, async ({browser, baseURL}) => {
    const context = await browser.newContext({storageState: {cookies: [], origins: []}, baseURL});
    const page = await context.newPage();
    try {
      await page.goto("/");
      await page.getByRole("tab", {name: "Sign in", exact: true}).click();
      await page.locator("input[type=email]").fill(ACCOUNTS[role].email);
      await page.locator("input[type=password]").fill(ACCOUNTS[role].password);
      await page.getByRole("button", {name: "Open workspace", exact: true}).click();
      await expect(page).toHaveURL(/\/dashboard$/);
      await expect(page.getByRole("heading", {name: "Project pulse"})).toBeVisible();
      await page.goto("/projects");
      await expect(page.getByRole("heading", {name: "Create project", exact: true})).toBeVisible();
      if (role === "MEMBER") {
        await expect(page.getByRole("textbox", {name: "Project name", exact: true})).toBeDisabled();
        await expect(page.getByRole("button", {name: "Create project", exact: true})).toHaveCount(0);
      } else {
        await expect(page.getByRole("button", {name: "Create project", exact: true})).toBeEnabled();
      }
      await page.goto("/automations");
      await expect(page.getByRole("heading", {name: "Policy studio", exact: true})).toHaveCount(role === "MEMBER" ? 0 : 1);
      const me = await apiFetch(page, "GET", "/api/v1/auth/me");
      expect(me.status).toBe(200);
    } finally { await context.close(); }
  });
}

test("UI creates project/tasks, edits and completes a task, links dependencies and rejects a cycle", async ({page}, testInfo) => {
  test.setTimeout(60_000);
  const runtimeErrors: string[] = [];
  const failedRequests: string[] = [];
  const consoleErrors: string[] = [];
  page.on("pageerror", error => runtimeErrors.push(error.message));
  page.on("requestfailed", request => { if (!request.failure()?.errorText.includes("ERR_ABORTED")) failedRequests.push(`${request.method()} ${new URL(request.url()).pathname}: ${request.failure()?.errorText}`); });
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  try {
  const projectId = await createProjectUi(page, `Integrated UI ${Date.now()}`);
  const a = await createTaskUi(page, projectId, "UI dependency source");
  const b = await createTaskUi(page, projectId, "UI dependency target");
  await page.goto(`/tasks/${a}`);
  await expect(page.locator("select option").filter({hasText: "UI dependency target"})).toHaveCount(1);
  await page.getByRole("button", {name: "Edit task", exact: true}).click();
  await page.getByRole("textbox", {name: "Title", exact: true}).fill("UI source renamed");
  await page.getByRole("button", {name: "Save title"}).click();
  await expect(page.getByRole("heading", {name: "UI source renamed", exact: true, level: 1})).toBeVisible();
  const dependencies = page.locator("section").filter({has: page.getByRole("heading", {name: "Dependencies", exact: true})});
  await dependencies.locator("select").selectOption(b);
  const linked = page.waitForResponse(r => r.url().endsWith("/dependencies") && r.request().method() === "POST");
  await dependencies.getByRole("button", {name: "Link", exact: true}).click();
  expect((await linked).status()).toBe(201);
  await expect(dependencies.getByRole("link", {name: /UI dependency target/})).toBeVisible();
  await page.goto(`/tasks/${b}`);
  const reverse = page.locator("section").filter({has: page.getByRole("heading", {name: "Dependencies", exact: true})});
  await reverse.locator("select").selectOption(a);
  const cycle = page.waitForResponse(r => r.url().endsWith("/dependencies") && r.request().method() === "POST");
  await reverse.getByRole("button", {name: "Link", exact: true}).click();
  expect((await cycle).status()).toBe(409);
  await expect(page.getByText("This dependency would create a circular dependency chain.")).toBeVisible();

  // Milestone creation/association has API support but no create control in the
  // current browser UI. Exercise that endpoint and then verify UI progress.
  const milestone = await apiFetch(page, "POST", `/api/v1/projects/${projectId}/milestones`, {name: "UI progress milestone", dueDate: "2026-12-10T00:00:00.000Z"});
  expect(milestone.status).toBe(201);
  const milestoneId = (milestone.json as {milestone: {id: string}}).milestone.id;
  expect((await apiFetch(page, "PATCH", `/api/v1/tasks/${a}`, {milestoneId})).status).toBe(200);
  await page.goto(`/tasks/${a}`);
  const completed = page.waitForResponse(r => r.url().endsWith(`/tasks/${a}`) && r.request().method() === "PATCH");
  await page.getByRole("button", {name: "Mark done", exact: true}).click();
  expect((await completed).status()).toBe(200);
  await page.reload();
  const persisted = await apiFetch(page, "GET", `/api/v1/tasks/${a}`);
  expect((persisted.json as {task: {status: string; title: string}}).task).toMatchObject({status: "DONE", title: "UI source renamed"});
  await page.goto(`/projects?projectId=${projectId}`);
  await expect(page.getByText("1/1 tasks done · 100%", {exact: false})).toBeVisible();

  // Project editing has an API but no edit form. Verify both persisted data
  // and its representation after navigation; do not call this a UI edit.
  expect((await apiFetch(page, "PATCH", `/api/v1/projects/${projectId}`, {name: "Integrated project renamed"})).status).toBe(200);
  await page.reload();
  await expect(page.getByRole("button", {name: "Integrated project renamed", exact: true})).toHaveAttribute("aria-pressed", "true");
  await page.goto(`/tasks/${b}`);
  page.once("dialog", dialog => dialog.accept());
  const deleted = page.waitForResponse(r => r.url().endsWith(`/tasks/${b}`) && r.request().method() === "DELETE");
  await page.getByRole("button", {name: "Delete", exact: true}).click();
  expect((await deleted).status()).toBe(204);
  await expect(page).toHaveURL(/\/projects$/);
  expect((await apiFetch(page, "GET", `/api/v1/tasks/${b}`)).status).toBe(404);
  } finally {
    await testInfo.attach("browser-diagnostics", {body: JSON.stringify({runtimeErrors, failedRequests, consoleErrors}, null, 2), contentType: "application/json"});
  }
  expect(runtimeErrors).toEqual([]);
  expect(consoleErrors.filter(message => /hydration|uncaught|Minified React error/i.test(message))).toEqual([]);
  expect(failedRequests.filter(message => !message.includes("/_vercel/"))).toEqual([]);
});

test("AI-disabled intelligence retains computed panels and deterministic notification delivery", async ({page}) => {
  const projectId = await createProjectUi(page, `AI unavailable ${Date.now()}`);
  const taskId = await createTaskUi(page, projectId, `Overdue notification ${Date.now()}`);
  expect((await apiFetch(page, "PATCH", `/api/v1/tasks/${taskId}`, {dueDate: "2026-01-01T00:00:00.000Z"})).status).toBe(200);
  await page.goto(`/intelligence/${projectId}`);
  await expect(page.getByText("AI is not enabled for this environment.", {exact: false})).toHaveCount(2);
  await expect(page.getByRole("heading", {name: "Signal breakdown"})).toBeVisible();
  await expect(page.getByRole("heading", {name: "What-If Simulation"})).toBeVisible();
  await page.goto("/automations");
  const run = page.waitForResponse(r => r.url().endsWith("/automations/run") && r.request().method() === "POST");
  await page.getByRole("button", {name: "Run now", exact: true}).click();
  expect((await run).status()).toBe(200);
  const feed = await apiFetch(page, "GET", "/api/v1/notifications");
  const relevant = (feed.json as {notifications: {body: string; href: string}[]}).notifications.find(n => n.href === `/tasks/${taskId}`);
  expect(relevant).toBeTruthy();
  // Task-overdue notifications are always deterministic; health narration
  // fallback is separately exercised by the real PostgreSQL suite.
  expect(relevant!.body).not.toContain("AI-generated");
  await page.goto("/notifications");
  await expect(page.getByText(relevant!.body, {exact: true})).toBeVisible();
  await page.reload();
  await expect(page.getByText(relevant!.body, {exact: true})).toBeVisible();
});
