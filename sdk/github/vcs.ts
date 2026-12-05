// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import {
  changeWorkingDirectory,
  getEnvironmentVariable,
  getWorkingDirectory,
} from "../runtime/environment.ts";
import { $ } from "@david/dax";
import { formatSummary } from "../archive/format.ts";
import { githubApiUrl } from "./endpoints.ts";
import { getCurrentRepoFromRemote, getDefaultBranch } from "./github-gql.ts";
import type { IssueData } from "./issue.ts";
import { isUnattended } from "./output.ts";
import type { PublishMode, PublishResult } from "./publish.ts";
import { resolveGitHubToken } from "./token.ts";

/**
 * Represents the Git/Sapling version control context for branch operations.
 */
export interface GitContext {
  /** The version control system being used */
  vcs: "git" | "sapling";
  /** The name of the branch created for this issue */
  branchName: string;
  /** The branch that was active before creating the new branch */
  previousBranch: string;
}

/**
 * Detects which version control system is available in the current directory.
 * Checks for Sapling (sl) first, then falls back to Git.
 *
 * @returns Promise resolving to a minimal GitContext with VCS type detected,
 *          or `null` if neither git nor sapling is available
 */
export async function detectVcs(): Promise<GitContext | null> {
  // Check for sapling first, then git
  try {
    await $`sl root`.quiet();
    return { vcs: "sapling", branchName: "", previousBranch: "" };
  } catch {
    try {
      await $`git rev-parse --show-toplevel`.quiet();
      return { vcs: "git", branchName: "", previousBranch: "" };
    } catch {
      return null;
    }
  }
}

/**
 * Prefix for branches created by kickstart.
 * Used to identify auto-generated branches where force push is safe.
 */
export const KICKSTART_BRANCH_PREFIX = "kickstart/";

/**
 * Generates a suggested branch name from issue data.
 * Format: `kickstart/issue_{number}_{slug}` where slug is derived from the issue title.
 *
 * @param issueData - Issue data used to generate the branch name
 * @returns Suggested branch name with kickstart prefix
 */
export function generateBranchName(issueData: IssueData): string {
  const issueSlug = issueData.title
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .substring(0, 50);
  return `${KICKSTART_BRANCH_PREFIX}issue_${issueData.number}_${issueSlug}`;
}

/**
 * Prompts the user for a branch/bookmark name with a suggested default.
 *
 * @param suggestedName - The suggested branch name
 * @param vcs - The version control system ("git" or "sapling")
 * @returns Promise resolving to the branch name chosen by the user
 */
export function promptForBranchName(
  suggestedName: string,
  vcs: "git" | "sapling",
): string {
  const vcsTerm = vcs === "sapling" ? "bookmark" : "branch";
  console.log(`\nSuggested ${vcsTerm} name: ${suggestedName}`);
  const input = prompt(
    `Enter ${vcsTerm} name (or press Enter to use suggested): `,
  );

  if (!input || input.trim() === "") {
    return suggestedName;
  }

  return input.trim();
}

/**
 * Verifies that the working tree is clean (no uncommitted changes).
 * Excludes `.cursor/debug.log` from the check as it's a debug file.
 *
 * @param vcs - The version control system to use ("git" or "sapling")
 * @throws Error if there are uncommitted changes in the working tree
 */
export async function checkWorkingTreeClean(
  vcs: "git" | "sapling",
): Promise<void> {
  if (vcs === "sapling") {
    const changes = await $`sl status --no-status`.text();
    const filtered = changes
      .split("\n")
      .filter((line) => !line.includes(".cursor/debug.log"))
      .filter((line) => line.trim().length > 0);
    if (filtered.length > 0) {
      throw new Error(
        "Working tree is not clean. Please commit or shelve changes first.",
      );
    }
  } else {
    const changes = await $`git status --porcelain`.text();
    const filtered = changes
      .split("\n")
      .filter((line) => !line.includes(".cursor/debug.log"))
      .filter((line) => line.trim().length > 0);
    if (filtered.length > 0) {
      throw new Error(
        "Working tree is not clean. Please commit or stash changes first.",
      );
    }
  }
}

