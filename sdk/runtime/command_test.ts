// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { execPath, versions } from "node:process";
import { RuntimeCommand } from "./command.ts";

function scriptArgs(source: string): string[] {
  return "deno" in versions
    ? ["eval", "--no-config", "--no-npm", source]
    : ["-e", source];
}

function childArgs(source: string, ...args: string[]): string[] {
  return [...scriptArgs(source), ...args];
}

test("RuntimeCommand captures stdout and stderr", async () => {
  const result = await new RuntimeCommand(execPath, {
    args: scriptArgs('console.log("stdout"); console.error("stderr")'),
  }).output();

  assert.equal(result.success, true);
  assert.equal(result.code, 0);
  assert.equal(new TextDecoder().decode(result.stdout), "stdout\n");
  assert.equal(new TextDecoder().decode(result.stderr), "stderr\n");
});

test("RuntimeCommand reports a failing exit status", async () => {
  const result = await new RuntimeCommand(execPath, {
    args: scriptArgs(
      'if (typeof Deno !== "undefined") Deno.exit(7); else process.exit(7)',
    ),
  }).output();

  assert.equal(result.success, false);
  assert.equal(result.code, 7);
});

test("RuntimeCommand exposes output as web streams", async () => {
  const child = new RuntimeCommand(execPath, {
    args: scriptArgs('console.log("streamed")'),
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  if (child.stdout === null) throw new Error("stdout was not piped");
  const text = await new Response(child.stdout).text();
  const status = await child.status;

  assert.equal(text, "streamed\n");
  assert.deepEqual(status, { code: 0, success: true });
});

test("RuntimeCommand passes interpolated values as literal arguments", async () => {
  const value = "spaces ; $(echo should-not-run) 'quoted'";
  const source = "deno" in versions
    ? "console.log(JSON.stringify(Deno.args[0]))"
    : "console.log(JSON.stringify(process.argv[1]))";
  const result = await new RuntimeCommand(execPath, {
    args: childArgs(source, value),
  }).output();

  assert.equal(result.success, true);
  assert.equal(
    new TextDecoder().decode(result.stdout),
    `${JSON.stringify(value)}\n`,
  );
});

test("RuntimeCommand passes environment overrides to the child", async () => {
  const name = "DN_RUNTIME_COMMAND_TEST_VALUE";
  const value = "custom value=with spaces";
  const source = "deno" in versions
    ? 'console.log(Deno.env.get("DN_RUNTIME_COMMAND_TEST_VALUE"))'
    : "console.log(process.env.DN_RUNTIME_COMMAND_TEST_VALUE)";
  const result = await new RuntimeCommand(execPath, {
    args: scriptArgs(source),
    env: { [name]: value },
  }).output();

  assert.equal(result.success, true);
  assert.equal(new TextDecoder().decode(result.stdout), `${value}\n`);
});
