// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { readTextFile, writeTextFile } from "../runtime/files.ts";
import { getEnvironment } from "../runtime/environment.ts";
import {
  fetchIssueFromUrl as fetchIssueFromUrlGql,
  getCurrentRepoFromRemote,
} from "./github-gql.ts";
import { githubServerUrl, parseConfiguredIssueUrl } from "./endpoints.ts";
import { bareGitHubNumberPolicyMessage } from "./githubReferencePolicy.ts";

export interface ResolveIssueUrlInputOptions {
  /**
   * When true, `#123` / `123` resolve via the checkout remote. Only kickstart and
   * repo-scoped automation (for example sync from a `#N:` commit subject) should
   * set this.
   */
  allowBareNumber?: boolean;
}

/**
 * Canonical issue state values returned by GitHub issue APIs.
 */
export type IssueStateValue = "OPEN" | "CLOSED";

/**
 * Minimal related-issue payload surfaced in issue relationship context.
 */
export interface IssueRelationshipReference {
  /** The related issue number */
  number: number;
  /** The related issue title */
  title: string;
  /** The related issue state */
  state: IssueStateValue;
  /** The related issue URL */
  url: string;
  /** Repository owner for the related issue */
  owner: string;
  /** Repository name for the related issue */
  repo: string;
}

/**
 * Summary counts for a relationship group.
 */
export interface IssueRelationshipSummary {
  /** Total number of related issues in this group */
  totalCount: number;
  /** Number of open issues in this group */
  openCount: number;
  /** Number of closed issues in this group */
  closedCount: number;
}

/**
 * Relationship metadata attached to a GitHub issue.
 */
export interface IssueRelationships {
  /** Parent issue when this issue is a sub-issue */
  parent: IssueRelationshipReference | null;
  /** Child sub-issues */
  subIssues: IssueRelationshipReference[];
  /** Summary counts for sub-issues */
  subIssuesSummary: IssueRelationshipSummary;
  /** Issues currently blocking this issue */
  blockedBy: IssueRelationshipReference[];
  /** Summary counts for blockers */
  blockedBySummary: IssueRelationshipSummary;
  /** Issues currently blocked by this issue */
  blocking: IssueRelationshipReference[];
  /** Summary counts for blocked issues */
  blockingSummary: IssueRelationshipSummary;
  /** Canonical issue when this issue is marked as a duplicate */
  duplicateOf: IssueRelationshipReference | null;
}

/**
 * Create an empty relationship payload for contexts without GitHub data.
 */
export function emptyIssueRelationships(): IssueRelationships {
  return {
    parent: null,
    subIssues: [],
    subIssuesSummary: {
      totalCount: 0,
      openCount: 0,
      closedCount: 0,
    },
    blockedBy: [],
    blockedBySummary: {
      totalCount: 0,
      openCount: 0,
      closedCount: 0,
    },
    blocking: [],
    blockingSummary: {
      totalCount: 0,
      openCount: 0,
      closedCount: 0,
    },
    duplicateOf: null,
  };
}

/**
 * Represents GitHub issue data fetched from the API or parsed from a file.
 */
export interface IssueData {
  /** Database identifier used by REST issue relationship endpoints */
  databaseId: number | null;
  /** The issue number */
  number: number;
  /** The issue title */
  title: string;
  /** The issue body/description */
  body: string;
  /** Array of label names associated with the issue */
  labels: string[];
  /** Repository name (without owner) */
  repo: string;
  /** Repository owner/organization name */
  owner: string;
  /** Relationship metadata that helps agents reason about issue dependencies */
  relationships: IssueRelationships;
}

const DEFAULT_ISSUE_SUMMARY_TITLE_MAX = 120;

/**
 * Returns a single-line `owner/repo#n — title` (or `#n — title` when owner/repo
 * are unknown) for terminal prompts. Long titles are truncated with an ellipsis.
 */
