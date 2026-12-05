// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

/**
 * Runs LLM-based scoring of GitHub issues and plan refs for kickstart prioritization.
 * Output: sorted list with Fibonacci scores (1, 2, 3, 5, 8); disqualified items excluded.
 */

import {
  makeTempDirectory,
  readTextFile,
  removePath,
  writeTextFile,
} from "../sdk/runtime/files.ts";
import type {
  AgentHarness,
  AgentSelection,
} from "../sdk/github/agentHarness.ts";
import {
  getRunAgent,
  resolveAgentHarnessFromFlagsAndEnv,
  toAgentRunOptions,
} from "../sdk/github/agentHarness.ts";

const VALID_SCORES = new Set([1, 2, 3, 5, 8]);

export interface ScoredRef {
  ref: string;
  score?: number;
  disqualified?: boolean;
  reason?: string;
}

export interface MergeSuggestion {
  into_ref: string;
  merge_refs: string[];
}

export interface ScoringResult {
  scored: ScoredRef[];
  merge_suggestions?: MergeSuggestion[];
}

/**
 * Normalize an agent scoring `ref` to the issue number string used as input.
 * Agents sometimes return full issue URLs or `#N` instead of bare `N`.
 */
export function normalizeScoringRef(ref: string): string {
  const trimmed = ref.trim();
  if (/^\d+$/.test(trimmed)) return trimmed;
  const hash = /^#(\d+)$/.exec(trimmed);
  if (hash != null) return hash[1];
  const fromUrl = /\/issues\/(\d+)(?:\/|$|\?|#)/.exec(trimmed);
  if (fromUrl != null) return fromUrl[1];
  return trimmed;
}

function scoredRefFromItem(item: Record<string, unknown>): ScoredRef | null {
  if (!("ref" in item)) return null;
  const ref = normalizeScoringRef(String(item.ref ?? ""));
  if (ref === "") return null;
  if (item.disqualified) {
    return {
      ref,
      disqualified: true,
      reason: String(item.reason ?? ""),
    };
  }
  const score = typeof item.score === "number" && VALID_SCORES.has(item.score)
    ? item.score
    : undefined;
  return { ref, score, reason: String(item.reason ?? "") };
}

/**
 * Get binary directory (works in both compiled binary and development mode).
 * Same pattern as kickstart/lib.ts and orchestrator.ts.
 */
function getBinaryDir(): string {
  const url = new URL(import.meta.url);
  if (url.protocol === "file:") {
    return new URL(".", url).pathname;
  }
  return new URL(".", import.meta.url).pathname;
}

const BINARY_DIR = getBinaryDir();

/**
 * Read included system prompt (works in compiled binary and development mode).
 * Resolution order matches kickstart/lib.ts readIncludedPrompt.
 */
async function readScoreSystemPrompt(workspaceRoot: string): Promise<string> {
  const filename = "system.prompt.score.md";
  try {
    if (typeof import.meta.dirname !== "undefined") {
      try {
        return await readTextFile(
          import.meta.dirname + `/${filename}`,
        );
      } catch {
        // fall through
      }
    }
  } catch {
    // fall through
  }

  try {
    return await readTextFile(`${BINARY_DIR}/${filename}`);
  } catch {
    // fall through
  }

  try {
    return await readTextFile(`${workspaceRoot}/${filename}`);
  } catch {
    throw new Error(
      `Scoring system prompt not found: ${filename}. Run from dn repo or recompile with --include.`,
    );
  }
}

/**
 * Extracts a JSON array or object from agent stdout (handles ```json ... ``` or raw JSON).
 */
function extractJson(stdout: string): unknown {
  const trimmed = stdout.trim();
  const codeBlock = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const raw = codeBlock ? codeBlock[1].trim() : trimmed;
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]") + 1;
  if (start >= 0 && end > start) {
    return JSON.parse(raw.slice(start, end)) as unknown;
  }
  return JSON.parse(raw) as unknown;
}

/**
 * Runs the scoring prompt and parses the result.
 *
 * @param workspaceRoot - Workspace root (for agent cwd and prompt resolution)
 * @param issues - List of issues with ref, title, body
 * @param planPaths - Optional plan file paths to include as virtual issues
 * @param agent - Harness or full `--agent` selection; when omitted, uses env toggles
 */
export async function runScoring(
  workspaceRoot: string,
  issues: { ref: string; title: string; body: string }[],
  planPaths: { ref: string; title: string }[] = [],
  agent?: AgentHarness | AgentSelection,
): Promise<ScoringResult> {
  const systemPrompt = await readScoreSystemPrompt(workspaceRoot);
  const lines: string[] = ["# Issues to score\n"];
  for (const i of issues) {
    lines.push(`## Ref: ${i.ref}`);
    lines.push(`Title: ${i.title}`);
    lines.push("");
    lines.push(i.body || "(no body)");
    lines.push("\n---\n");
  }
  for (const p of planPaths) {
    lines.push(`## Ref: ${p.ref}`);
    lines.push(`Title: ${p.title}`);
    lines.push("\n---\n");
  }
  const combined = systemPrompt + "\n\n---\n\n" + lines.join("\n");

  const tmpDir = await makeTempDirectory({ prefix: "dn-score-" });
  const promptPath = `${tmpDir}/score.prompt.md`;
  await writeTextFile(promptPath, combined);

  const selection = typeof agent === "string" ? { harness: agent } : agent ??
    resolveAgentHarnessFromFlagsAndEnv();
  const run = getRunAgent(
    selection.harness,
    toAgentRunOptions(selection),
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
      `Scoring failed (exit ${result.code}): ${result.stderr || result.stdout}`,
    );
  }

  const parsed = extractJson(result.stdout);
  if (!Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    const arr = obj.scored ?? obj.results ?? parsed;
    if (!Array.isArray(arr)) {
      throw new Error("Scoring output was not a JSON array");
    }
    const scored: ScoredRef[] = [];
    for (const item of arr) {
      if (item && typeof item === "object") {
        const parsedRef = scoredRefFromItem(item as Record<string, unknown>);
        if (parsedRef != null) scored.push(parsedRef);
      }
    }
    const merge_suggestions = obj.merge_suggestions as
      | MergeSuggestion[]
      | undefined;
    return { scored, merge_suggestions };
  }

  const scored: ScoredRef[] = [];
  for (const item of parsed) {
    if (item && typeof item === "object") {
      const parsedRef = scoredRefFromItem(item as Record<string, unknown>);
      if (parsedRef != null) scored.push(parsedRef);
    }
  }
  return { scored };
}
