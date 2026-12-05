// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

/**
 * dn loop subcommand handler
 *
 * Runs only the loop phase (Steps 4-7: implement, completion, lint, artifacts, validate)
 */

import type {
  KickstartConfig,
  LoopPhaseResult,
} from "@chesapeake/dn/automation";
import { runLoopPhase } from "@chesapeake/dn/automation";
import { getCurrentRepoFromRemote } from "@chesapeake/dn/internal/sdk/github/github-gql.ts";
import {
  fetchIssueFromUrl,
  resolveIssueUrlInput,
  writeIssueContext,
} from "@chesapeake/dn/internal/sdk/github/issue.ts";
import type { IssueData } from "@chesapeake/dn/internal/sdk/github/issue.ts";
import { promptAndAddToTodoList } from "@chesapeake/dn/internal/sdk/tasks/tasks.ts";
import { resolveLocalAgentHarness } from "@chesapeake/dn/internal/sdk/config/localAgent.ts";
import type { AgentSelection } from "@chesapeake/dn/internal/sdk/github/agentHarness.ts";
import {
  extractAgentSelectionFromArgs,
  mergeAgentSelections,
} from "@chesapeake/dn/internal/sdk/github/agentHarness.ts";
import { fetchDenoiseTaskRefFromParsed } from "@chesapeake/dn/internal/sdk/denoise/fetchTaskRef.ts";
import {
  isDenoiseTaskUrl,
  parseDenoiseTaskUrl,
} from "@chesapeake/dn/internal/sdk/denoise/taskUrl.ts";
import { resolveGitHubToken } from "@chesapeake/dn/internal/sdk/github/token.ts";
import {
  denoiseTaskToMarkdown,
  validateDenoiseTaskDocument,
} from "@chesapeake/dn/runner/types";
import type { SandboxFlagValue } from "@chesapeake/dn/internal/sdk/sandbox/resolve.ts";
import {
  extractSandboxFlag,
  resolveSandboxFlagValue,
} from "@chesapeake/dn/internal/sdk/sandbox/cli.ts";
import { resolveSandboxConfig } from "@chesapeake/dn/internal/sdk/sandbox/resolve.ts";
import { runWithSandboxLifecycle } from "@chesapeake/dn/internal/sdk/sandbox/lifecycle.ts";
import { createRunTmpDir } from "@chesapeake/dn/internal/sdk/sandbox/context.ts";
import { resolveContextFileArgs } from "./contextFiles.ts";
import {
  buildCursorCloudLoopPrompt,
  cursorCloudRepositoryUrlFromIssue,
  DEFAULT_CURSOR_CLOUD_REF,
  parseCursorCloudRef,
  requireCursorApiKey,
  runCursorCloudAgentTracked,
} from "@chesapeake/dn/internal/sdk/github/cursorCloudAgent.ts";
import { readContextFileSections } from "@chesapeake/dn/internal/sdk/github/prompt.ts";
import { isAbsolute, join } from "@std/path";