export function summarizeIssueForDisplay(
  issue: IssueData,
  maxTitleLength: number = DEFAULT_ISSUE_SUMMARY_TITLE_MAX,
): string {
  const title = issue.title.length > maxTitleLength
    ? `${issue.title.slice(0, Math.max(0, maxTitleLength - 3))}...`
    : issue.title;
  const owner = issue.owner.trim();
  const repo = issue.repo.trim();
  const ref = isIssueHiddenInLogs()
    ? `#${issue.number} from a hidden repo`
    : owner !== "" && repo !== ""
    ? `${owner}/${repo}#${issue.number}`
    : `#${issue.number}`;
  return `${ref} — ${title}`;
}

/** True when kickstart should omit planning owner/repo from logs and prompts. */
export function isIssueHiddenInLogs(
  env: Record<string, string | undefined> = getEnvironment(),
): boolean {
  return env.DN_ISSUE_HIDDEN === "1";
}

/**
 * Resolves user input to a full GitHub issue URL.
 * Accepts either a full GitHub issue URL or an issue number for the current repository.
 *
 * @param input - Full URL (e.g. https://github.com/owner/repo/issues/123) or, when
 *   `allowBareNumber` is set, issue number (e.g. 123 or #123) for the checkout remote
 * @returns Promise resolving to the full GitHub issue URL
 * @throws Error if input is invalid or not in a git/sapling repo (when input is a number)
 */
