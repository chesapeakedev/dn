// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

/**
 * Programmatic entry points for the workflows exposed by the `dn` CLI.
 *
 * These functions run locally in the current Deno process and workspace.
 * @module
 */

export {
  runFullKickstart,
  runLoopPhase,
  runMeldPhase,
  runPlanPhase,
} from "../../kickstart/lib.ts";
export { runResearchPhase } from "../../kickstart/research.ts";
export type {
  ResearchPhaseResult,
  ResearchRunConfig,
} from "../../kickstart/research.ts";
export { runLandPhase } from "../land/run.ts";
export type { RunLandPhaseOptions } from "../land/run.ts";
export type {
  KickstartConfig,
  LoopPhaseResult,
  PlanPhaseResult,
} from "../../kickstart/lib.ts";