const GITHUB_ISSUE_URL_PATTERN =
  /^https?:\/\/github\.com\/([^\/]+)\/([^\/]+)\/issues\/(\d+)(?:[?#].*)?$/i;

interface GitHubIssueRef {
  owner: string;
  repo: string;
  number: string;
  url: string;
}

export type LoopTarget =
  | { kind: "auto" }
  | { kind: "plan-file"; path: string }
  | { kind: "github-issue"; input: string }
  | { kind: "denoise-task"; path: string }
  | { kind: "denoise-task-url"; input: string };

interface LoopCliConfig extends KickstartConfig {
  /** Dispatch implementation to a durable Cursor Cloud Agent. */
  cursorCloud: boolean;
  /** Remote Git ref cloned into the Cursor Cloud Agent workspace. */
  cursorCloudRef: string;
  target: LoopTarget;
  planFilePath: string | null;
  /**
   * Issue URL/number passed alongside `--plan-file`. Denoise runners pass both
   * so downstream steps can resolve the issue when the plan body has no GitHub URL.
   */
  companionIssueInput: string | null;
}

/**
 * Discovers the most recently modified plan file in the plans/ directory.
 * Returns the path if exactly one exists, prompts if multiple, or null if none.
 */
async function discoverLatestPlanFile(
  workspaceRoot: string,
): Promise<string | null> {
  const plansDir = `${workspaceRoot}/plans`;
  try {
    const entries = await Deno.readDir(plansDir);
    const planFiles: { name: string; mtime: Date }[] = [];
    for await (const entry of entries) {
      if (entry.isFile && entry.name.endsWith(".plan.md")) {
        const stat = await Deno.stat(`${plansDir}/${entry.name}`);
        if (stat.mtime) {
          planFiles.push({ name: entry.name, mtime: stat.mtime });
        }
      }
    }

    if (planFiles.length === 0) {
      return null;
    }

    if (planFiles.length === 1) {
      return `${plansDir}/${planFiles[0].name}`;
    }

    // Multiple plan files - pick the most recently modified
    planFiles.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
    const latest = planFiles[0];
    console.log(
      `Found ${planFiles.length} plan files, using most recent: ${latest.name}`,
    );
    return `${plansDir}/${latest.name}`;
  } catch {
    return null;
  }
}

function parseGitHubIssueUrl(url: string): GitHubIssueRef | null {
  const match = url.match(GITHUB_ISSUE_URL_PATTERN);
  if (!match) {
    return null;
  }
  const [, owner, repo, number] = match;
  return {
    owner,
    repo,
    number,
    url: `https://github.com/${owner}/${repo}/issues/${number}`,
  };
}

function tryParseDenoiseTask(path: string): boolean {
  try {
    const text = Deno.readTextFileSync(path);
    validateDenoiseTaskDocument(JSON.parse(text));
    return true;
  } catch {
    return false;
  }
}

export function classifyLoopTarget(input: string | null): LoopTarget {
  if (!input) {
    return { kind: "auto" };
  }
  const trimmed = input.trim();
  if (GITHUB_ISSUE_URL_PATTERN.test(trimmed)) {
    return { kind: "github-issue", input: trimmed };
  }
  if (isDenoiseTaskUrl(trimmed)) {
    return { kind: "denoise-task-url", input: trimmed };
  }
  if (
    (trimmed.endsWith(".json") || trimmed.endsWith(".jsonc")) &&
    tryParseDenoiseTask(trimmed)
  ) {
    return { kind: "denoise-task", path: trimmed };
  }
  return { kind: "plan-file", path: trimmed };
}

/**
 * When `--plan-file` is paired with a positional issue URL/number, keep the
 * issue so `--publish pr|direct` can resolve it even if the plan body has no
 * github.com link.
 */
export function companionIssueInputForLoop(
  planFilePath: string | null,
  targetInput: string | null,
): string | null {
  if (planFilePath == null || targetInput == null) return null;
  const companion = classifyLoopTarget(targetInput);
  if (companion.kind === "github-issue") {
    return companion.input;
  }
  if (targetInput !== planFilePath) {
    throw new Error(`Unexpected loop argument: ${targetInput}`);
  }
  return null;
}

async function planFileExists(path: string): Promise<boolean> {
  try {
    const stat = await Deno.stat(path);
    return stat.isFile;
  } catch {
    return false;
  }
}

async function resolvePlanFilePathInput(
  path: string,
  workspaceRoot: string,
): Promise<string> {
  if (isAbsolute(path)) {
    return path;
  }
  if (await planFileExists(path)) {
    return path;
  }
  return join(workspaceRoot, path);
}

async function listPlanFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) {
        files.push(...await listPlanFiles(path));
      } else if (entry.isFile && entry.name.endsWith(".plan.md")) {
        files.push(path);
      }
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return [];
    }
    throw error;
  }
  return files;
}

function planContentMatchesIssue(
  content: string,
  issue: GitHubIssueRef,
  allowShortIssueNumber: boolean,
): boolean {
  const escapedOwner = issue.owner.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedRepo = issue.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const fullUrlPattern = new RegExp(
    `https?://github\\.com/${escapedOwner}/${escapedRepo}/issues/${issue.number}(?:[?#][^\\s)]*)?`,
    "i",
  );
  if (fullUrlPattern.test(content)) {
    return true;
  }
  if (content.includes(`${issue.owner}/${issue.repo}#${issue.number}`)) {
    return true;
  }
  if (!allowShortIssueNumber) {
    return false;
  }
  return new RegExp(`(^|[\\s([:])#${issue.number}(\\b|[\\])])`).test(content);
}