/**
 * Prompts the user to choose between using the current bookmark/branch or creating a new one.
 *
 * @param currentBranch - The current branch/bookmark name
 * @param vcs - The version control system ("git" or "sapling")
 * @returns Promise resolving to `true` if user wants to use current, `false` to create new
 */
function promptUseCurrentOrNew(
  currentBranch: string,
  vcs: "git" | "sapling",
): boolean {
  const vcsTerm = vcs === "sapling" ? "bookmark" : "branch";
  console.log(`\nCurrent ${vcsTerm}: ${currentBranch}`);
  const input = prompt(
    `Use current ${vcsTerm} [${currentBranch}]? (y/N): `,
  );

  // Default to creating new if empty or invalid input
  if (!input || input.trim() === "") {
    return false;
  }

  const normalized = input.trim().toLowerCase();
  return normalized === "y" || normalized === "yes";
}

/**
 * Prepares the version control state for processing an issue in awp mode.
 * - Gets the current branch/bookmark
 * - Prompts user whether to use current bookmark or create new one
 * - If creating new: prompts for branch name (with suggestion) and creates it
 * - If using current: uses the current bookmark/branch
 *
 * @param issueData - Issue data used to generate the suggested branch name. Must not be null.
 * @returns Promise resolving to GitContext with branch information
 * @throws Error if VCS is not available, working tree is not clean, or branch already exists
 */
export async function prepareVcsStateInteractive(
  issueData: IssueData | null,
): Promise<GitContext> {
  const vcsContext = await detectVcs();
  if (!vcsContext) {
    throw new Error("Neither sapling (sl) nor git found in PATH");
  }

  console.log(`Using ${vcsContext.vcs}`);

  // Get current branch/bookmark
  let currentBranch: string;
  if (vcsContext.vcs === "sapling") {
    // Sapling doesn't have --active flag, so parse output to find active bookmark (marked with *)
    const bookmarksOutput = await $`sl bookmarks`.text();
    const activeLine = bookmarksOutput
      .split("\n")
      .find((line) => line.trim().startsWith("*"));
    if (activeLine) {
      // Extract bookmark name: line format is " * bookmark-name    commit-hash"
      const match = activeLine.match(/\*\s+(\S+)/);
      currentBranch = match ? match[1] : "default";
    } else {
      currentBranch = "default";
    }
  } else {
    const currentBranchOutput = await $`git branch --show-current`.text();
    currentBranch = currentBranchOutput.trim() || "main";
  }

  // Prompt user whether to use current bookmark or create new one
  const useCurrent = await promptUseCurrentOrNew(
    currentBranch,
    vcsContext.vcs,
  );

  let branchName: string;
  let previousBranch: string;

  if (useCurrent) {
    // Use the current bookmark/branch
    branchName = currentBranch;
    previousBranch = currentBranch;
    console.log(
      `Using current ${
        vcsContext.vcs === "sapling" ? "bookmark" : "branch"
      }: ${branchName}`,
    );
  } else {
    // Generate and prompt for new branch name
    if (!issueData) {
      throw new Error("Issue data required to create branch name");
    }

    const suggestedName = generateBranchName(issueData);
    branchName = await promptForBranchName(suggestedName, vcsContext.vcs);
    previousBranch = currentBranch;

    // Create branch/bookmark
    if (vcsContext.vcs === "sapling") {
      // Check if bookmark already exists
      const bookmarksOutput = await $`sl bookmarks`.text();
      const bookmarkExists = bookmarksOutput
        .split("\n")
        .some((line) => {
          const match = line.match(/^\s*\*?\s+(\S+)/);
          return match && match[1] === branchName;
        });
      if (bookmarkExists) {
        throw new Error(
          `Bookmark ${branchName} already exists. Please delete it or use a different name.`,
        );
      }
      await $`sl bookmark ${branchName}`;
    } else {
      // Check if branch already exists
      try {
        await $`git show-ref --verify --quiet refs/heads/${branchName}`.quiet();
        throw new Error(
          `Branch ${branchName} already exists. Please delete it or use a different name.`,
        );
      } catch (error) {
        if (
          error instanceof Error && error.message.includes("already exists")
        ) {
          throw error;
        }
        // Branch doesn't exist, create it
      }
      await $`git checkout -b ${branchName}`;
    }
  }

  return {
    vcs: vcsContext.vcs,
    branchName,
    previousBranch,
  };
}

