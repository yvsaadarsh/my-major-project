import { test, expect } from "@playwright/test";

import { apiFetch, storageStatePath } from "./fixtures";

/** Manual fallback and a separately labelled mocked interpretation exercise
 * the browser save/activation flow without any live provider request. */
test.use({ storageState: storageStatePath("ADMIN") });

/** Innermost rule-card div that contains both the name and a toggle button. */
function ruleCard(page: import("@playwright/test").Page, name: string) {
  return page
    .locator("div")
    .filter({ hasText: name })
    .filter({ has: page.getByRole("button", { name: /^(Enabled|Disabled)$/ }) })
    .last();
}

test("manual rule is created disabled, then explicitly activated", async ({ page }) => {
  const name = `E2E manual ${Date.now()}`;

  await page.goto("/automations");
  await expect(page.getByRole("heading", { name: "New rule" })).toBeVisible();

  // Fill the manual form, leaving "Enable immediately" UNCHECKED.
  await page.getByPlaceholder("Advance milestone on completion").fill(name);
  const enableToggle = page.getByText("Enable immediately");
  await expect(enableToggle).toBeVisible();
  // The checkbox defaults off (D-8); assert we are not enabling it.
  await page.getByRole("button", { name: "Create rule" }).click();

  // The new rule appears with a DISABLED toggle.
  const card = ruleCard(page, name);
  await expect(card).toBeVisible();
  const toggle = card.getByRole("button", { name: /^(Enabled|Disabled)$/ });
  await expect(toggle).toHaveText("Disabled");

  // Explicit activation flips it to enabled.
  await toggle.click();
  await expect(toggle).toHaveText("Enabled");
});

test("missing AI key reports unavailable while the manual form remains usable", async ({ page }) => {
  await page.goto("/automations");
  await page.getByPlaceholder(/When a task becomes overdue/i).fill("Notify the manager on completion");
  const response = page.waitForResponse(r => r.url().endsWith("/automations/interpret"));
  await page.getByRole("button", {name: "Interpret policy"}).click();
  expect((await response).status()).toBe(501);
  await expect(page.getByText(/AI policy interpretation is not configured/)).toBeVisible();
  await expect(page.getByRole("heading", {name: "New rule"})).toBeVisible();
  await expect(page.getByRole("button", {name: "Create rule"})).toBeEnabled();
});

test("mocked interpretation is reviewed then saved as a disabled draft through the UI", async ({ page }) => {
  const name = `Mocked browser policy ${Date.now()}`;
  await page.route("**/api/v1/automations/interpret", route => route.fulfill({json: {
    draft: {name, trigger: "TASK_STATUS_CHANGED", condition: "status == DONE", action: "NOTIFY_MANAGER"},
    conflicts: [], sourcePolicy: "Notify the manager on completion",
  }}));
  await page.goto("/automations");
  await page.getByPlaceholder(/When a task becomes overdue/i).fill("Notify the manager on completion");
  await page.getByRole("button", {name: "Interpret policy"}).click();
  await expect(page.getByText("AI-generated draft", {exact: true})).toBeVisible();
  const saved = page.waitForResponse(r => r.url().endsWith("/api/v1/automations") && r.request().method() === "POST");
  await page.getByRole("button", {name: /^Save (rule|anyway)$/}).click();
  expect((await saved).status()).toBe(201);
  await expect(page.getByText(/saved as a disabled draft/i)).toBeVisible();
  const persisted = await apiFetch(page, "GET", "/api/v1/automations");
  const rule = (persisted.json as {automationRules: {name: string; enabled: boolean}[]}).automationRules.find(r => r.name === name);
  expect(rule?.enabled).toBe(false);
});
