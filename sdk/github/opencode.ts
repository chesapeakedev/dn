// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import {
  copyFile,
  readTextFile,
  removePath,
  statInfo,
  writeTextFile,
} from "../runtime/files.ts";
import { $ } from "@david/dax";
import { runAgentCommand } from "./agentExecution.ts";
import {
  formatElapsedTime,
  formatError,
  formatInfo,
  formatSuccess,
  formatWarning,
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

type OpenCodePhase = "plan" | "implement";

const OPENCODE_CONFIG_SCHEMA = "https://opencode.ai/config.json";
const PLAN_EDIT_PERMISSIONS: Record<string, string> = {
  "plans/**/*.plan.md": "allow",
  "plans/*.plan.md": "allow",
  "**/*.plan.md": "allow",
};

/**
 * Returns the canonical permissions config used when bootstrapping a phase.
 *
 * @param phase - OpenCode phase to configure
 */
export function defaultOpenCodeConfig(
  phase: OpenCodePhase,
): Record<string, unknown> {
  return {
    "$schema": OPENCODE_CONFIG_SCHEMA,
    "permission": {
      "edit": phase === "plan"
        ? {
          "*": "deny",
          "/tmp/**": "allow",
          ...PLAN_EDIT_PERMISSIONS,
        }
        : {
          "*": "allow",
          "/tmp/**": "allow",
        },
      "bash": {
        "*": "allow",
      },
      "external_directory": "allow",
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function ensurePlanEditPermissions(edit: Record<string, unknown>): boolean {
  let changed = false;
  for (const [path, value] of Object.entries(PLAN_EDIT_PERMISSIONS)) {
    if (edit[path] !== value) {
      edit[path] = value;
      changed = true;
    }
  }
  return changed;
}

/**
 * Ensures an OpenCode phase config exists and has the standard plan-file
 * permissions. Returns whether the file would be changed or was changed.
 *
 * @param workspaceRoot - Repository root containing the phase config files
 * @param phase - OpenCode phase whose config should be maintained
 * @param checkOnly - Report drift without writing files
 */
export async function ensureOpenCodePhaseConfig(
  workspaceRoot: string,
  phase: OpenCodePhase,
  checkOnly = false,
): Promise<boolean> {
  const configPath = `${workspaceRoot}/opencode.${phase}.json`;
  let config: Record<string, unknown>;
  let changed = false;
  try {
    const parsed: unknown = JSON.parse(await readTextFile(configPath));
    if (!isRecord(parsed)) throw new Error("config is not an object");
    config = parsed;
  } catch {
    config = defaultOpenCodeConfig(phase);
    changed = true;
  }

  if (phase === "plan") {
    const permission = isRecord(config.permission) ? config.permission : {};
    const edit = isRecord(permission.edit)
      ? permission.edit
      : { "*": "deny", "/tmp/**": "allow" };
    changed = ensurePlanEditPermissions(edit) || changed;
    if (permission.edit !== edit) changed = true;
    if (config.permission !== permission) changed = true;
    if (edit["/tmp/**"] !== "allow") changed = true;
    if (!isRecord(permission.bash)) changed = true;
    if (permission.external_directory !== "allow") changed = true;
    if (config["$schema"] !== OPENCODE_CONFIG_SCHEMA) {
      changed = true;
    }
    permission.edit = edit;
    edit["/tmp/**"] = "allow";
    permission.bash = { "*": "allow" };
    permission.external_directory = "allow";
    config.permission = permission;
    config["$schema"] = OPENCODE_CONFIG_SCHEMA;
  }

  if (changed && !checkOnly) {
    await writeTextFile(
      configPath,
      JSON.stringify(config, null, 2) + "\n",
    );
  }
  return changed;
}

/**
 * Persist an additional `permission.edit.allow` glob into `opencode.plan.json`.
 *
 * Ensures canonical plan-phase permissions exist (plans patterns + `/tmp/**`)
 * without widening global `*` allow rules.
 *
 * @param workspaceRoot - Repository root holding `opencode.plan.json`
 * @param workspaceRelativeForwardSlashPath - Target path (`README.md`, `plans/staging-x.md`)
 */
export async function augmentOpenCodePlanEditPermission(
  workspaceRoot: string,
  workspaceRelativeForwardSlashPath: string,
): Promise<void> {
  const planConfigPath = `${workspaceRoot}/opencode.plan.json`;
  const rel = workspaceRelativeForwardSlashPath.trim().replace(/^\/+/, "");
  if (rel.includes("..")) {
    throw new Error(
      `Unsafe OpenCode meld staging path segments: "${workspaceRelativeForwardSlashPath}"`,
    );
  }

  let parsed: Record<string, unknown>;
  try {
    const txt = await readTextFile(planConfigPath);
    parsed = JSON.parse(txt);
  } catch {
    parsed = {};
  }

  parsed["$schema"] = parsed["$schema"] ?? OPENCODE_CONFIG_SCHEMA;

  const permissionObj = parsed.permission;
  let permissionRecord: Record<string, unknown>;

  if (permissionObj !== null && typeof permissionObj === "object") {
    permissionRecord = permissionObj as Record<string, unknown>;
  } else {
    permissionRecord = {};
    parsed.permission = permissionRecord;
  }

  const editObj = permissionRecord.edit;
  let editRecord: Record<string, unknown>;

  if (editObj !== null && typeof editObj === "object") {
    editRecord = editObj as Record<string, unknown>;
  } else {
    editRecord = { "*": "deny", "/tmp/**": "allow" };
    permissionRecord.edit = editRecord;
  }

  ensurePlanEditPermissions(editRecord);
  editRecord["/tmp/**"] = editRecord["/tmp/**"] ?? "allow";
  editRecord[rel] = "allow";

  const bashSection = permissionRecord.bash ?? { "*": "allow" };
  permissionRecord.bash = bashSection;
  permissionRecord.external_directory ??= "allow";

  await writeTextFile(
    planConfigPath,
    JSON.stringify(parsed, null, 2) + "\n",
  );
  console.warn(
    formatWarning(
      `OpenCode plan edit permission added for meld target: ${rel}`,
    ),
  );
}

/**
 * Result of an opencode execution.
 */
export interface OpenCodeResult {
  /** Exit code from opencode */
  code: number;
  /** Standard output */
  stdout: string;
  /** Standard error */
  stderr: string;
}

/**
 * Builds the OpenCode CLI arguments for a plan or implement run.
 *
 * @param phase - The phase to run ("plan" or "implement")
 * @param combinedPromptPath - Path to the combined prompt file
 * @param options - Optional model (`--model`) and variant (`--variant`) overrides
 * @returns Arguments to pass after the `opencode` executable
 */
export function buildOpenCodeRunArgs(
  phase: "plan" | "implement",
  combinedPromptPath: string,
  options?: AgentRunOptions,
): string[] {
  const args = ["run", phase, "-f", combinedPromptPath, "--log-level=DEBUG"];
  const model = options?.model?.trim();
  if (model) {
    args.push("--model", model);
  }
  const thinking = options?.thinking?.trim();
  if (thinking) {
    args.push("--variant", thinking);
  }
  return args;
}

/**
 * Executes opencode with the specified phase and prompt file.
 * Captures both stdout and stderr.
 *
 * Note: opencode reads config from `opencode.json` in the workspace directory.
 * For plan phase, uses `opencode.plan.json`; for implement phase, uses `opencode.implement.json`.
 * The appropriate config is temporarily copied to `opencode.json` during execution.
 *
 * @param phase - The phase to run ("plan" or "implement")
 * @param combinedPromptPath - Path to the combined prompt file
 * @param workspaceRoot - Root directory of the workspace (where config files live)
 * @param useReadonlyConfig - Whether to use plan config (true) or implement config (false)
 * @returns Promise resolving to execution result with code, stdout, and stderr
 * @throws Error if opencode is not installed
 */
export async function runOpenCode(
  phase: "plan" | "implement",
  combinedPromptPath: string,
  workspaceRoot: string,
  useReadonlyConfig: boolean = false,
  reporter?: ProgressReporter,
  options?: AgentRunOptions,
): Promise<OpenCodeResult> {
  // Check if opencode is available
  try {
    await $`which opencode`.quiet();
  } catch {
    throw new Error(
      "opencode command not found. Please ensure opencode is installed.",
    );
  }

  const ttyMode = isTty();
  const attended = ttyMode && !isUnattended();

  if (!attended) {
    console.log(
      formatInfo(
        `Running opencode ${phase} phase with combined prompt: ${combinedPromptPath}`,
      ),
    );
  }

  const configPath = `${workspaceRoot}/opencode.json`;
  const planConfigPath = `${workspaceRoot}/opencode.plan.json`;
  const implementConfigPath = `${workspaceRoot}/opencode.implement.json`;
  const backupConfigPath = `${workspaceRoot}/opencode.json.backup`;

  // Determine which config file to use based on phase
  const sourceConfigPath = useReadonlyConfig
    ? planConfigPath
    : implementConfigPath;
  const configType = useReadonlyConfig ? "plan" : "implement";

  await ensureOpenCodePhaseConfig(
    workspaceRoot,
    useReadonlyConfig ? "plan" : "implement",
  );

  // Handle config file swapping: copy phase-specific config to opencode.json temporarily
  let configSwapped = false;
  try {
    // Check if opencode.json exists (might be from previous run or user setup)
    try {
      await statInfo(configPath);
      // Backup original config if it exists
      await copyFile(configPath, backupConfigPath);
    } catch {
      // No original config, that's fine - we'll create one from source
    }
    // Copy phase-specific config to opencode.json
    await copyFile(sourceConfigPath, configPath);
    configSwapped = true;
  } catch (error) {
    throw new Error(
      `Failed to set config for ${configType} phase: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  try {
    const startTime = Date.now();

    const timeoutMs = resolveHarnessPhaseTimeoutMs(
      phase,
      "OPENCODE_TIMEOUT_MS",
    );

    // Spinner only when attended (TTY and not unattended)
    const spinner = attended ? new Spinner(`Running ${phase} phase...`) : null;

    if (spinner) {
      spinner.start();
    }

    const stopProgressMonitor = startAgentPhaseProgressMonitor({
      phase,
      timeoutMs,
      attended,
      label: "opencode",
      reporter,
      spinner,
    });

    // Run opencode with timeout and stdin disabled to prevent hanging on prompts
    // Using stdin("null") prevents opencode from waiting for user input
    const result = await runAgentCommand(
      "opencode",
      buildOpenCodeRunArgs(phase, combinedPromptPath, options),
      workspaceRoot,
      phase,
      reporter,
      timeoutMs,
      buildAgentPhaseTimeoutMessage(
        "opencode",
        phase,
        timeoutMs,
        "This may indicate it's waiting for user input. Increase timeout with IMPLEMENT_TIMEOUT_MS, PLAN_TIMEOUT_MS, or OPENCODE_TIMEOUT_MS.",
      ),
    ).finally(() => {
      if (spinner) {
        spinner.stop();
      }
      stopProgressMonitor();
    });

    // Calculate elapsed time
    const elapsed = Date.now() - startTime;

    // Check stderr for common prompt patterns that indicate waiting for input
    const stderrContent = result.stderr || "";
    const promptPatterns = [
      /(?:enter|input|prompt|confirm|yes\/no|y\/n|press|waiting|select|choose)/i,
      /\?[\s]*$/m, // Lines ending with question mark
    ];

    const hasPromptIndicators = promptPatterns.some((pattern) =>
      pattern.test(stderrContent)
    );

    if (hasPromptIndicators && result.code !== 0) {
      console.warn(
        formatWarning(
          "stderr suggests opencode may have been waiting for input. Consider non-interactive config.",
        ),
      );
    }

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
  } finally {
    // Restore original config if we swapped it
    if (configSwapped) {
      try {
        // Restore from backup if it exists (original opencode.json)
        try {
          await statInfo(backupConfigPath);
          await copyFile(backupConfigPath, configPath);
          await removePath(backupConfigPath);
        } catch {
          // No backup existed, remove the swapped config (it was created from source)
          await removePath(configPath);
        }
      } catch (error) {
        console.error(
          `Warning: Failed to restore opencode.json config: ${error}`,
        );
      }
    }
  }
}