/**
 * Checks if there are any changes in the working tree after opencode execution.
 *
 * @param vcs - The version control system to use ("git" or "sapling")
 * @returns Promise resolving to `true` if there are changes, `false` otherwise
 */
export async function checkForChanges(
  vcs: "git" | "sapling",
): Promise<boolean> {
  if (vcs === "sapling") {
    const changes = await $`sl status --no-status`.text();
    return changes.trim().length > 0;
  } else {
    const changes = await $`git status --porcelain`.text();
    return changes.trim().length > 0;
  }
}

/**
 * Gets a list of changed files from the working tree.
 *
 * @param vcs - The version control system to use ("git" or "sapling")
 * @returns Promise resolving to array of changed file paths
 */
export async function getChangedFiles(
  vcs: "git" | "sapling",
): Promise<string[]> {
  let files: string[] = [];
  if (vcs === "sapling") {
    const statusOutput = await $`sl status --no-status`.text();
    files = statusOutput
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => line.trim().replace(/^[MADRC?]+\s+/, "").trim())
      .filter((file) => !file.includes(".cursor/debug.log"));
  } else {
    const statusOutput = await $`git status --porcelain`.text();
    files = statusOutput
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => line.trim().replace(/^[MADRC?]+\s+/, "").trim())
      .filter((file) => !file.includes(".cursor/debug.log"));
  }

  return files;
}

/**
 * Collects workspace change summary and full diff text without printing.
 * Disables pager to avoid hanging in headless mode.
 *
 * @param vcs - The version control system to use ("git" or "sapling")
 * @returns Promise resolving to changed files, diffstat, and full diff text
 */
export async function showChanges(
  vcs: "git" | "sapling",
): Promise<{ files: string[]; stat: string; diff: string }> {
  let stat: string;
  let diff: string;

  if (vcs === "sapling") {
    // Disable pager for sapling by setting PAGER=cat in environment
    stat = await $`sl diff --stat`.env({ PAGER: "cat" }).text();
    diff = await $`sl diff`.env({ PAGER: "cat" }).text();
  } else {
    // Disable pager for git using --no-pager flag and capture output
    stat = await $`git --no-pager diff --stat`.text();
    diff = await $`git --no-pager diff`.text();
  }

  // Get changed files list
  const files = await getChangedFiles(vcs);

  return { files, stat, diff };
}

/**
 * Commits all changes and pushes the branch to the remote repository.
 * Commit message format: `#{issueNumber} {issueTitle}`
 *
 * @param gitContext - Git context containing VCS type and branch information
 * @param issueData - Issue data used to generate the commit message
 */
export async function commitAndPush(
  gitContext: GitContext,
  issueData: IssueData,
): Promise<void> {
  const commitMessage = formatSummary(
    `#${issueData.number} ${issueData.title}`,
  );

  if (gitContext.vcs === "sapling") {
    await $`sl add .`;
    await $`sl commit -m ${commitMessage}`;
  } else {
    await $`git add -A`;
    await $`git commit -m ${commitMessage}`;
  }

  // Push branch
  console.log(`Pushing branch ${gitContext.branchName}...`);
  if (gitContext.vcs === "sapling") {
    await $`sl push --to ${gitContext.branchName}`;
  } else {
    await $`git push -u --force-with-lease origin ${gitContext.branchName}`;
  }
}

