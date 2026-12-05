// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

/**
 * dn kickstart subcommand handler
 *
 * Runs the full kickstart workflow (plan + implement phases)
 */

import type { KickstartConfig } from "@chesapeake/dn/automation";
import { runFullKickstart } from "@chesapeake/dn/automation";
import { resolve } from "@std/path";
import { runScoring } from "@chesapeake/dn/internal/kickstart/score.ts";
import { isGitHubIssueUrl } from "@chesapeake/dn/internal/sdk/meld/mod.ts";
import { fetchDenoiseTaskRefFromParsed } from "@chesapeake/dn/internal/sdk/denoise/fetchTaskRef.ts";
import {
  isDenoiseTaskUrl,
  parseDenoiseTaskUrl,
} from "@chesapeake/dn/internal/sdk/denoise/taskUrl.ts";
import { resolveGitHubToken } from "@chesapeake/dn/internal/sdk/github/token.ts";
import {
  completeGitHubIssueForRef,
  firstUnchecked,
  readTodoList,
  resolveGitHubRef,
  type TaskListItem,
  writeTodoList,
} from "@chesapeake/dn/internal/sdk/tasks/tasks.ts";
import { getNativeTask } from "@chesapeake/dn/internal/sdk/tasks/native.ts";
import { nativeTaskIdFromRef } from "@chesapeake/dn/internal/sdk/tasks/tasks.ts";
import { fetchIssueFromUrl } from "@chesapeake/dn/internal/sdk/github/issue.ts";
import {
  getCurrentRepoFromRemote,
  listIssues,
} from "@chesapeake/dn/internal/sdk/github/github-gql.ts";
import type { AgentSelection } from "@chesapeake/dn/internal/sdk/github/agentHarness.ts";
import {
  extractAgentSelectionFromArgs,
  mergeAgentSelections,
} from "@chesapeake/dn/internal/sdk/github/agentHarness.ts";
import { resolveLocalAgentHarness } from "@chesapeake/dn/internal/sdk/config/localAgent.ts";
import { enforceStrictRfcCorpus } from "@chesapeake/dn/internal/sdk/config/strict.ts";
import { parseMilestoneUrl } from "@chesapeake/dn/internal/sdk/github/milestone.ts";
import { parseFrontmatter } from "@chesapeake/dn/internal/sdk/tasks/frontmatter.ts";
import {
  getStackArtifactPaths,
  markMilestoneStackItemDone,
  parseStackTodoItems,
} from "@chesapeake/dn/internal/sdk/github/stack.ts";
import { isCI } from "@chesapeake/dn/internal/sdk/github/output.ts";
import type { PublishMode } from "@chesapeake/dn/internal/sdk/github/publish.ts";
import { parsePublishMode } from "@chesapeake/dn/internal/sdk/github/publish.ts";
import {
  denoiseTaskToMarkdown,
  validateDenoiseTaskDocument,
} from "@chesapeake/dn/runner/types";
import {
  detectVcs,
  getChangedFiles,
  publishStackProgressUpdate,
} from "@chesapeake/dn/internal/sdk/github/vcs.ts";
import { writeGithubActionVcsOutputs } from "@chesapeake/dn/internal/sdk/github/publish.ts";
import { formatInfo, formatWarning } from "./output.ts";
import type { SandboxFlagValue } from "@chesapeake/dn/internal/sdk/sandbox/resolve.ts";
import {
  extractSandboxFlag,
  resolveSandboxFlagValue,
} from "@chesapeake/dn/internal/sdk/sandbox/cli.ts";
import { resolveSandboxConfig } from "@chesapeake/dn/internal/sdk/sandbox/resolve.ts";
import { runWithSandboxLifecycle } from "@chesapeake/dn/internal/sdk/sandbox/lifecycle.ts";
import { resolveContextFileArgs } from "./contextFiles.ts";
import { parseRepoRef } from "./issue.ts";
import {
  createDnKickstartIssuePayload,
  dispatchDenoiseInvocation,
  resolveDispatchRuntime,
  waitForDenoiseDispatch,
} from "@chesapeake/dn/internal/sdk/denoise/invocation.ts";
import {
  buildCursorCloudKickstartPrompt,
  cursorCloudRepositoryUrlFromIssue,
  DEFAULT_CURSOR_CLOUD_REF,
  parseCursorCloudRef,
  requireCursorApiKey,
  runCursorCloudAgentTracked,
} from "@chesapeake/dn/internal/sdk/github/cursorCloudAgent.ts";
import { readContextFileSections } from "@chesapeake/dn/internal/sdk/github/prompt.ts";

const ISSUE_NUMBER_PATTERN = /^#?\d+$/;