async function findPlanFileForIssue(
  workspaceRoot: string,
  issue: GitHubIssueRef,
  allowShortIssueNumber: boolean,
): Promise<string | null> {
  const planFiles = await listPlanFiles(join(workspaceRoot, "plans"));
  const matches: { path: string; mtime: number }[] = [];
  for (const path of planFiles) {
    const content = await Deno.readTextFile(path);
    if (!planContentMatchesIssue(content, issue, allowShortIssueNumber)) {
      continue;
    }
    const stat = await Deno.stat(path);
    matches.push({ path, mtime: stat.mtime?.getTime() ?? 0 });
  }
  if (matches.length === 0) {
    return null;
  }
  matches.sort((a, b) => b.mtime - a.mtime);
  if (matches.length > 1) {
    console.log(
      `Found ${matches.length} matching plan files, using most recent: ${
        matches[0].path.replace(workspaceRoot + "/", "")
      }`,
    );
  }
  return matches[0].path;
}

export async function resolveLoopTarget(
  target: LoopTarget,
  workspaceRoot: string,
): Promise<{
  planFilePath: string | null;
  issueUrl: string | null;
  planSource: "file" | "github-issue" | "denoise-task";
}> {
  if (target.kind === "auto") {
    const discovered = await discoverLatestPlanFile(workspaceRoot);
    if (!discovered) {
      throw new Error(
        "No plan files found in plans/. Run 'dn meld <issue-url>' first or pass a plan file or full issue URL.",
      );
    }
    return { planFilePath: discovered, issueUrl: null, planSource: "file" };
  }

  if (target.kind === "plan-file") {
    return {
      planFilePath: await resolvePlanFilePathInput(target.path, workspaceRoot),
      issueUrl: null,
      planSource: "file",
    };
  }

  if (target.kind === "denoise-task") {
    const text = await Deno.readTextFile(target.path);
    const task = validateDenoiseTaskDocument(JSON.parse(text));
    const markdown = denoiseTaskToMarkdown(task);
    const tmpDir = await Deno.makeTempDir({ prefix: "dn-loop-denoise-" });
    const planFilePath = `${tmpDir}/task.md`;
    await Deno.writeTextFile(planFilePath, markdown);
    return { planFilePath, issueUrl: null, planSource: "denoise-task" };
  }

  if (target.kind === "denoise-task-url") {
    const parsed = parseDenoiseTaskUrl(target.input);
    if (!parsed) {
      throw new Error(`Invalid Denoise task URL: ${target.input}`);
    }
    const token = await resolveGitHubToken();
    const ref = await fetchDenoiseTaskRefFromParsed(parsed, {
      githubToken: token,
    });
    let markdown: string;
    let issueUrl: string | null = null;
    if (ref.github_issue) {
      issueUrl = ref.github_issue.url;
      const issue = await fetchIssueFromUrl(issueUrl);
      markdown = `# ${issue.title}\n\n${issue.body ?? ""}`.trim();
    } else {
      markdown = denoiseTaskToMarkdown(
        validateDenoiseTaskDocument(ref.task_document),
      );
    }
    const parentLine = `Parent: ${ref.canonical_url}`;
    if (!markdown.includes(ref.canonical_url)) {
      markdown = `${markdown}\n\n${parentLine}`.trim();
    }
    const tmpDir = await Deno.makeTempDir({ prefix: "dn-loop-denoise-" });
    const planFilePath = `${tmpDir}/task.md`;
    await Deno.writeTextFile(planFilePath, markdown);
    return { planFilePath, issueUrl, planSource: "denoise-task" };
  }

  const issueUrl = await resolveIssueUrlInput(target.input);
  const issue = parseGitHubIssueUrl(issueUrl);
  if (!issue) {
    throw new Error(`Invalid issue URL or number: ${target.input}`);
  }
  const planFilePath = await findPlanFileForIssue(
    workspaceRoot,
    issue,
    false,
  );
  if (!planFilePath) {
    return { planFilePath: null, issueUrl, planSource: "github-issue" };
  }
  return { planFilePath, issueUrl, planSource: "file" };
}

/**
 * Parses loop-specific arguments
 */
