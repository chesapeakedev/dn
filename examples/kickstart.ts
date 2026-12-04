// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

/**
 * Run dn kickstart for a GitHub issue in the current workspace.
 *
 * Usage: deno run -A examples/kickstart.ts <github-issue-url>
 */
import { runFullKickstart } from "@chesapeake/dn/automation";

const issueUrl = Deno.args[0];
if (!issueUrl) {
  throw new Error(
    "Usage: deno run -A examples/kickstart.ts <github-issue-url>",
  );
}

const result = await runFullKickstart({
  publish: "none",
  agentHarness: "opencode",
  allowCrossRepo: false,
  issueUrl,
  saveCtx: true,
  savedPlanName: null,
  verbosity: "medium",
  skipPlan: false,
  planOnly: false,
});

console.log(JSON.stringify(result, null, 2));
