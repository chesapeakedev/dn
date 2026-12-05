// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { expect, test } from "@playwright/test";

test("shared Mailroom UI saves an issue request", async ({ page }) => {
  await page.goto("/");

  await expect(
    page.getByRole("heading", { name: "Good work starts with a good brief." }),
  ).toBeVisible();
  await expect(page.getByText("Improve the inbox experience")).toBeVisible();
  await expect(page.locator("#repo-name")).toHaveText("example/mailroom");

  await page.locator('[data-issue="1"]').click();
  await page.locator("#compose-subject").fill("Keep the board portable");
  await page.locator("#compose-message").fill(
    "Share one issue board across Deno, Node, and Bun.",
  );
  await page.locator("#save-request").click();

  const request = page.locator(".request-card");
  await expect(request).toContainText("Keep the board portable");
  await expect(request).toContainText(
    "Share one issue board across Deno, Node, and Bun.",
  );

  const board = await page.request.get(
    new URL("/api/board", page.url()).toString(),
  );
  expect(board.ok()).toBe(true);
  const data = await board.json();
  expect(data.requests).toHaveLength(1);
  expect(data.requests[0]).toMatchObject({
    issueNumber: 1,
    status: "ready",
    subject: "Keep the board portable",
  });
});
