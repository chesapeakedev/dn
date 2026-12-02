// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { assertEquals, assertThrows } from "@std/assert";
import { createDnMeldIssuePlanPayload } from "./invocation.ts";

Deno.test("createDnMeldIssuePlanPayload maps extras to issue_numbers", () => {
  const payload = createDnMeldIssuePlanPayload({
    issueNumbers: [12, 34, 56],
    planName: "multi",
    dispatchId: "dispatch-1",
  });
  assertEquals(payload.issue_number, 12);
  assertEquals(payload.issue_numbers, [34, 56]);
  assertEquals(payload.plan_name, "multi");
  assertEquals(payload.dispatch_id, "dispatch-1");
});

Deno.test("createDnMeldIssuePlanPayload rejects empty issue list", () => {
  assertThrows(
    () => createDnMeldIssuePlanPayload({ issueNumbers: [] }),
    Error,
    "at least one",
  );
});
