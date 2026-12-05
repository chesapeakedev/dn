// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import {
  isNotFoundError,
  makeTempDirectory,
  readTextFile,
  removePath,
  writeTextFile,
} from "../runtime/files.ts";
import { getEnvironmentVariable } from "../runtime/environment.ts";
import type { AgentHarness } from "../github/agentHarness.ts";
import { getRunAgent, toAgentRunOptions } from "../github/agentHarness.ts";
import { formatAgentFailureOutput } from "../github/progress.ts";
import { detectVcs, getChangedFiles, showChanges } from "../github/vcs.ts";
import { deriveCommitMessage } from "../archive/derive.ts";
import { readIncludedSystemPrompt } from "../../kickstart/includedPrompt.ts";
import { executeCommitPlan } from "./commit.ts";
import {
  extractLandJson,
  formatCommitPlanPreview,
  parseCommitPlan,
} from "./parse.ts";
import type { LandCommitPlan } from "./types.ts";
import {
  executeReviewPhaseIfNeeded,
  logReviewSkipDecision,
} from "../../kickstart/reviewPhase.ts";

async function readLandSystemPrompt(workspaceRoot: string): Promise<string> {
  const filename = "system.prompt.land.md";
  try {
    return await readIncludedSystemPrompt(filename, workspaceRoot);
  } catch {
    throw new Error(
      `Land system prompt not found: ${filename}. Run from dn repo or recompile with --include.`,
    );
  }
}

function normalizePath(path: string): string {
  return path.replace(/^\.\/+/, "");
}

function excludePlanPaths(
  files: string[],
  planPaths: string[],
): string[] {
  const excluded = new Set(planPaths.map(normalizePath));
  return files
    .map(normalizePath)
    .filter((file) => !excluded.has(file));
}

async function removePlanFiles(paths: string[]): Promise<void> {
  for (const path of paths) {
    try {
      await removePath(path);
    } catch (error) {
      if (!(isNotFoundError(error))) {
        throw error;
      }
    }
  }
}

async function restorePlanFiles(
  snapshots: { path: string; content: string }[],
): Promise<void> {
  for (const { path, content } of snapshots) {
    try {
      await writeTextFile(path, content);
    } catch (restoreError) {
      console.error(`Warning: Could not restore plan file: ${path}`);
      console.error(
        restoreError instanceof Error
          ? restoreError.message
          : String(restoreError),
      );
    }
  }
}

export interface RunLandPhaseOptions {
  planFilePath: string;
  testPlanPath?: string;
  workspaceRoot: string;
  agentHarness: AgentHarness;
  /** Optional `--agent` model override. */
  agentModel?: string;
  /** Optional `--agent` thinking/effort override. */
  agentThinking?: string;
  dryRun: boolean;
  /** Skip review even when `kickstart.review` is configured. */
  skipReview?: boolean;
}

/**
 * Runs the agent-driven land phase: propose a commit plan and apply it.
 *
 * Default guidance is one conventional commit for the whole change set; the
 * agent may split only for a clear hard boundary (e.g. tests vs production).
 */
export async function runLandPhase(
  options: RunLandPhaseOptions,
): Promise<void> {
  const {
    planFilePath,
    testPlanPath,
    workspaceRoot,
    agentHarness,
    agentModel,
    agentThinking,
    dryRun,
    skipReview,
  } = options;

  const ctx = await detectVcs();
  if (!ctx) {
    throw new Error(
      "Not in a git or sapling repository. Run from a repo root.",
    );
  }

  const planContent = await readTextFile(planFilePath);
  const testPlanContent = testPlanPath
    ? await readTextFile(testPlanPath)
    : undefined;

  let { stat, diff } = await showChanges(ctx.vcs);
  let allChanged = await getChangedFiles(ctx.vcs);
  const planPaths = [planFilePath, testPlanPath].filter(
    (path): path is string => path !== undefined,
  );
  let landableFiles = excludePlanPaths(allChanged, planPaths);

  if (landableFiles.length === 0) {
    throw new Error(
      "No landable workspace changes found (plan files are excluded).",
    );
  }

  if (!dryRun) {
    const reviewTmpDir = await makeTempDirectory({ prefix: "dn-land-review-" });
    try {
      const reviewOutcome = await executeReviewPhaseIfNeeded({
        workspaceRoot,
        planFilePath,
        planOutputPath: planFilePath,
        issueContextPath: undefined,
        tmpDir: reviewTmpDir,
        agentHarness,
        agentModel,
        agentThinking,
        skipReview,
        loadConfig: true,
      });
      if (!reviewOutcome.ran) {
        logReviewSkipDecision(reviewOutcome.skipDecision, 1);
      }
    } finally {
      await removePath(reviewTmpDir, { recursive: true }).catch(() => {});
    }

    ({ stat, diff } = await showChanges(ctx.vcs));
    allChanged = await getChangedFiles(ctx.vcs);
    landableFiles = excludePlanPaths(allChanged, planPaths);
    if (landableFiles.length === 0) {
      throw new Error(
        "No landable workspace changes found after review (plan files are excluded).",
      );
    }
  }

  const messageSeed = deriveCommitMessage(planContent, planFilePath);
  const fakeOutput = getEnvironmentVariable("DN_LAND_FAKE_OUTPUT");
  let plan: LandCommitPlan;

  if (fakeOutput !== undefined) {
    plan = parseCommitPlan(extractLandJson(fakeOutput), landableFiles);
  } else {
    const systemPrompt = await readLandSystemPrompt(workspaceRoot);
    const lines = [
      systemPrompt.trimEnd(),
      "",
      "---",
      "",
      "## Plan file",
      "",
      planContent,
    ];

    if (testPlanContent) {
      lines.push("", "## Test plan", "", testPlanContent);
    }

    lines.push(
      "",
      "## Changed files",
      "",
      landableFiles.map((f) => `- ${f}`).join("\n"),
      "",
      "## Diff stat",
      "",
      stat,
      "",
      "## Diff",
      "",
      diff,
      "",
      "## Single-commit message seed (hint only)",
      "",
      messageSeed.summary,
      messageSeed.body ?? "",
    );

    const tmpDir = await makeTempDirectory({ prefix: "dn-land-" });
    const promptPath = `${tmpDir}/land.prompt.md`;
    await writeTextFile(promptPath, lines.join("\n"));

    const run = getRunAgent(
      agentHarness,
      toAgentRunOptions({ model: agentModel, thinking: agentThinking }),
    );
    const result = await run(
      "plan",
      promptPath,
      workspaceRoot,
      true,
    );

    await removePath(tmpDir, { recursive: true }).catch(() => {});

    if (result.code !== 0) {
      throw new Error(
        `Land phase failed (exit ${result.code}): ${
          formatAgentFailureOutput(result.stderr || result.stdout)
        }`,
      );
    }

    plan = parseCommitPlan(extractLandJson(result.stdout), landableFiles);
  }

  const preview = formatCommitPlanPreview(plan);
  console.log(preview);

  if (dryRun) {
    return;
  }

  const snapshots = await Promise.all(
    planPaths.map(async (path) => ({
      path,
      content: await readTextFile(path),
    })),
  );

  let removedPlans = false;
  try {
    await removePlanFiles(planPaths);
    removedPlans = true;
    await executeCommitPlan(plan);
  } catch (error) {
    if (removedPlans) {
      await restorePlanFiles(snapshots);
    }
    throw error;
  }
}
