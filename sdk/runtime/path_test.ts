// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  basename,
  dirname,
  fromFileUrl,
  isAbsolute,
  join,
  relative,
  resolve,
} from "./path.ts";

test("runtime path helpers use the host path conventions", () => {
  const directory = resolve("runtime-test", "workspace");
  const file = join(directory, "nested", "plan.md");

  assert.equal(basename(file), "plan.md");
  assert.equal(dirname(file), join(directory, "nested"));
  assert.equal(relative(directory, file), join("nested", "plan.md"));
  assert.equal(isAbsolute(file), true);
});

test("fromFileUrl converts file URLs to paths", () => {
  const path = fromFileUrl(new URL("file:///tmp/mailroom%20test.ts"));

  assert.equal(path.endsWith("mailroom test.ts"), true);
});
