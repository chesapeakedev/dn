// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  deleteEnvironmentVariable,
  getEnvironment,
  getEnvironmentVariable,
  setEnvironmentVariable,
} from "./environment.ts";

test("runtime environment helpers read and update process variables", () => {
  const name = "DN_RUNTIME_ENVIRONMENT_TEST";
  const previous = getEnvironmentVariable(name);
  try {
    setEnvironmentVariable(name, "portable");
    assert.equal(getEnvironmentVariable(name), "portable");
    assert.equal(getEnvironment()[name], "portable");
  } finally {
    if (previous === undefined) deleteEnvironmentVariable(name);
    else setEnvironmentVariable(name, previous);
  }
});