export async function parseLoopArgs(
  args: string[],
  globalAgent: AgentSelection | null = null,
  globalSandbox: SandboxFlagValue | null = null,
  globalContextFiles: readonly string[] = [],
): Promise<LoopCliConfig> {
  let planFilePath: string | null = null;
  let targetInput: string | null = null;
  let cursorCloud = false;
  let cursorCloudRef = DEFAULT_CURSOR_CLOUD_REF;
  let cursorCloudRefSpecified = false;
  let workspaceRoot: string | undefined = undefined;
  let allowCrossRepo = false;
  let steeringPrompt: string | undefined = undefined;

  const { contextFiles, rest: argsAfterContext } = resolveContextFileArgs(
    args,
    globalContextFiles,
  );
  const { sandbox: localSandbox, rest: argsAfterSandbox } = extractSandboxFlag(
    argsAfterContext,
  );
  const { selection: localAgent, rest: flagArgs } =
    extractAgentSelectionFromArgs(argsAfterSandbox);
  const sandboxFlag = resolveSandboxFlagValue(globalSandbox, localSandbox);

  for (let i = 0; i < flagArgs.length; i++) {
    const arg = flagArgs[i];
    if (arg === "--plan-file" && i + 1 < flagArgs.length) {
      planFilePath = flagArgs[++i];
    } else if (arg === "--publish") {
      throw new Error(
        "dn loop does not accept --publish. Close out with dn land, then dn sync --pr (pull request) or dn sync (trunk). For one-shot publish use dn kickstart --publish pr.",
      );
    } else if (arg === "--allow-cross-repo" || arg === "-A") {
      allowCrossRepo = true;
    } else if (arg === "--cursor-cloud") {
      cursorCloud = true;
    } else if (arg === "--ref") {
      cursorCloudRef = parseCursorCloudRef(flagArgs[++i]);
      cursorCloudRefSpecified = true;
    } else if (arg === "--workspace-root" && i + 1 < flagArgs.length) {
      workspaceRoot = flagArgs[++i];
    } else if (arg === "--steer") {
      if (i + 1 >= flagArgs.length) {
        throw new Error("--steer requires a value.");
      }
      steeringPrompt = flagArgs[++i];
    } else if (arg === "--help" || arg === "-h") {
      showHelp();
      Deno.exit(0);
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown loop option: ${arg}`);
    } else if (!targetInput) {
      targetInput = arg;
    } else {
      throw new Error(`Unexpected loop argument: ${arg}`);
    }
  }

  // Fallback to environment variables
  if (!planFilePath && !targetInput) {
    planFilePath = Deno.env.get("PLAN") || null;
  }

  const target = classifyLoopTarget(planFilePath ?? targetInput);
  const companionIssueInput = companionIssueInputForLoop(
    planFilePath,
    targetInput,
  );

  const agentSelection = await resolveLocalAgentHarness({
    repoRoot: workspaceRoot ?? Deno.cwd(),
    agent: mergeAgentSelections(globalAgent, localAgent),
  });
  const agentHarness = agentSelection.harness;
  if (cursorCloud && (globalAgent !== null || localAgent !== null)) {
    throw new Error(
      "--cursor-cloud cannot be combined with --agent.",
    );
  }
  if (cursorCloudRefSpecified && !cursorCloud) {
    throw new Error("--ref requires --cursor-cloud.");
  }
  return {
    publish: "none",
    agentHarness,
    ...(agentSelection.model ? { agentModel: agentSelection.model } : {}),
    ...(agentSelection.thinking
      ? { agentThinking: agentSelection.thinking }
      : {}),
    allowCrossRepo,
    issueUrl: null,
    saveCtx: false,
    savedPlanName: null,
    workspaceRoot,
    planFilePath,
    companionIssueInput,
    target,
    sandboxFlag,
    cursorCloud,
    cursorCloudRef,
    verbosity: "medium",
    skipPlan: false,
    planOnly: false,
    ...(steeringPrompt !== undefined ? { steeringPrompt } : {}),
    ...(contextFiles.length > 0 ? { contextFiles } : {}),
  };
}

/**
 * Shows help for loop subcommand
 */
function showHelp(): void {
  console.log("dn loop - Run loop phase only\n");
  console.log("Usage:");
  console.log("  dn loop [options] [<plan_file_or_issue>]\n");
  console.log(
    "Argument: plan file path, GitHub issue URL, or issue number for current repo.",
  );
  console.log(
    "When an issue is provided, dn searches plans/ for an existing matching plan, then falls back to using the issue body directly.\n",
  );
  console.log("Options:");
  console.log(
    "  --plan-file <path>       Deprecated alias for passing a plan file argument",
  );
  console.log(
    "  --allow-cross-repo, -A   Allow issue URLs from a different repository",
  );
  console.log(
    "  --steer <prompt>         Append supplemental operator guidance to the implement prompt",
  );
  console.log(
    "  --context-file <path>    Include a file in agent prompt context (repeatable; also a global flag)",
  );
  console.log(
    "  --agent <agent>          <harness>:<model> (harness-only or optional :<thinking>)",
  );
  console.log(
    "  --cursor-cloud            Queue a durable Cursor Cloud Agent run (requires CURSOR_API_KEY)",
  );
  console.log(
    "  --ref <git-ref>           Cloud repository starting ref (default: main; requires --cursor-cloud)",
  );
  console.log("  --workspace-root <path>  Workspace root directory");
  console.log("  --help, -h               Show this help message\n");
  console.log("Environment variables:");
  console.log("  WORKSPACE_ROOT           Workspace root directory");
  console.log(
    "  PLAN                     Plan file path, issue URL, or issue number",
  );
  console.log(
    "  CURSOR_ENABLED           Set to '1' to use Cursor agent",
  );
  console.log(
    "  CLAUDE_ENABLED           Set to '1' to use Claude Code (not with CURSOR_ENABLED)\n",
  );
  console.log("  CODEX_ENABLED            Set to '1' to use Codex CLI\n");
  console.log("Examples:");
  console.log("  dn loop plans/my-feature.plan.md");
  console.log("  dn loop https://github.com/owner/repo/issues/123");
  console.log("  dn loop 123");
  console.log(
    '  dn loop --steer "Focus on validation and tests" plans/my-feature.plan.md',
  );
  console.log(
    "  dn loop --context-file notes.md plans/my-feature.plan.md",
  );
  console.log(
    "  dn loop --allow-cross-repo https://github.com/owner/repo/issues/123",
  );
  console.log(
    "  dn loop  # auto-discovers latest plan when no target is provided",
  );
  console.log("");
  console.log(
    "If the plan text includes a github.com issue URL, the loop phase refetches",
  );
  console.log(
    "that issue so the combined implement prompt carries `## Relationships` data.",
  );
}

async function dispatchCursorCloudLoop(
  planFilePath: string,
  issueUrl: string | null,
  startingRef: string,
  steeringPrompt?: string,
  contextFiles?: readonly string[],
): Promise<void> {
  requireCursorApiKey();
  const plan = await Deno.readTextFile(planFilePath);
  const issueRepositoryUrl = cursorCloudRepositoryUrlFromIssue(issueUrl);
  let repositoryUrl: string;
  if (issueRepositoryUrl) {
    repositoryUrl = issueRepositoryUrl;
  } else {
    const { owner, repo } = await getCurrentRepoFromRemote();
    repositoryUrl = `https://github.com/${owner}/${repo}.git`;
  }
  const contextFileSections = await readContextFileSections(contextFiles);
  const result = await runCursorCloudAgentTracked({
    prompt: buildCursorCloudLoopPrompt(
      plan,
      steeringPrompt,
      contextFileSections,
    ),
    repository: { url: repositoryUrl, startingRef },
    autoCreatePr: true,
  });
  if (result.waited) {
    const prSuffix = result.prUrl ? ` PR: ${result.prUrl}` : "";
    console.log(
      `Cursor Cloud Agent run ${result.runId} (agent ${result.agentId}) ${result.status}.${prSuffix}`,
    );
    return;
  }
  console.log(
    `Queued Cursor Cloud Agent run ${result.runId} (agent ${result.agentId}). The run continues on Cursor's cloud VM after dn exits.`,
  );
}

/**
 * Reads plan file to extract issue context if available
 */
async function extractIssueContextFromPlan(
  planFilePath: string,
  explicitIssueUrl: string | null,
): Promise<{ issueData: IssueData | null }> {
  if (explicitIssueUrl) {
    return { issueData: await fetchIssueFromUrl(explicitIssueUrl) };
  }

  try {
    const planContent = await Deno.readTextFile(planFilePath);

    // Try to extract issue URL from plan content
    const issueUrlMatch = planContent.match(
      /https:\/\/github\.com\/([^\/]+)\/([^\/]+)\/issues\/(\d+)/,
    );
    if (issueUrlMatch) {
      const [, owner, repo, number] = issueUrlMatch;
      const issueUrl = `https://github.com/${owner}/${repo}/issues/${number}`;
      try {
        const issueData = await fetchIssueFromUrl(issueUrl);
        return { issueData };
      } catch {
        // If fetch fails, continue without issue data
      }
    }
  } catch {
    // If reading plan fails, continue without issue data
  }

  return { issueData: null };
}

async function materializeIssuePlanFile(
  issueUrl: string,
  tmpDir: string,
): Promise<{ planFilePath: string; issueData: IssueData }> {
  const issueData = await fetchIssueFromUrl(issueUrl);
  const planFilePath =
    `${tmpDir}/issue-${issueData.owner}-${issueData.repo}-${issueData.number}.md`;
  await writeIssueContext(issueData, planFilePath);
  return { planFilePath, issueData };
}

/**
 * Handles the loop subcommand
 */
export async function handleLoop(
  args: string[],
  globalAgent: AgentSelection | null = null,
  globalSandbox: SandboxFlagValue | null = null,
  globalContextFiles: readonly string[] = [],
): Promise<void> {
  let config: LoopCliConfig;
  try {
    config = await parseLoopArgs(
      args,
      globalAgent,
      globalSandbox,
      globalContextFiles,
    );
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    Deno.exit(1);
  }

  const root = config.workspaceRoot || Deno.env.get("WORKSPACE_ROOT") ||
    Deno.cwd();
  let explicitIssueUrl: string | null = null;
  try {
    const resolved = await resolveLoopTarget(config.target, root);
    config.planFilePath = resolved.planFilePath;
    explicitIssueUrl = resolved.issueUrl;
    if (explicitIssueUrl == null && config.companionIssueInput != null) {
      explicitIssueUrl = await resolveIssueUrlInput(config.companionIssueInput);
    }
  } catch (error) {
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    console.error("\nUse 'dn loop --help' for usage information.");
    Deno.exit(1);
  }

  if (config.cursorCloud) {
    if (!config.planFilePath) {
      console.error("--cursor-cloud requires a plan file.");
      Deno.exit(1);
    }
    try {
      await dispatchCursorCloudLoop(
        config.planFilePath,
        explicitIssueUrl,
        config.cursorCloudRef,
        config.steeringPrompt,
        config.contextFiles,
      );
      return;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      Deno.exit(1);
    }
  }

  try {
    const repoRoot = config.workspaceRoot ?? Deno.cwd();
    const { provider, config: sandboxConfig } = await resolveSandboxConfig(
      repoRoot,
      config.sandboxFlag,
    );
    await runWithSandboxLifecycle(
      { repoRoot, config: sandboxConfig, provider },
      async () => {
        const workspaceRoot = config.workspaceRoot ?? Deno.cwd();
        const tmpDir = await createRunTmpDir(workspaceRoot, "geo-opencode-");
        const planOutputPath = `${tmpDir}/plan_output.txt`;

        let issueData: IssueData | null;
        let effectivePlanFilePath: string;
        if (config.planFilePath) {
          try {
            await Deno.stat(config.planFilePath);
          } catch {
            console.error(`Error: Plan file not found: ${config.planFilePath}`);
            throw new Error(`Plan file not found: ${config.planFilePath}`);
          }
          effectivePlanFilePath = config.planFilePath;
          ({ issueData } = await extractIssueContextFromPlan(
            effectivePlanFilePath,
            explicitIssueUrl,
          ));
        } else {
          if (!explicitIssueUrl) {
            throw new Error("Internal error: no plan file or GitHub issue URL");
          }
          const materialized = await materializeIssuePlanFile(
            explicitIssueUrl,
            tmpDir,
          );
          config.planFilePath = materialized.planFilePath;
          effectivePlanFilePath = materialized.planFilePath;
          issueData = materialized.issueData;
          console.log(
            `No matching local plan found; using GitHub issue ${explicitIssueUrl} directly for this loop run.`,
          );
        }

        // Read plan file content to use as plan output
        const planContent = await Deno.readTextFile(effectivePlanFilePath);
        await Deno.writeTextFile(planOutputPath, planContent);

        const result: LoopPhaseResult = await runLoopPhase(
          config,
          effectivePlanFilePath,
          planOutputPath,
          issueData,
          tmpDir,
        );

        if (result.continuationPromptPath) {
          console.log(
            `\nContinuation prompt: ${result.continuationPromptPath}`,
          );
        }

        const { completionStatus } = result;
        if (completionStatus.total > 0 && !completionStatus.complete) {
          let title: string | undefined;
          try {
            const planContent = await Deno.readTextFile(effectivePlanFilePath);
            const titleMatch = planContent.match(/^#\s+(.+)$/m);
            title = titleMatch ? titleMatch[1].trim() : undefined;
          } catch {
            title = undefined;
          }
          const repo = await getCurrentRepoFromRemote().then(
            (r) => `${r.owner}/${r.repo}`,
          ).catch(() => undefined);
          await promptAndAddToTodoList(
            [{ ref: explicitIssueUrl ?? effectivePlanFilePath, title }],
            {
              repo,
              updated: new Date().toISOString().slice(0, 10),
            },
          );
        }

        return;
      },
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exit(1);
  }
}