/** CLI-only fields layered on {@link KickstartConfig}. */
type KickstartCliConfig = KickstartConfig & {
  /** Dispatch the work to a durable Cursor Cloud Agent instead of a local harness. */
  cursorCloud: boolean;
  /** Remote Git ref cloned into the Cursor Cloud Agent workspace. */
  cursorCloudRef: string;
  milestoneStackMarkdownPath?: string;
  /** When true with `--complete` and `--milestone`, skip milestone queue y/n prompts in this module. */
  milestoneAutoAdvance?: boolean;
  /** When true with `--milestone`, run the first unchecked stack item, mark it done, and exit. */
  milestoneRunOnce?: boolean;
  /** Path to a denoise task JSON file for ticketless kickstart. */
  denoiseTaskPath?: string;
  /** Denoise milestone task page URL to fetch before kickstart. */
  denoiseTaskUrl?: string;
  /** True when the issue/context was chosen from the todo list or milestone stack. */
  fromQueue?: boolean;
  runtime: string | null;
  wait: boolean;
  repository: string | null;
};

function parseVerbosity(value: string | undefined): "low" | "medium" | "high" {
  if (value === "low" || value === "medium" || value === "high") return value;
  throw new Error(
    `--verbosity requires one of: low, medium, high (received ${
      value ?? "no value"
    }).`,
  );
}

function classifyInput(input: string): {
  issueUrl: string | null;
  contextMarkdownPath?: string;
  denoiseTaskUrl?: string;
} {
  const trimmed = input.trim();
  if (isDenoiseTaskUrl(trimmed)) {
    return {
      issueUrl: null,
      contextMarkdownPath: undefined,
      denoiseTaskUrl: trimmed,
    };
  }
  if (isGitHubIssueUrl(trimmed) || ISSUE_NUMBER_PATTERN.test(trimmed)) {
    return { issueUrl: trimmed, contextMarkdownPath: undefined };
  }
  return { issueUrl: null, contextMarkdownPath: trimmed };
}

/**
 * Parses kickstart-specific arguments
 */
