// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { defineConfig, devices } from "@playwright/test";

const workspaceRoot = join(import.meta.dirname, "../..");
const runId = `${process.pid}-${crypto.randomUUID()}`;
const chromiumArgs = process.platform === "darwin"
  ? ["--no-zygote", "--single-process"]
  : [];
const server = (name: string, port: number, command: string) => ({
  command,
  cwd: import.meta.dirname,
  url: `http://127.0.0.1:${port}/api/health`,
  reuseExistingServer: false,
  timeout: 120_000,
  env: {
    CI: "1",
    MAILROOM_TEST_MODE: "1",
    MAILROOM_STATE_DIRECTORY: join(tmpdir(), `mailroom-${runId}-${name}`),
    PORT: String(port),
    WORKSPACE_ROOT: workspaceRoot,
  },
});

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: "list",
  webServer: [
    server("deno", 8765, "deno task start"),
    server("node", 8766, "node --experimental-transform-types server.node.mjs"),
    server("bun", 8767, "bun server.bun.mjs"),
  ],
  projects: [
    {
      name: "deno",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: "http://127.0.0.1:8765",
        launchOptions: { args: chromiumArgs },
      },
    },
    {
      name: "node",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: "http://127.0.0.1:8766",
        launchOptions: { args: chromiumArgs },
      },
    },
    {
      name: "bun",
      use: {
        ...devices["Desktop Chrome"],
        baseURL: "http://127.0.0.1:8767",
        launchOptions: { args: chromiumArgs },
      },
    },
  ],
});
