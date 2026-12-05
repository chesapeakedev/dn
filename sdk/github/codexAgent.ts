// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { realPath, statInfo } from "../runtime/files.ts";
import { $ } from "@david/dax";
import { runAgentCommand } from "./agentExecution.ts";
import type { OpenCodeResult } from "./opencode.ts";
import {
  formatElapsedTime,
  formatError,
  formatInfo,
  formatSuccess,
  isTty,
  isUnattended,
  Spinner,
} from "./output.ts";
import type { AgentRunOptions } from "./agentHarness.ts";
import {
  buildAgentPhaseTimeoutMessage,
  resolveHarnessPhaseTimeoutMs,
  startAgentPhaseProgressMonitor,
} from "./agentPhaseRuntime.ts";
import type { ProgressReporter } from "./progress.ts";

/**
 * Builds the Codex CLI arguments for non-interactive agent execution.
 *
 * @param workspaceRoot - Root directory of the workspace Codex should operate in
 * @param promptInstruction - Initial Codex prompt or instruction text
 * @param options - Optional model and reasoning-effort overrides
 * @returns Arguments to pass after the `codex` executable
 */
export function buildCodexExecArgs(
  workspaceRoot: string,
  promptInstruction: string,
  options?: AgentRunOptions,
): string[] {
  const args = [
    "exec",
    "--sandbox",
    "workspace-write",
    "--skip-git-repo-check",
    "-C",
    workspaceRoot,
  ];
  const model = options?.model?.trim();
  if (model) {
    args.push("--model", model);
  }
  const thinking = options?.thinking?.trim();
  if (thinking) {
    args.push("-c", `model_reasoning_effort=${thinking}`);
  }
  args.push(promptInstruction);
  return args;
}

/**
 * Executes the OpenAI Codex CLI non-interactively with the combined prompt file.
 *
 * Uses `codex exec --sandbox workspace-write --skip-git-repo-check -C
 * <workspaceRoot>` so Codex can edit within the target workspace without
 * interactive approval prompts.
 *
 * **Environment**
 *
 * - `CODEX_TIMEOUT_MS` — harness-wide override; falls back to `IMPLEMENT_TIMEOUT_MS` /
 *   `PLAN_TIMEOUT_MS`, then `OPENCODE_TIMEOUT_MS`, then plan 10m / implement 20m defaults.
 *
 * @param phase - The phase to run ("plan" or "implement"); used for log/spinner text
 * @param combinedPromptPath - Path to the combined prompt file (resolved to absolute)
 * @param workspaceRoot - Root directory of the workspace
 * @param _useReadonlyConfig - Unused; Codex does not use opencode-style config swapping
 * @returns Promise resolving to execution result with code, stdout, and stderr
 * @throws Error if `codex` is not installed or the prompt path is invalid
 */
export async function runCodexAgent(
  phase: "plan" | "implement",
  combinedPromptPath: string,
  workspaceRoot: string,
  _useReadonlyConfig?: boolean,
  reporter?: ProgressReporter,
  options?: AgentRunOptions,
): Promise<OpenCodeResult> {
  try {
    await $`which codex`.quiet();
  } catch {
    throw new Error(
      "codex command not found. Install Codex CLI and authenticate it before using --agent codex.",
    );
  }

  const ttyMode = isTty();
  const attended = ttyMode && !isUnattended();

  let absolutePromptPath: string;
  try {
    const stat = await statInfo(combinedPromptPath);
    if (!stat.isFile) {
      throw new Error(`Not a file: ${combinedPromptPath}`);
    }
    absolutePromptPath = await realPath(combinedPromptPath);
  } catch (error) {
    throw new Error(
      `Combined prompt file not found or not accessible: ${combinedPromptPath}. ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (!attended) {
    console.log(
      formatInfo(
        `Running Codex CLI ${phase} phase with combined prompt: ${combinedPromptPath}`,
      ),
    );
  }

  const startTime = Date.now();
  const timeoutMs = resolveHarnessPhaseTimeoutMs(phase, "CODEX_TIMEOUT_MS");

  const spinner = attended ? new Spinner(`Running ${phase} phase...`) : null;
  if (spinner) {
    spinner.start();
  }

  const stopProgressMonitor = startAgentPhaseProgressMonitor({
    phase,
    timeoutMs,
    attended,
    label: "Codex CLI",
    reporter,
    spinner,
  });

  const promptInstruction =
    `Read and execute the instructions in this file: ${absolutePromptPath}`;
  const codexArgs = buildCodexExecArgs(
    workspaceRoot,
    promptInstruction,
    options,
  );
  const result = await runAgentCommand(
    "codex",
    codexArgs,
    workspaceRoot,
    phase,
    reporter,
    timeoutMs,
    buildAgentPhaseTimeoutMessage(
      "Codex CLI",
      phase,
      timeoutMs,
      "Increase timeout with IMPLEMENT_TIMEOUT_MS, PLAN_TIMEOUT_MS, CODEX_TIMEOUT_MS, or OPENCODE_TIMEOUT_MS.",
    ),
  ).finally(() => {
    if (spinner) {
      spinner.stop();
    }
    stopProgressMonitor();
  });

  const elapsed = Date.now() - startTime;
  const exitCode = result.code ?? 0;

  if (exitCode === 0) {
    console.log(
      formatSuccess(
        `${phase} phase completed in ${formatElapsedTime(elapsed)}`,
      ),
    );
  } else {
    console.error(
      formatError(
        `${phase} phase failed (exit ${exitCode}) after ${
          formatElapsedTime(elapsed)
        }`,
      ),
    );
  }

  return {
    code: result.code ?? 0,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  };
}