export async function parseKickstartArgs(
  args: string[],
  globalAgent: AgentSelection | null = null,
  globalSandbox: SandboxFlagValue | null = null,
  globalContextFiles: readonly string[] = [],
): Promise<KickstartCliConfig> {
  let input: string | null = null;
  let publish: PublishMode = "none";
  let publishSpecified = false;
  let cursorCloud = false;
  let cursorCloudRef = DEFAULT_CURSOR_CLOUD_REF;
  let cursorCloudRefSpecified = false;
  let allowCrossRepo = false;
  let savedPlanName: string | null = null;
  let workspaceRoot: string | undefined = undefined;
  let milestone: string | undefined = undefined;
  let milestoneAutoAdvance = false;
  let milestoneRunOnce = false;
  let denoiseTaskPath: string | undefined = undefined;
  let steeringPrompt: string | undefined = undefined;
  let verbosity: "low" | "medium" | "high" = "medium";
  let skipPlan = false;
  let planOnly = false;
  let skipReview = false;
  let runtime: string | null = null;
  let wait = false;
  let repository: string | null = null;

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
    if (arg === "--awp") {
      publish = "pr";
      publishSpecified = true;
    } else if (arg === "--publish" && i + 1 < flagArgs.length) {
      publish = parsePublishMode(flagArgs[++i]);
      publishSpecified = true;
    } else if (arg === "--cursor-cloud") {
      cursorCloud = true;
    } else if (arg === "--ref") {
      cursorCloudRef = parseCursorCloudRef(flagArgs[++i]);
      cursorCloudRefSpecified = true;
    } else if (arg === "--allow-cross-repo" || arg === "-A") {
      allowCrossRepo = true;
    } else if (arg === "--complete") {
      milestoneAutoAdvance = true;
    } else if (arg === "--once") {
      milestoneRunOnce = true;
    } else if (arg === "--saved-plan" && i + 1 < flagArgs.length) {
      savedPlanName = flagArgs[++i];
    } else if (arg === "--workspace-root" && i + 1 < flagArgs.length) {
      workspaceRoot = flagArgs[++i];
    } else if (arg === "--milestone" && i + 1 < flagArgs.length) {
      milestone = flagArgs[++i];
    } else if (arg === "--denoise-task" && i + 1 < flagArgs.length) {
      denoiseTaskPath = flagArgs[++i];
    } else if (arg === "--steer") {
      if (i + 1 >= flagArgs.length) {
        throw new Error("--steer requires a value.");
      }
      steeringPrompt = flagArgs[++i];
    } else if (arg === "--verbosity") {
      verbosity = parseVerbosity(flagArgs[++i]);
    } else if (arg === "--skip-plan") {
      skipPlan = true;
    } else if (arg === "--plan-only") {
      planOnly = true;
    } else if (arg === "--skip-review") {
      skipReview = true;
    } else if (arg === "--runtime" && i + 1 < flagArgs.length) {
      runtime = flagArgs[++i];
    } else if (arg === "--wait") {
      wait = true;
    } else if (
      (arg === "--repository" || arg === "-R") && i + 1 < flagArgs.length
    ) {
      repository = flagArgs[++i];
    } else if (arg === "--help" || arg === "-h") {
      showHelp();
      Deno.exit(0);
    } else if (!arg.startsWith("--") && !input) {
      input = arg;
    }
  }

  if (!input) {
    input = Deno.env.get("ISSUE") || null;
  }

  let denoiseTaskMaterialized = false;
  let denoiseTaskFilePath: string | undefined;

  if (denoiseTaskPath) {
    const jsonText = Deno.readTextFileSync(denoiseTaskPath);
    const task = validateDenoiseTaskDocument(JSON.parse(jsonText));
    const markdown = denoiseTaskToMarkdown(task);
    const tmpFile = Deno.makeTempFileSync({
      prefix: "dn-denoise-task-",
      suffix: ".md",
    });
    Deno.writeTextFileSync(tmpFile, markdown);
    denoiseTaskMaterialized = true;
    denoiseTaskFilePath = tmpFile;
  }

  const classified = input ? classifyInput(input) : {
    issueUrl: null as string | null,
    contextMarkdownPath: undefined,
    denoiseTaskUrl: undefined,
  };
  const { issueUrl, contextMarkdownPath, denoiseTaskUrl } =
    denoiseTaskMaterialized
      ? {
        issueUrl: null as string | null,
        contextMarkdownPath: denoiseTaskFilePath,
        denoiseTaskUrl: undefined,
      }
      : classified;

  const environmentWorkspaceRoot = Deno.env.get("WORKSPACE_ROOT");
  const resolvedWorkspaceRoot = workspaceRoot
    ? resolve(workspaceRoot)
    : environmentWorkspaceRoot
    ? resolve(environmentWorkspaceRoot)
    : Deno.cwd();
  try {
    const stat = await Deno.stat(resolvedWorkspaceRoot);
    if (!stat.isDirectory) {
      throw new Error(
        `Workspace root is not a directory: ${resolvedWorkspaceRoot}`,
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Workspace root")) {
      throw error;
    }
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(`Workspace root not found: ${resolvedWorkspaceRoot}`);
    }
    throw new Error(
      `Unable to use workspace root ${resolvedWorkspaceRoot}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const agentSelection = await resolveLocalAgentHarness({
    repoRoot: resolvedWorkspaceRoot,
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
  if (cursorCloud) {
    if (publishSpecified && publish !== "pr") {
      throw new Error(
        "--cursor-cloud requires --publish pr; none and direct are available only for local CLI execution.",
      );
    }
    publish = "pr";
  }

  if (skipPlan && planOnly) {
    throw new Error("--skip-plan and --plan-only cannot be combined.");
  }

  const saveCtx = Deno.env.get("SAVE_CTX") === "1";

  return {
    publish,
    agentHarness,
    ...(agentSelection.model ? { agentModel: agentSelection.model } : {}),
    ...(agentSelection.thinking
      ? { agentThinking: agentSelection.thinking }
      : {}),
    allowCrossRepo,
    issueUrl,
    contextMarkdownPath,
    saveCtx,
    savedPlanName,
    workspaceRoot: resolvedWorkspaceRoot,
    milestone,
    ...(milestoneAutoAdvance ? { milestoneAutoAdvance: true } : {}),
    ...(milestoneRunOnce ? { milestoneRunOnce: true } : {}),
    sandboxFlag,
    cursorCloud,
    cursorCloudRef,
    ...(denoiseTaskPath ? { denoiseTaskPath } : {}),
    ...(denoiseTaskUrl ? { denoiseTaskUrl } : {}),
    ...(steeringPrompt !== undefined ? { steeringPrompt } : {}),
    ...(contextFiles.length > 0 ? { contextFiles } : {}),
    verbosity,
    skipPlan,
    planOnly,
    skipReview,
    runtime,
    wait,
    repository,
  };
}

async function runKickstartRemoteDispatch(
  config: KickstartCliConfig,
): Promise<void> {
  if (config.runtime == null) {
    throw new Error("Internal error: remote kickstart requires --runtime.");
  }
  if (config.cursorCloud) {
    throw new Error("--runtime cannot be combined with --cursor-cloud.");
  }
  let owner: string;
  let repo: string;
  if (config.repository != null) {
    const parsed = parseRepoRef(config.repository);
    if (!parsed) {
      throw new Error(
        `Invalid --repository "${config.repository}". Use owner/repo.`,
      );
    }
    owner = parsed.owner;
    repo = parsed.repo;
  } else {
    const remote = await getCurrentRepoFromRemote();
    owner = remote.owner;
    repo = remote.repo;
  }
  const agentLabel = config.agentModel
    ? `${config.agentHarness}:${config.agentModel}`
    : config.agentHarness;
  let issueUrl: string | undefined;
  let issueNumber: number | undefined;
  if (config.denoiseTaskUrl?.trim()) {
    issueUrl = config.denoiseTaskUrl.trim();
  } else if (config.issueUrl?.trim()) {
    const trimmed = config.issueUrl.trim();
    if (isDenoiseTaskUrl(trimmed) || isGitHubIssueUrl(trimmed)) {
      issueUrl = trimmed;
    } else if (ISSUE_NUMBER_PATTERN.test(trimmed)) {
      issueNumber = Number(trimmed.replace(/^#/, ""));
    } else {
      throw new Error(
        "--runtime kickstart requires a GitHub issue URL, issue number, or Denoise task URL.",
      );
    }
  } else {
    throw new Error(
      "--runtime kickstart requires an issue URL or number argument.",
    );
  }
  const payload = createDnKickstartIssuePayload({
    ...(issueUrl != null ? { issueUrl } : {}),
    ...(issueNumber != null ? { issueNumber } : {}),
    agent: agentLabel,
    publish: config.publish,
    ...(config.publish === "pr" ? { awp: true } : {}),
    steer: config.steeringPrompt,
    verbosity: config.verbosity,
    pauseAfter: config.planOnly ? "plan" : undefined,
    skipPlan: config.skipPlan ? true : undefined,
    planFile: config.savedPlanName
      ? `plans/${config.savedPlanName}.plan.md`
      : undefined,
  });
  const resolvedRuntime = await resolveDispatchRuntime(
    config.runtime,
    owner,
    repo,
  );
  const { dispatch_id } = await dispatchDenoiseInvocation({
    owner,
    repo,
    eventType: "dn.kickstart_issue",
    payload,
    runtime: resolvedRuntime,
    executionRepository: `${owner}/${repo}`,
  });
  formatInfo(`Queued kickstart dispatch ${dispatch_id}.`);
  if (!config.wait) return;
  const terminal = await waitForDenoiseDispatch(dispatch_id);
  formatInfo(
    `Kickstart dispatch ${dispatch_id} finished with status ${
      terminal.status ?? "unknown"
    }.`,
  );
  if (terminal.status === "failed") {
    throw new Error(terminal.error ?? "Kickstart dispatch failed.");
  }
}

/**
 * Shows help for kickstart subcommand
 */
function showHelp(): void {
  console.log("dn kickstart - Run full kickstart workflow\n");
  console.log("Usage:");
  console.log(
    "  dn kickstart [options] <issue_url_or_number_or_markdown_file>\n",
  );
  console.log(
    "Argument: GitHub issue URL, issue number for current repo, or path to a .md file.",
  );
  console.log(
    "A path to a markdown file uses that file as context (no GitHub fetch). AWP is not used when context is from a file.\n",
  );
  console.log("Options:");
  console.log(
    "  --publish <none|pr|direct> How to publish changes (default: none)",
  );
  console.log(
    "  --runtime <id>             Queue on a managed runtime (local, github_actions, device_runner:…, exe_dev:…)",
  );
  console.log(
    "  --repository, -R <slug>    Planning repository for remote dispatch",
  );
  console.log(
    "  --wait                     Block until the remote invocation finishes",
  );
  console.log(
    "  --awp                    Alias for --publish pr (branches, commits, PRs)",
  );
  console.log(
    "  --allow-cross-repo, -A   Allow issues from a different repo; AWP lands in this workspace",
  );
  console.log(
    "  --steer <prompt>         Append supplemental operator guidance to agent prompts",
  );
  console.log(
    "  --context-file <path>    Include a file in agent prompt context (repeatable; also a global flag)",
  );
  console.log(
    "  --verbosity <low|medium|high>  Plan prompt detail level (default: medium)",
  );
  console.log(
    "  --skip-plan              Skip plan generation and run the implementation phase",
  );
  console.log(
    "  --skip-review            Skip the post-implement review pass",
  );
  console.log(
    "  --plan-only              Stop after the plan phase for remote review",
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
  console.log(
    "  --sandbox <none|docker|exe.dev>  Sandbox provider (global --sandbox also supported)",
  );
  console.log(
    "  --milestone <url-or-num>  Use milestone-linked stack file (plans/{owner}_{repo}_{milestone}.stack.md)",
  );
  console.log(
    "  --complete               With --milestone only: run all unchecked stack tasks without y/n prompts (requires --publish pr|direct)",
  );
  console.log(
    "  --once                   With --milestone only: run one unchecked stack task without y/n prompts",
  );
  console.log("  --saved-plan <name>      Use a specific plan name");
  console.log("  --workspace-root <path>  Workspace root directory");
  console.log(
    "  --denoise-task <file>    Materialize a denoise task JSON file as context (no GitHub fetch)",
  );
  console.log(
    "  <denoise_task_url>       https://denoise.cloud/milestone/.../task/... (fetches task; GitHub issue if linked)",
  );
  console.log("  --help, -h               Show this help message\n");
  console.log("Environment variables:");
  console.log("  WORKSPACE_ROOT           Workspace root directory");
  console.log(
    "  ISSUE                    Issue URL, issue number, or path to markdown file (alternative to positional)",
  );
  console.log("  SAVE_CTX                 Set to '1' to preserve debug files");
  console.log(
    "  EDITOR                   Open agent-generated drafts for review in attended runs (kickstart plans; e.g. 'code --wait' or vim)",
  );
  console.log(
    "  CURSOR_ENABLED           Set to '1' to use Cursor agent",
  );
  console.log(
    "  CLAUDE_ENABLED           Set to '1' to use Claude Code (not with CURSOR_ENABLED)\n",
  );
  console.log("  CODEX_ENABLED            Set to '1' to use Codex CLI\n");
  console.log(
    "  COPILOT_ENABLED          Set to '1' to use GitHub Copilot CLI\n",
  );
  console.log("Examples:");
  console.log("  dn kickstart https://github.com/owner/repo/issues/123");
  console.log("  dn kickstart 123");
  console.log("  dn kickstart spec.md");
  console.log("  dn kickstart --milestone 42");
  console.log(
    "  dn kickstart --publish pr --milestone 42 --complete  # chain every unchecked stack item",
  );
  console.log(
    "  dn kickstart --awp --milestone 42 --once # one queued issue for CI",
  );
  console.log("  dn --agent cursor kickstart --awp <issue_url_or_number>");
  console.log(
    "  dn kickstart --cursor-cloud --publish pr <issue_url_or_number>",
  );
  console.log("  dn --agent claude kickstart --awp <issue_url_or_number>");
  console.log(
    "  dn kickstart --agent codex:gpt-5.4 --awp <issue_url_or_number>",
  );
  console.log(
    "  dn kickstart --denoise-task task.json               # ticketless from JSON",
  );
  console.log(
    "  dn kickstart --awp --denoise-task task.json         # ticketless with PR",
  );
  console.log(
    "  dn kickstart https://denoise.cloud/milestone/<id>/task/<id>",
  );
  console.log("  ISSUE=<issue_url_or_number> dn kickstart");
  console.log(
    '  dn kickstart --steer "Focus on the parser and add regression tests" 123',
  );
  console.log(
    "  dn kickstart --context-file notes.md --context-file src/parser.ts 123",
  );
}

async function dispatchCursorCloudKickstart(
  config: KickstartCliConfig,
): Promise<void> {
  if (config.publish !== "pr") {
    throw new Error(
      "--cursor-cloud requires --publish pr; none and direct are available only for local CLI execution.",
    );
  }
  requireCursorApiKey();
  const issueRepositoryUrl = cursorCloudRepositoryUrlFromIssue(
    config.issueUrl,
  );
  let repositoryUrl: string;
  if (issueRepositoryUrl) {
    repositoryUrl = issueRepositoryUrl;
  } else {
    const repo = await getCurrentRepoFromRemote();
    repositoryUrl = `https://github.com/${repo.owner}/${repo.repo}.git`;
  }

  let context = config.issueUrl ? `GitHub issue: ${config.issueUrl}` : "";
  if (config.contextMarkdownPath) {
    context = await Deno.readTextFile(config.contextMarkdownPath);
  }
  if (!context) {
    throw new Error(
      "--cursor-cloud requires an issue or markdown context file.",
    );
  }

  const autoCreatePr = config.publish === "pr";
  const contextFileSections = await readContextFileSections(
    config.contextFiles,
  );
  const result = await runCursorCloudAgentTracked({
    prompt: buildCursorCloudKickstartPrompt(
      context,
      autoCreatePr,
      config.steeringPrompt,
      contextFileSections,
    ),
    repository: { url: repositoryUrl, startingRef: config.cursorCloudRef },
    autoCreatePr,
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

function promptYesNo(message: string, defaultNo = true): boolean {
  const suffix = defaultNo ? " (y/n): " : " (y/n): ";
  const answer = prompt(message + suffix)?.trim().toLowerCase();
  if (!answer) return !defaultNo;
  return answer === "y" || answer === "yes";
}

/**
 * No-ticket flow: read list first; if it has an unchecked item, use it (one "Proceed?" prompt).
 * Only if list is empty, prompt to search repo, then score and write list.
 */
async function runNoTicketFlow(
  config: KickstartCliConfig,
): Promise<KickstartCliConfig | null> {
  const workspaceRoot = config.workspaceRoot ??
    Deno.env.get("WORKSPACE_ROOT") ?? Deno.cwd();

  if (config.milestone) {
    const parsedUrl = parseMilestoneUrl(config.milestone);
    const milestoneNum = config.milestone.match(/^\d+$/)
      ? parseInt(config.milestone, 10)
      : parsedUrl?.number;
    if (!milestoneNum) {
      console.error(
        `Invalid milestone: ${config.milestone}. Provide a milestone URL or number.`,
      );
      return null;
    }

    const repoRef = parsedUrl ?? await getCurrentRepoFromRemote();
    const planPath = getStackArtifactPaths(
      workspaceRoot,
      repoRef.owner,
      repoRef.repo,
      milestoneNum,
    ).markdownPath;

    try {
      const content = await Deno.readTextFile(planPath);
      const { frontmatter, body } = parseFrontmatter(content);

      const items: TaskListItem[] = parseStackTodoItems(body);

      const list = { meta: frontmatter, items };
      const suggested = firstUnchecked(list);

      if (!suggested) {
        console.log(`No unchecked items in ${planPath}.`);
        console.log(
          "Run 'dn init stack --milestone <num>' to refresh the list.",
        );
        return null;
      }

      const ref = suggested.ref;
      if (
        !config.milestoneAutoAdvance &&
        !config.milestoneRunOnce &&
        !promptYesNo(`Proceed with ${ref}?`)
      ) {
        console.error("Cancelled.");
        return null;
      }

      return {
        ...config,
        issueUrl: ref,
        contextMarkdownPath: undefined,
        milestoneStackMarkdownPath: planPath,
        fromQueue: true,
      };
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) {
        console.error(`Plan file not found: ${planPath}`);
        console.error(
          "Run 'dn init stack <num-or-url>' first to create it.",
        );
        return null;
      }
      throw e;
    }
  }

  let list = await readTodoList();
  let suggested = firstUnchecked(list);

  if (!suggested) {
    if (
      !promptYesNo("List is empty. Search this repo for a ticket to suggest?")
    ) {
      console.error(
        "Pass an issue URL, issue number, or path to a markdown file (or set ISSUE). Add items to ~/.dn/todo.md or run dn tidy.",
      );
      return null;
    }
    const { owner, repo } = await getCurrentRepoFromRemote();
    const issues = await listIssues(owner, repo, { state: "open", limit: 5 });
    const withBodies = await Promise.all(
      issues.map(async (i) => {
        const data = await fetchIssueFromUrl(i.url);
        return { ref: i.url, title: data.title, body: data.body };
      }),
    );
    const planPaths: { ref: string; title: string }[] = [];
    try {
      const plansDir = `${workspaceRoot}/plans`;
      const dir = await Deno.readDir(plansDir);
      for await (const e of dir) {
        if (e.isFile && e.name.endsWith(".plan.md")) {
          const path = `plans/${e.name}`;
          const content = await Deno.readTextFile(`${plansDir}/${e.name}`)
            .catch(() => "");
          const titleMatch = content.match(/^#\s+(.+)$/m);
          planPaths.push({
            ref: path,
            title: titleMatch ? titleMatch[1] : path,
          });
        }
      }
    } catch {
      // no plans dir
    }

    const scoring = await runScoring(
      workspaceRoot,
      withBodies,
      planPaths,
      config.agentHarness,
    );
    const scoredItems: TaskListItem[] = scoring.scored
      .filter((s) => !s.disqualified && s.score != null)
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .map((s) => {
        const issue = withBodies.find((i) => i.ref === s.ref) ??
          planPaths.find((p) => p.ref === s.ref);
        return {
          checked: false,
          score: s.score,
          ref: s.ref,
          title: issue?.title ?? s.reason,
        };
      });
    list = {
      meta: {
        repo: `${owner}/${repo}`,
        updated: new Date().toISOString().slice(0, 10),
      },
      items: scoredItems,
    };
    await writeTodoList(list);
    suggested = firstUnchecked(list);
  }

  if (!suggested) {
    console.error(
      "No suggested task. Add items to ~/.dn/todo.md or pass a ticket.",
    );
    return null;
  }

  const ref = suggested.ref;
  if (!promptYesNo(`Proceed with ${ref}?`)) {
    console.error("Cancelled.");
    return null;
  }

  const nativeId = nativeTaskIdFromRef(ref);
  if (nativeId) {
    const doc = await getNativeTask(nativeId);
    if (!doc) {
      console.error(`Native task not found in task list: ${nativeId}`);
      return null;
    }
    const tmpFile = materializeDenoiseTaskDocument(doc);
    return {
      ...config,
      issueUrl: null,
      contextMarkdownPath: tmpFile,
      fromQueue: true,
    };
  }

  const { issueUrl, contextMarkdownPath } = classifyInput(ref);
  return {
    ...config,
    issueUrl: issueUrl ?? null,
    contextMarkdownPath,
    fromQueue: true,
  };
}

/**
 * Warns when a publish:none kickstart would stack onto an existing dirty tree
 * that already has a plan file — `dn land` only targets one plan at a time.
 */
async function warnStackedUnlandedWork(repoRoot: string): Promise<void> {
  const previousCwd = Deno.cwd();
  try {
    Deno.chdir(repoRoot);
    const plansDir = `${repoRoot}/plans`;
    let planCount = 0;
    for await (const entry of Deno.readDir(plansDir)) {
      if (
        entry.isFile &&
        entry.name.endsWith(".plan.md") &&
        !entry.name.includes(".test.")
      ) {
        planCount++;
      }
    }
    if (planCount === 0) return;

    const vcsContext = await detectVcs();
    if (!vcsContext) return;
    const changed = await getChangedFiles(vcsContext.vcs);
    if (changed.length === 0) return;

    console.warn(
      formatWarning(
        `Workspace already has uncommitted changes and ${planCount} plan file(s). ` +
          "`dn land` targets one plan at a time; stacked kickstarts can mis-attribute commits. " +
          "Run `dn land` first, or use `--publish pr|direct` for per-issue publish.",
      ),
    );
  } catch {
    // Non-blocking advisory only
  } finally {
    try {
      Deno.chdir(previousCwd);
    } catch {
      // ignore restore failures
    }
  }
}

/** Write a validated {@link DenoiseTaskDocument} to a temp `.md` kickstart context file. */
function materializeDenoiseTaskDocument(
  taskDocument: unknown,
): string {
  const task = validateDenoiseTaskDocument(taskDocument);
  const markdown = denoiseTaskToMarkdown(task);
  const tmpFile = Deno.makeTempFileSync({
    prefix: "dn-denoise-task-",
    suffix: ".md",
  });
  Deno.writeTextFileSync(tmpFile, markdown);
  return tmpFile;
}

/**
 * When `config.denoiseTaskUrl` is set, fetch the task ref from Denoise and
 * rewrite config to either a GitHub `issueUrl` (linked tasks) or a temp
 * markdown path (native tasks), matching `--denoise-task` behavior.
 */
async function resolveDenoiseTaskUrlOnConfig(
  config: KickstartCliConfig,
): Promise<KickstartCliConfig> {
  if (!config.denoiseTaskUrl) return config;
  const parsed = parseDenoiseTaskUrl(config.denoiseTaskUrl);
  if (!parsed) {
    throw new Error(`Invalid Denoise task URL: ${config.denoiseTaskUrl}`);
  }
  const token = await resolveGitHubToken();
  const ref = await fetchDenoiseTaskRefFromParsed(parsed, {
    githubToken: token,
  });
  if (ref.github_issue) {
    return {
      ...config,
      issueUrl: ref.github_issue.url,
      contextMarkdownPath: undefined,
      denoiseTaskUrl: undefined,
    };
  }
  const tmpFile = materializeDenoiseTaskDocument(ref.task_document);
  return {
    ...config,
    issueUrl: null,
    contextMarkdownPath: tmpFile,
    denoiseTaskUrl: undefined,
  };
}

/**
 * Handles the kickstart subcommand
 */
export async function handleKickstart(
  args: string[],
  globalAgent: AgentSelection | null = null,
  globalSandbox: SandboxFlagValue | null = null,
  globalContextFiles: readonly string[] = [],
): Promise<void> {
  let config: KickstartCliConfig;
  try {
    config = await parseKickstartArgs(
      args,
      globalAgent,
      globalSandbox,
      globalContextFiles,
    );
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    Deno.exit(1);
  }

  try {
    config = await resolveDenoiseTaskUrlOnConfig(config);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    Deno.exit(1);
  }

  if (config.runtime != null) {
    try {
      await runKickstartRemoteDispatch(config);
      return;
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      Deno.exit(1);
    }
  }

  if (config.milestoneAutoAdvance) {
    if (!config.milestone) {
      console.error(
        "--complete requires --milestone <number-or-url>.",
      );
      Deno.exit(1);
    }
    if (config.publish === "none") {
      console.error(
        "--complete requires --publish pr or --publish direct so each stack item is published before the next (dn land only targets one plan at a time).",
      );
      Deno.exit(1);
    }
    if (config.issueUrl || config.contextMarkdownPath) {
      console.error(
        "--complete only applies when no issue argument or ISSUE is set (use `dn kickstart --milestone …` alone to pick from the stack file).",
      );
      Deno.exit(1);
    }
  }
  if (config.milestoneRunOnce) {
    if (!config.milestone) {
      console.error(
        "--once requires --milestone <number-or-url>.",
      );
      Deno.exit(1);
    }
    if (config.milestoneAutoAdvance) {
      console.error("--once cannot be combined with --complete.");
      Deno.exit(1);
    }
    if (config.issueUrl || config.contextMarkdownPath) {
      console.error(
        "--once only applies when no issue argument or ISSUE is set (use `dn kickstart --milestone … --once` to pick from the stack file).",
      );
      Deno.exit(1);
    }
  }

  if (!config.issueUrl && !config.contextMarkdownPath) {
    const resolved = await runNoTicketFlow(config);
    if (!resolved) Deno.exit(1);
    config = resolved;
  }

  if (config.contextMarkdownPath) {
    try {
      const resolved = await Deno.realPath(config.contextMarkdownPath);
      const stat = await Deno.stat(resolved);
      if (!stat.isFile) {
        console.error(`Error: Not a file: ${config.contextMarkdownPath}`);
        Deno.exit(1);
      }
      config = { ...config, contextMarkdownPath: resolved };
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) {
        console.error(
          `Error: Markdown file not found: ${config.contextMarkdownPath}`,
        );
      } else {
        console.error(e instanceof Error ? e.message : String(e));
      }
      Deno.exit(1);
    }
  }

  const repoRoot = config.workspaceRoot ?? Deno.cwd();
  try {
    const stat = await Deno.stat(repoRoot);
    if (!stat.isDirectory) {
      throw new Error(`Workspace root is not a directory: ${repoRoot}`);
    }
  } catch (error) {
    console.error(
      error instanceof Deno.errors.NotFound
        ? `Workspace root not found: ${repoRoot}`
        : error instanceof Error
        ? error.message
        : String(error),
    );
    Deno.exit(1);
  }
  try {
    await enforceStrictRfcCorpus(repoRoot);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    Deno.exit(1);
  }

  if (config.cursorCloud) {
    try {
      await dispatchCursorCloudKickstart(config);
      return;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      Deno.exit(1);
    }
  }

  for (;;) {
    if (config.publish === "none") {
      await warnStackedUnlandedWork(repoRoot);
    }
    const { provider, config: sandboxConfig } = await resolveSandboxConfig(
      repoRoot,
      config.sandboxFlag,
    );
    if (
      provider === "exe.dev" &&
      (config.publish !== "pr" || config.issueUrl === null)
    ) {
      console.error(
        "exe.dev sandbox kickstart runs require a GitHub issue and --publish pr so remote work is persisted on a topic branch.",
      );
      Deno.exit(1);
    }
    const currentRef = config.issueUrl ?? config.contextMarkdownPath;
    const stackPathForRun = config.milestoneStackMarkdownPath;
    let originalStackContent: string | undefined;
    let stackProgressIncludedInPr = false;
    if (config.publish === "pr" && stackPathForRun && currentRef) {
      originalStackContent = await Deno.readTextFile(stackPathForRun);
      await markMilestoneStackItemDone(stackPathForRun, currentRef);
      stackProgressIncludedInPr = true;
    }
    try {
      await runWithSandboxLifecycle(
        { repoRoot, config: sandboxConfig, provider },
        async () => {
          await runFullKickstart(config);
        },
      );
    } catch (error) {
      if (originalStackContent !== undefined && stackPathForRun) {
        await Deno.writeTextFile(stackPathForRun, originalStackContent);
      }
      console.error(error instanceof Error ? error.message : String(error));
      Deno.exit(1);
    }

    const ref = config.issueUrl ?? config.contextMarkdownPath;
    if (!ref) break;

    const isBatchQueue = Boolean(
      (config.milestoneAutoAdvance || config.milestoneRunOnce) &&
        config.milestoneStackMarkdownPath,
    );

    // Attended runs: silent exit. Closing/checkoff is left to dn land,
    // --publish, dn task done, or --once/--complete automation.
    if (!isBatchQueue) {
      if (config.publish === "none" && config.fromQueue) {
        if (config.milestoneStackMarkdownPath) {
          console.log(
            formatInfo(
              "Queue item left unchecked. After reviewing and landing, update the milestone stack (or re-run with --once/--complete --publish).",
            ),
          );
        } else {
          console.log(
            formatInfo(
              "Queue item left unchecked. After reviewing and landing, run `dn task done` to check it off and close the GitHub issue if applicable.",
            ),
          );
        }
      }
      Deno.exit(0);
    }

    const stackPath = config.milestoneStackMarkdownPath;
    if (!stackPath) {
      Deno.exit(0);
    }

    try {
      const shouldPublishStack = config.publish !== "none" || isCI();
      if (stackProgressIncludedInPr) {
        console.log(
          "Milestone stack progress is included in the implementation PR.",
        );
      } else if (shouldPublishStack) {
        const stackRepoRoot = config.workspaceRoot ?? Deno.cwd();
        const stackResult = await publishStackProgressUpdate(
          stackRepoRoot,
          stackPath,
          ref,
          `dn: mark milestone stack item done (${ref})`,
        );
        await writeGithubActionVcsOutputs({
          ...stackResult,
          publishMode: "direct",
        });
        console.log(
          `Published stack progress to ${stackResult.branchName} (${
            stackResult.commitSha.slice(0, 7)
          }).`,
        );
      } else {
        await markMilestoneStackItemDone(stackPath, ref);
      }
      const gh = await resolveGitHubRef(ref);
      if (gh) {
        await completeGitHubIssueForRef(gh, {
          closeComment: "Completed via dn kickstart",
        });
      }
      if (config.milestoneRunOnce) {
        if (!shouldPublishStack) {
          console.log(
            "Completed one milestone stack task. Commit the updated stack file when ready.",
          );
        } else {
          console.log("Completed one milestone stack task.");
        }
        Deno.exit(0);
      }
      const stackContent = await Deno.readTextFile(stackPath);
      const { body } = parseFrontmatter(stackContent);
      const stackItems = parseStackTodoItems(body);
      const next = firstUnchecked({ meta: {}, items: stackItems });
      if (!next) {
        if (!shouldPublishStack) {
          console.log(
            "No more unchecked tasks in this milestone stack. Commit the updated stack file when ready.",
          );
        } else {
          console.log("No more unchecked tasks in this milestone stack.");
        }
        Deno.exit(0);
      }
      // --complete: auto-advance without prompts
      const { issueUrl, contextMarkdownPath } = classifyInput(next.ref);
      config = {
        ...config,
        issueUrl: issueUrl ?? null,
        contextMarkdownPath,
        milestoneStackMarkdownPath: stackPath,
        fromQueue: true,
      };
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      Deno.exit(1);
    }

    if (config.contextMarkdownPath) {
      try {
        const resolved = await Deno.realPath(config.contextMarkdownPath);
        const stat = await Deno.stat(resolved);
        if (!stat.isFile) {
          console.error(`Error: Not a file: ${config.contextMarkdownPath}`);
          Deno.exit(1);
        }
        config = { ...config, contextMarkdownPath: resolved };
      } catch (e) {
        if (e instanceof Deno.errors.NotFound) {
          console.error(
            `Error: Markdown file not found: ${config.contextMarkdownPath}`,
          );
        } else {
          console.error(e instanceof Error ? e.message : String(e));
        }
        Deno.exit(1);
      }
    }
  }

  Deno.exit(0);
}
