// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { arch, platform } from "node:os";
import { test } from "node:test";
import { getHostArchitecture, getHostPlatform } from "./platform.ts";

test("runtime platform helpers use Deno-compatible host names", () => {
  const expectedArchitecture = arch() === "x64"
    ? "x86_64"
    : arch() === "arm64"
    ? "aarch64"
    : arch() === "ia32"
    ? "x86"
    : arch();
  const expectedPlatform = platform() === "win32"
    ? "windows"
    : platform() === "sunos"
    ? "solaris"
    : platform();

  assert.equal(getHostArchitecture(), expectedArchitecture);
  assert.equal(getHostPlatform(), expectedPlatform);
});