/**
 * Cleans up the branch created for the issue by switching back to the previous branch
 * and deleting the issue branch (for git) or switching to top (for sapling).
 * Errors during cleanup are silently ignored.
 *
 * @param gitContext - Git context containing branch information to clean up
 */
export async function cleanupBranch(gitContext: GitContext): Promise<void> {
  try {
    if (gitContext.vcs === "sapling") {
      await $`sl top`.quiet();
    } else {
      await $`git checkout ${gitContext.previousBranch}`.quiet();
      await $`git branch -D ${gitContext.branchName}`.quiet().noThrow();
    }
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Configures git user.name and user.email when not already set.
 * Uses GitHub Actions actor metadata when available.
 */
export async function ensureGitIdentity(): Promise<void> {
  const vcs = await detectVcs();
  if (!vcs || vcs.vcs !== "git") {
    return;
  }

  let name = "";
  let email = "";
  try {
    name = (await $`git config user.name`.text()).trim();
  } catch {
    // unset
  }
  try {
    email = (await $`git config user.email`.text()).trim();
  } catch {
    // unset
  }

  if (!name) {
    const actor = getEnvironmentVariable("GITHUB_ACTOR") ?? "GitHub Actions";
    await $`git config user.name ${actor}`;
  }
  if (!email) {
    const actor = getEnvironmentVariable("GITHUB_ACTOR") ?? "github-actions";
    const actorId = getEnvironmentVariable("GITHUB_ACTOR_ID");
    const resolvedEmail = actorId
      ? `${actorId}+${actor}@users.noreply.github.com`
      : "actions@github.com";
    await $`git config user.email ${resolvedEmail}`;
  }
}

/**
 * Returns the current branch or bookmark name for the active VCS.
 */
export async function getCurrentBranch(
  vcs: "git" | "sapling",
): Promise<string> {
  if (vcs === "sapling") {
    const bookmarksOutput = await $`sl bookmarks`.text();
    const activeLine = bookmarksOutput
      .split("\n")
      .find((line) => line.trim().startsWith("*"));
    if (activeLine) {
      const match = activeLine.match(/\*\s+(\S+)/);
      return match ? match[1] : "default";
    }
    return "default";
  }
  const currentBranchOutput = await $`git branch --show-current`.text();
  return currentBranchOutput.trim() || "main";
}

/**
 * Resolves the repository default branch name from origin/HEAD or falls back to main.
 */
export async function resolveDefaultBranch(
  vcs: "git" | "sapling" = "git",
): Promise<string> {
  if (vcs === "sapling") return "main";
  try {
    const ref = await $`git symbolic-ref refs/remotes/origin/HEAD`.text();
    const match = ref.trim().match(/refs\/remotes\/origin\/(.+)$/);
    if (match?.[1]) {
      return match[1];
    }
  } catch {
    // fall through
  }
  return "main";
}

async function branchExists(
  vcs: "git" | "sapling",
  branchName: string,
): Promise<boolean> {
  if (vcs === "sapling") {
    const bookmarksOutput = await $`sl bookmarks`.text();
    return bookmarksOutput.split("\n").some((line) => {
      const match = line.match(/^\s*\*?\s+(\S+)/);
      return match && match[1] === branchName;
    });
  }
  try {
    await $`git show-ref --verify --quiet refs/heads/${branchName}`.quiet();
    return true;
  } catch {
    return false;
  }
}

async function createBranch(
  vcs: "git" | "sapling",
  branchName: string,
): Promise<void> {
  if (await branchExists(vcs, branchName)) {
    throw new Error(
      `Branch ${branchName} already exists. Please delete it or use a different name.`,
    );
  }
  if (vcs === "sapling") {
    await $`sl bookmark ${branchName}`;
  } else {
    await $`git checkout -b ${branchName}`;
  }
}

/**
 * Checks out an existing branch/bookmark, used to resume plan-gated or retried
 * kickstart runs that already created a `kickstart/` topic branch.
 */
async function checkoutExistingBranch(
  vcs: "git" | "sapling",
  branchName: string,
): Promise<void> {
  if (vcs === "sapling") {
    await $`sl goto ${branchName}`;
  } else {
    await $`git checkout ${branchName}`;
  }
  console.log(
    `Reusing existing ${
      vcs === "sapling" ? "bookmark" : "branch"
    }: ${branchName}`,
  );
}

/**
 * Prepares VCS state for automated publish flows (no interactive prompts).
 *
 * Reuses an existing `kickstart/` topic branch when present so plan-only →
 * approve implement and Retry do not fail with "branch already exists".
 */
export async function prepareVcsForPublish(
  mode: PublishMode,
  issueData: IssueData | null,
): Promise<GitContext> {
  if (mode === "none") {
    throw new Error("prepareVcsForPublish requires publish mode pr or direct");
  }

  const vcsContext = await detectVcs();
  if (!vcsContext) {
    throw new Error("Neither sapling (sl) nor git found in PATH");
  }

  await ensureGitIdentity();
  console.log(`Using ${vcsContext.vcs}`);

  const currentBranch = await getCurrentBranch(vcsContext.vcs);

  if (mode === "direct") {
    const defaultBranch = await resolveDefaultBranch(vcsContext.vcs);
    if (currentBranch !== defaultBranch) {
      if (vcsContext.vcs === "sapling") {
        await $`sl goto ${defaultBranch}`.quiet().noThrow();
      } else {
        await $`git checkout ${defaultBranch}`.quiet();
      }
    }
    return {
      vcs: vcsContext.vcs,
      branchName: defaultBranch,
      previousBranch: currentBranch,
    };
  }

  if (!issueData) {
    throw new Error("Issue data required to create branch name");
  }

  const branchName = generateBranchName(issueData);
  if (currentBranch === branchName) {
    console.log(
      `Already on ${
        vcsContext.vcs === "sapling" ? "bookmark" : "branch"
      }: ${branchName}`,
    );
    return {
      vcs: vcsContext.vcs,
      branchName,
      previousBranch: currentBranch,
    };
  }

  if (await branchExists(vcsContext.vcs, branchName)) {
    if (!branchName.startsWith(KICKSTART_BRANCH_PREFIX)) {
      throw new Error(
        `Branch ${branchName} already exists. Please delete it or use a different name.`,
      );
    }
    await checkoutExistingBranch(vcsContext.vcs, branchName);
  } else {
    await createBranch(vcsContext.vcs, branchName);
  }
  return {
    vcs: vcsContext.vcs,
    branchName,
    previousBranch: currentBranch,
  };
}

/**
 * Prepares VCS for kickstart publish mode, using interactive prompts when attended.
 */
export async function prepareVcsForKickstart(
  mode: PublishMode,
  issueData: IssueData | null,
): Promise<GitContext | null> {
  if (mode === "none" || issueData === null) {
    return null;
  }
  if (isUnattended()) {
    return await prepareVcsForPublish(mode, issueData);
  }
  if (mode === "direct") {
    return await prepareVcsForPublish(mode, issueData);
  }
  await ensureGitIdentity();
  return await prepareVcsStateInteractive(issueData);
}

async function resolveCommitSha(vcs: "git" | "sapling"): Promise<string> {
  if (vcs === "sapling") {
    return (await $`sl log -r . -T "{node}"`.text()).trim();
  }
  return (await $`git rev-parse HEAD`.text()).trim();
}

/**
 * Commits selected paths (or all changes) and pushes to the remote.
 */
export async function publishChanges(
  gitContext: GitContext,
  options: {
    message: string;
    paths?: string[];
    mode: PublishMode;
  },
): Promise<PublishResult> {
  await ensureGitIdentity();
  const { message, paths, mode } = options;

  if (gitContext.vcs === "sapling") {
    if (paths && paths.length > 0) {
      for (const path of paths) {
        // New files need add; already-tracked modifications do not. `sl add`
        // errors with "already tracked!" on the latter — ignore that.
        await $`sl add ${path}`.quiet().noThrow();
      }
    } else {
      await $`sl add .`.quiet().noThrow();
    }
    await $`sl commit -m ${message}`;
    console.log(`Pushing bookmark ${gitContext.branchName}...`);
    if (mode === "direct") {
      await $`sl push --to ${gitContext.branchName}`;
    } else {
      // Topic / automation branches (stack PRs, kickstart) are rewritten on
      // retry — match git's force-with-lease behavior for non-trunk publishes.
      await $`sl push --force --to ${gitContext.branchName}`;
    }
  } else {
    if (paths && paths.length > 0) {
      for (const path of paths) {
        await $`git add ${path}`;
      }
    } else {
      await $`git add -A`;
    }
    await $`git commit -m ${message}`;
    console.log(`Pushing branch ${gitContext.branchName}...`);
    if (mode === "direct") {
      await $`git push origin HEAD`;
    } else {
      await $`git push -u --force-with-lease origin HEAD:${gitContext.branchName}`;
    }
  }

  const commitSha = await resolveCommitSha(gitContext.vcs);
  return {
    commitSha,
    branchName: gitContext.branchName,
    publishMode: mode,
  };
}

/**
 * Commits milestone stack artifact files and pushes to the default branch.
 */
export async function commitStackArtifacts(
  repoRoot: string,
  paths: string[],
  message: string,
): Promise<PublishResult> {
  const vcsContext = await detectVcs();
  if (!vcsContext) {
    throw new Error("Neither sapling (sl) nor git found in PATH");
  }

  await ensureGitIdentity();
  const defaultBranch = await resolveDefaultBranch();
  const currentBranch = await getCurrentBranch(vcsContext.vcs);

  if (currentBranch !== defaultBranch) {
    if (vcsContext.vcs === "sapling") {
      await $`sl goto ${defaultBranch}`.quiet().noThrow();
    } else {
      await $`git checkout ${defaultBranch}`.quiet();
      await $`git pull --rebase origin ${defaultBranch}`.quiet().noThrow();
    }
  }

  const relativePaths = paths.map((path) =>
    path.startsWith(repoRoot) ? path.slice(repoRoot.length + 1) : path
  );

  const gitContext: GitContext = {
    vcs: vcsContext.vcs,
    branchName: defaultBranch,
    previousBranch: currentBranch,
  };

  return await publishChanges(gitContext, {
    message,
    paths: relativePaths,
    mode: "direct",
  });
}

interface GitHubPullRequestSummary {
  html_url: string;
}

async function githubPullRequestRequest(
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const token = await resolveGitHubToken();
  return await fetch(githubApiUrl(path), {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...init.headers,
    },
  });
}

async function findOpenPullRequest(
  owner: string,
  repo: string,
  branchName: string,
): Promise<string | undefined> {
  const query = new URLSearchParams({
    state: "open",
    head: `${owner}:${branchName}`,
    per_page: "1",
  });
  const response = await githubPullRequestRequest(
    `/repos/${owner}/${repo}/pulls?${query}`,
  );
  if (!response.ok) {
    throw new Error(
      `Failed to find pull request for ${branchName}: HTTP ${response.status}`,
    );
  }
  const pulls = await response.json() as GitHubPullRequestSummary[];
  return pulls[0]?.html_url;
}

async function createAutomationPullRequest(options: {
  owner: string;
  repo: string;
  branchName: string;
  defaultBranch: string;
  title: string;
  body: string;
}): Promise<string> {
  const response = await githubPullRequestRequest(
    `/repos/${options.owner}/${options.repo}/pulls`,
    {
      method: "POST",
      body: JSON.stringify({
        title: options.title,
        body: options.body,
        head: options.branchName,
        base: options.defaultBranch,
      }),
    },
  );
  if (!response.ok) {
    const detail = await response.text();
    const unrelated = detail.includes("no history in common") ||
      detail.includes("have completely different commit histories");
    throw new Error(
      unrelated
        ? `Failed to create pull request for ${options.branchName}: branch has no history in common with ${options.defaultBranch}. Delete the remote branch (\`git push origin --delete ${options.branchName}\` or \`sl push --delete ${options.branchName}\`) and ensure your checkout shares history with origin/${options.defaultBranch}, then retry.`
        : `Failed to create pull request for ${options.branchName}: HTTP ${response.status}: ${detail}`,
    );
  }
  const pull = await response.json() as GitHubPullRequestSummary;
  return pull.html_url;
}

/**
 * Publishes milestone stack artifacts to a stable topic branch and opens or
 * advances the branch's pull request.
 */
export async function publishStackArtifactsPullRequest(
  repoRoot: string,
  paths: string[],
  message: string,
  milestoneNumber: number,
  milestoneTitle: string,
): Promise<PublishResult> {
  const vcsContext = await detectVcs();
  if (!vcsContext) {
    throw new Error("Neither sapling (sl) nor git found in PATH");
  }

  await ensureGitIdentity();
  const repo = await getCurrentRepoFromRemote();
  const defaultBranch = await getDefaultBranch(repo.owner, repo.repo);
  const branchName = `dn/stack-milestone-${milestoneNumber}`;
  const previousBranch = await getCurrentBranch(vcsContext.vcs);

  if (vcsContext.vcs === "sapling") {
    // Point the stable bookmark at the current commit (where stack files were
    // just written). Do not `sl goto` the GitHub default branch name — on
    // git-backed checkouts getCurrentBranch() often returns "default", which
    // is not equal to "main" and would interrupt a dirty working tree.
    await $`sl bookmark -f ${branchName}`;
  } else {
    // Establish a force-with-lease expectation when this stable automation
    // branch already exists, then move the generated changes onto the stable
    // local topic branch without changing their base commit.
    const remoteRef =
      `refs/heads/${branchName}:refs/remotes/origin/${branchName}`;
    await $`git fetch origin ${remoteRef}`.quiet().noThrow();
    if (previousBranch !== defaultBranch) {
      await $`git checkout ${defaultBranch}`.quiet();
    }
    await $`git checkout -B ${branchName}`;
  }

  const relativePaths = paths.map((path) =>
    path.startsWith(repoRoot) ? path.slice(repoRoot.length + 1) : path
  );
  const result = await publishChanges(
    {
      vcs: vcsContext.vcs,
      branchName,
      previousBranch,
    },
    { message, paths: relativePaths, mode: "pr" },
  );

  const existingPr = await findOpenPullRequest(
    repo.owner,
    repo.repo,
    branchName,
  );
  const prUrl = existingPr ?? await createAutomationPullRequest({
    owner: repo.owner,
    repo: repo.repo,
    branchName,
    defaultBranch,
    title: `Update milestone ${milestoneNumber} stack`,
    body:
      `Updates the generated stack artifacts for **${milestoneTitle}** (milestone ${milestoneNumber}).`,
  });
  return { ...result, prUrl };
}

/**
 * Checks out the default branch, marks a stack item done, and publishes the update.
 */
export async function publishStackProgressUpdate(
  repoRoot: string,
  stackMarkdownPath: string,
  targetRef: string,
  message: string,
): Promise<PublishResult> {
  const { markMilestoneStackItemDone } = await import("./stack.ts");
  const vcsContext = await detectVcs();
  if (!vcsContext) {
    throw new Error("Neither sapling (sl) nor git found in PATH");
  }

  await ensureGitIdentity();
  const defaultBranch = await resolveDefaultBranch();
  const currentBranch = await getCurrentBranch(vcsContext.vcs);

  if (currentBranch !== defaultBranch) {
    if (vcsContext.vcs === "sapling") {
      await $`sl goto ${defaultBranch}`.quiet().noThrow();
    } else {
      await $`git stash push -u -m "dn kickstart stack publish"`.quiet()
        .noThrow();
      await $`git checkout ${defaultBranch}`.quiet();
      await $`git pull --rebase origin ${defaultBranch}`.quiet().noThrow();
    }
  }

  await markMilestoneStackItemDone(stackMarkdownPath, targetRef);

  const jsonPath = stackMarkdownPath.replace(/\.stack\.md$/, ".stack.json");

  return await commitStackArtifacts(
    repoRoot,
    [stackMarkdownPath, jsonPath],
    message,
  );
}

/**
 * Parses a GitHub issue number from a land-style commit subject (`#123: summary`).
 */
export function parseIssueNumberFromCommitSubject(
  subject: string,
): number | null {
  const match = subject.trim().match(/^#(\d+):/);
  if (!match) {
    return null;
  }
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Pushes an existing topic branch/bookmark to the remote without creating commits.
 */
export async function pushExistingTopicBranchForPr(
  gitContext: GitContext,
  gitRemote = "origin",
): Promise<void> {
  await ensureGitIdentity();
  if (gitContext.vcs === "sapling") {
    console.log(`Pushing bookmark ${gitContext.branchName}...`);
    await $`sl push --force --to ${gitContext.branchName}`;
    return;
  }
  console.log(`Pushing branch ${gitContext.branchName}...`);
  await $`git push -u --force-with-lease ${gitRemote} HEAD:${gitContext.branchName}`;
}

export interface PromoteStackToTopicBranchOptions {
  /** Repository root where git/sl commands run. */
  repoRoot: string;
  vcs: "git" | "sapling";
  trunk: string;
  branchName: string;
  gitRemote: string;
}

/**
 * Labels local commits on the trunk stack with a topic branch/bookmark, pushes it
 * for a pull request, and realigns local trunk with the remote tip (Git: reset to
 * `FETCH_HEAD`; Sapling: goto trunk and pull).
 */
export async function promoteStackToTopicBranchForPr(
  options: PromoteStackToTopicBranchOptions,
): Promise<GitContext> {
  const { repoRoot, vcs, trunk, branchName, gitRemote } = options;
  const previousCwd = getWorkingDirectory();
  await changeWorkingDirectory(repoRoot);
  try {
    await ensureGitIdentity();
    const previousBranch = await getCurrentBranch(vcs);

    if (vcs === "sapling") {
      if (await branchExists(vcs, branchName)) {
        if (!branchName.startsWith(KICKSTART_BRANCH_PREFIX)) {
          throw new Error(
            `Bookmark ${branchName} already exists. Please delete it or use a different name.`,
          );
        }
        await $`sl bookmark -f ${branchName}`;
      } else {
        await $`sl bookmark ${branchName}`;
      }
      const gitContext: GitContext = { vcs, branchName, previousBranch };
      await pushExistingTopicBranchForPr(gitContext, gitRemote);
      console.log(`[dn sync] realigning local ${trunk} with remote...`);
      await $`sl goto ${trunk}`.quiet().noThrow();
      await $`sl pull --rebase -d ${trunk}`.quiet().noThrow();
      return gitContext;
    }

    if (await branchExists(vcs, branchName)) {
      if (!branchName.startsWith(KICKSTART_BRANCH_PREFIX)) {
        throw new Error(
          `Branch ${branchName} already exists. Please delete it or use a different name.`,
        );
      }
      await $`git branch -f ${branchName} HEAD`;
    } else {
      await $`git branch ${branchName}`;
    }
    await $`git reset --hard FETCH_HEAD`;
    await $`git checkout ${branchName}`;
    const gitContext: GitContext = { vcs, branchName, previousBranch };
    await pushExistingTopicBranchForPr(gitContext, gitRemote);
    return gitContext;
  } finally {
    await changeWorkingDirectory(previousCwd);
  }
}