export async function resolveIssueUrlInput(
  input: string,
  options: ResolveIssueUrlInputOptions = {},
): Promise<string> {
  const trimmed = input.trim();
  if (parseConfiguredIssueUrl(trimmed)) {
    return trimmed;
  }
  const numMatch = trimmed.match(/^#?(\d+)$/);
  if (numMatch) {
    if (!options.allowBareNumber) {
      throw new Error(bareGitHubNumberPolicyMessage());
    }
    const { owner, repo } = await getCurrentRepoFromRemote();
    return githubServerUrl(`/${owner}/${repo}/issues/${numMatch[1]}`);
  }
  throw new Error(
    `Invalid issue URL: ${input}. Provide a full URL (e.g. https://github.com/owner/repo/issues/123).`,
  );
}

/**
 * Fetches GitHub issue data from a URL using the GraphQL API.
 *
 * @param issueUrl - GitHub issue URL in format `https://github.com/owner/repo/issues/123`
 * @returns Promise resolving to issue data including number, title, body, labels, repo, and owner
 * @throws Error if URL format is invalid or if GraphQL API fails to fetch the issue
 */
export async function fetchIssueFromUrl(
  issueUrl: string,
): Promise<IssueData> {
  return await fetchIssueFromUrlGql(issueUrl);
}

/**
 * Derives a filesystem-safe plan name from a title by taking the first few
 * words and joining them with hyphens (e.g. "Add dark mode" → `add-dark`).
 *
 * @param title - Issue or denoise-task title
 * @param maxWords - Maximum number of words to keep (default 2)
 * @returns Slug suitable for `plans/<name>.plan.md`, or `null` when empty
 */
export function suggestPlanNameFromTitle(
  title: string,
  maxWords: number = 2,
): string | null {
  const words = title
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .slice(0, Math.max(1, maxWords));
  if (words.length === 0) {
    return null;
  }
  return words.join("-");
}

/**
 * Extracts a display title from kickstart context markdown.
 *
 * Supports GitHub issue context (`# Issue #123: Title`) and denoise-task
 * materialization (`# Title`).
 *
 * @param content - Markdown file contents
 * @returns Title string, or `null` when no H1 title is found
 */
export function parseTitleFromContextMarkdown(
  content: string,
): string | null {
  const issueMatch = content.match(/^# Issue #\d+: (.+)$/m);
  if (issueMatch) {
    const title = issueMatch[1].trim();
    return title.length > 0 ? title : null;
  }
  const h1Match = content.match(/^#\s+(.+)$/m);
  if (h1Match) {
    const title = h1Match[1].trim();
    return title.length > 0 ? title : null;
  }
  return null;
}

/**
 * Attempts to parse issue data from a markdown file.
 * Looks for a header in the format `# Issue #123: Title`.
 *
 * @param filePath - Path to the issue context markdown file
 * @returns Promise resolving to issue data if parsing succeeds, or `null` if the file
 *          doesn't match the expected format or cannot be read
 */
export async function parseIssueFromFile(
  filePath: string,
): Promise<IssueData | null> {
  try {
    const content = await readTextFile(filePath);
    const match = content.match(/^# Issue #(\d+): (.+)$/m);
    if (match) {
      return {
        databaseId: null,
        number: parseInt(match[1], 10),
        title: match[2],
        body: content,
        labels: [],
        repo: "",
        owner: "",
        relationships: emptyIssueRelationships(),
      };
    }
  } catch {
    // Ignore parsing errors
  }
  return null;
}

/**
 * Reads a context markdown file and returns its title when present.
 *
 * @param filePath - Path to issue context or denoise-task markdown
 * @returns Title string, or `null` when the file is missing or has no H1
 */
export async function parseTitleFromContextFile(
  filePath: string,
): Promise<string | null> {
  try {
    const content = await readTextFile(filePath);
    return parseTitleFromContextMarkdown(content);
  } catch {
    return null;
  }
}

/**
 * Writes issue context to a markdown file in a standardized format.
 * Includes issue number, title, body, and labels.
 *
 * @param issueData - The issue data to write
 * @param filePath - Path where the issue context file should be written
 */
export async function writeIssueContext(
  issueData: IssueData,
  filePath: string,
): Promise<void> {
  let content =
    `# Issue #${issueData.number}: ${issueData.title}\n\n${issueData.body}\n\n---\n\n## Labels\n`;
  if (issueData.labels.length > 0) {
    content += issueData.labels.map((l) => `- ${l}`).join("\n") + "\n";
  } else {
    content += "(none)\n";
  }

  content += "\n## Relationships\n";
  content += formatSingleRelationship("Parent", issueData.relationships.parent);
  content += formatRelationshipGroup(
    "Sub-issues",
    issueData.relationships.subIssues,
    issueData.relationships.subIssuesSummary,
  );
  content += formatRelationshipGroup(
    "Blocked By",
    issueData.relationships.blockedBy,
    issueData.relationships.blockedBySummary,
  );
  content += formatRelationshipGroup(
    "Blocking",
    issueData.relationships.blocking,
    issueData.relationships.blockingSummary,
  );
  content += formatSingleRelationship(
    "Duplicate Of",
    issueData.relationships.duplicateOf,
  );

  await writeTextFile(filePath, content);
}

function formatSingleRelationship(
  title: string,
  relationship: IssueRelationshipReference | null,
): string {
  const section = `\n### ${title}\n`;
  if (!relationship) {
    return section + "(none)\n";
  }
  return section + `${formatRelationshipReference(relationship)}\n`;
}

function formatRelationshipGroup(
  title: string,
  relationships: IssueRelationshipReference[],
  summary: IssueRelationshipSummary,
): string {
  let section = `\n### ${title}\n`;
  if (summary.totalCount === 0) {
    return section + "(none)\n";
  }

  section += `- ${summary.totalCount} total`;
  if (summary.openCount > 0 || summary.closedCount > 0) {
    section += ` (${summary.openCount} open, ${summary.closedCount} closed)`;
  }
  section += "\n";

  if (relationships.length === 0) {
    return section + "- Detailed issue refs omitted from context\n";
  }

  for (const relationship of relationships) {
    section += `${formatRelationshipReference(relationship)}\n`;
  }

  if (relationships.length < summary.totalCount) {
    section += `- ${
      summary.totalCount - relationships.length
    } more not shown\n`;
  }

  return section;
}

function formatRelationshipReference(
  relationship: IssueRelationshipReference,
): string {
  const repoPrefix = relationship.repo
    ? `${relationship.owner}/${relationship.repo}`
    : "";
  const state = relationship.state.toLowerCase();
  return `- ${repoPrefix}#${relationship.number} ${relationship.title} (${state})`;
}
