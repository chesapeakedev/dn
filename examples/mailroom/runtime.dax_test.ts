// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import $ from "@david/dax";

test("Dax preserves interpolated values across runtimes", async () => {
  const value = "spaces ; $(echo should-not-run) 'quoted'";
  const result = await $`echo ${value}`.quiet("stdout");

  assert.equal(result.code, 0);
  assert.equal(result.stdout.trimEnd(), value);
});
