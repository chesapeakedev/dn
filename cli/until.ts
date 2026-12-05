// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

/** Goal-driven generator/verifier workflows (`dn until`). */

import { dirname, join, resolve } from "@std/path";
import { parse as parseToml } from "@std/toml";
import type {
  AgentHarness,
  AgentSelection,
} from "@chesapeake/dn/internal/sdk/github/agentHarness.ts";
import {
  asAgentSelection,
  extractAgentSelectionFromArgs,
  mergeAgentSelections,
  toAgentRunOptions,
} from "@chesapeake/dn/internal/sdk/github/agentHarness.ts";
import { resolveLocalAgentHarness } from "@chesapeake/dn/internal/sdk/config/localAgent.ts";
import { runAgentPhaseInSandbox } from "@chesapeake/dn/internal/sdk/sandbox/agentPhase.ts";
import {
  extractSandboxFlag,
  resolveSandboxFlagValue,
} from "@chesapeake/dn/internal/sdk/sandbox/cli.ts";
import { extractContextFiles } from "./contextFiles.ts";
import {
  parseDnSandboxConfig,
  withSandboxProvider,
} from "@chesapeake/dn/internal/sdk/sandbox/config.ts";
import { getCurrentSandboxContext } from "@chesapeake/dn/internal/sdk/sandbox/context.ts";
import { runWithSandboxLifecycle } from "@chesapeake/dn/internal/sdk/sandbox/lifecycle.ts";
import type { SandboxFlagValue } from "@chesapeake/dn/internal/sdk/sandbox/resolve.ts";
import {
  resolveSandboxConfig,
  resolveSandboxProvider,
} from "@chesapeake/dn/internal/sdk/sandbox/resolve.ts";
import type {
  DnSandboxConfig,
  ExecResult,
} from "@chesapeake/dn/internal/sdk/sandbox/types.ts";
import {
  fetchIssueFromUrl,
  type IssueData,
  resolveIssueUrlInput,
  suggestPlanNameFromTitle,
} from "@chesapeake/dn/internal/sdk/github/issue.ts";
import { isGitHubIssueUrl } from "@chesapeake/dn/internal/sdk/meld/resolve.ts";

/** Default workspace-relative path for prompt-verifier verdict files. */
export const DEFAULT_VERDICT_PATH = ".dn/until-verdict.json";

/** How interval gambit fires are placed across the iteration bound. */
export type IntervalAlign = "start" | "end" | "spread";

/** When an interval gambit runs relative to the primary tick. */
export type IntervalPhase = "before" | "after";

/** A generator action. Exactly one of content, url, and script is required. */
export interface UntilAction {
  content?: string;
  url?: string;
  prompt?: string;
  script?: string;
}

/** Optional text completion promise for prompt verifiers. */
export interface DoneWhen {
  stdout_contains: string;
}

/** Verifier action plus optional prompt done-check configuration. */
export interface VerifierConfig extends UntilAction {
  /** Workspace-relative path for a JSON verdict file written by the verifier. */
  verdict_path?: string;
  /** Ralph-style escape hatch: treat stdout containing this string as done. */
  done_when?: DoneWhen;
}

/**
 * A generator/verifier gambit.
 *
 * Index 0 is the primary goal loop. Later gambits are either interval
 * satellites (`interval`) or post-success tails (`one_shot`).
 */
export interface GambitConfig {
  name?: string;
  generator: UntilAction;
  verifier: VerifierConfig;
  /** Fraction of the top-level iteration bound; required for non-primary non-tail gambits. */
  interval?: number;
  /** Placement of interval fires; default `spread`. */
  align: IntervalAlign;
  /** Explicit 1-based iteration indices; when set, replaces `align`. */
  at?: number[];
  /** Run before or after the primary tick; default `before`. */
  phase: IntervalPhase;
  /** When true on a non-primary gambit, run once after the primary verifier succeeds. */
  one_shot: boolean;
  metadata: Record<string, string>;
  secrets: string[];
}

/** Parsed contents of a gambit JSON file. */
export interface UntilConfig {
  sandbox?: DnSandboxConfig;
  /** Shared iteration bound for the primary gambit (and interval scheduling). */
  iterations: number;
  /** Hard wall-clock abort for the whole run. */
  timeout_ms: number;
  gambits: GambitConfig[];
}

/** Options that affect until run behavior. */
export interface RunUntilOptions {
  once: boolean;
  strictVerdict?: boolean;
}

const DEFAULT_ITERATIONS = 10;
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_IMPORT_VERIFIER =
  'Review the goal, its Success section, and its acceptance criteria. When they are complete, write { "done": true, "reason": "short note" } to .dn/until-verdict.json. Otherwise write { "done": false, "reason": "what remains" }.';
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TEMPLATE_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function positiveInteger(
  value: unknown,
  field: string,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error(`${field} must be a positive integer`);
  }
  return value as number;
}

function parseAction(value: unknown, field: string): UntilAction {
  const action = record(value, field);
  const prompt = action.prompt;
  const content = action.content;
  const url = action.url;
  const script = action.script;
  if (prompt !== undefined && content !== undefined) {
    throw new Error(`${field} cannot contain both prompt and content`);
  }
  const contentValue = content ?? prompt;
  const sources = [contentValue, url, script].filter((item) =>
    item !== undefined
  );
  if (
    sources.length !== 1 || sources.some((item) => typeof item !== "string")
  ) {
    throw new Error(
      `${field} requires exactly one string: url, content, or script`,
    );
  }
  const text = sources[0] as string;
  if (text.trim().length === 0) {
    throw new Error(`${field} source must not be empty`);
  }
  if (typeof script === "string") return { script };
  if (typeof url === "string") return { url };
  return { content: text };
}

function parseDoneWhen(
  value: unknown,
  field: string,
): DoneWhen | undefined {
  if (value === undefined) return undefined;
  const doneWhen = record(value, field);
  const stdoutContains = doneWhen.stdout_contains;
  if (typeof stdoutContains !== "string" || stdoutContains.length === 0) {
    throw new Error(`${field}.stdout_contains must be a non-empty string`);
  }
  return { stdout_contains: stdoutContains };
}

function parseVerifier(value: unknown, field: string): VerifierConfig {
  const action = parseAction(value, field);
  const raw = record(value, field);
  const verdictPath = raw.verdict_path;
  if (
    verdictPath !== undefined &&
    (typeof verdictPath !== "string" || verdictPath.trim().length === 0)
  ) {
    throw new Error(`${field}.verdict_path must be a non-empty string`);
  }
  if (
    action.script && (verdictPath !== undefined || raw.done_when !== undefined)
  ) {
    throw new Error(
      `${field}: verdict_path and done_when apply only to prompt verifiers`,
    );
  }
  const doneWhen = parseDoneWhen(raw.done_when, `${field}.done_when`);
  return {
    ...action,
    ...(typeof verdictPath === "string"
      ? { verdict_path: verdictPath.trim() }
      : {}),
    ...(doneWhen ? { done_when: doneWhen } : {}),
  };
}

function parseStringRecord(
  value: unknown,
  field: string,
): Record<string, string> {
  if (value === undefined) return {};
  const values = record(value, field);
  for (const [key, item] of Object.entries(values)) {
    if (!TEMPLATE_KEY.test(key)) {
      throw new Error(
        `${field}.${key} keys must match ${TEMPLATE_KEY.source}`,
      );
    }
    if (typeof item !== "string") {
      throw new Error(`${field}.${key} must be a string`);
    }
  }
  return values as Record<string, string>;
}

function parseSecrets(value: unknown): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || !ENV_NAME.test(item))
  ) {
    throw new Error("secrets must be an array of environment variable names");
  }
  return [...new Set(value)];
}

function parseAlign(value: unknown, field: string): IntervalAlign {
  if (value === undefined) return "spread";
  if (value !== "start" && value !== "end" && value !== "spread") {
    throw new Error(`${field} must be "start", "end", or "spread"`);
  }
  return value;
}

function parsePhase(value: unknown, field: string): IntervalPhase {
  if (value === undefined) return "before";
  if (value !== "before" && value !== "after") {
    throw new Error(`${field} must be "before" or "after"`);
  }
  return value;
}

function parseInterval(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${field} must be a number in (0, 1]`);
  }
  if (value <= 0 || value > 1) {
    throw new Error(`${field} must be a number in (0, 1]`);
  }
  return value;
}

function parseAt(value: unknown, field: string): number[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${field} must be a non-empty array of positive integers`);
  }
  const indices: number[] = [];
  for (const item of value) {
    if (!Number.isSafeInteger(item) || (item as number) < 1) {
      throw new Error(
        `${field} must be a non-empty array of positive integers`,
      );
    }
    indices.push(item as number);
  }
  return indices;
}

function rejectLegacyCadenceFields(
  gambit: Record<string, unknown>,
  index: number,
): void {
  const prefix = `gambits[${index}]`;
  if (gambit.generator_interval_ms !== undefined) {
    throw new Error(
      `${prefix}.generator_interval_ms is removed; use top-level iterations and gambit interval/align`,
    );
  }
  if (gambit.verifier_interval_ms !== undefined) {
    throw new Error(
      `${prefix}.verifier_interval_ms is removed; use top-level iterations and gambit interval/align`,
    );
  }
  if (gambit.max_iterations !== undefined) {
    throw new Error(
      `${prefix}.max_iterations is removed; set top-level iterations instead`,
    );
  }
}

function parseGambit(value: unknown, index: number): GambitConfig {
  const gambit = record(value, `gambits[${index}]`);
  rejectLegacyCadenceFields(gambit, index);
  if (gambit.name !== undefined && typeof gambit.name !== "string") {
    throw new Error(`gambits[${index}].name must be a string`);
  }
  if (gambit.one_shot !== undefined && typeof gambit.one_shot !== "boolean") {
    throw new Error(`gambits[${index}].one_shot must be a boolean`);
  }
  const oneShot = gambit.one_shot === true;
  const isPrimary = index === 0;

  if (isPrimary) {
    if (oneShot) {
      throw new Error(
        "gambits[0].one_shot is not supported; use --once or iterations: 1",
      );
    }
    if (gambit.interval !== undefined) {
      throw new Error(
        "gambits[0].interval is not allowed on the primary gambit",
      );
    }
    if (gambit.at !== undefined) {
      throw new Error("gambits[0].at is not allowed on the primary gambit");
    }
  } else if (!oneShot && gambit.interval === undefined) {
    throw new Error(
      `gambits[${index}] requires interval (fraction of iterations) or one_shot: true`,
    );
  } else if (oneShot && gambit.interval !== undefined) {
    throw new Error(
      `gambits[${index}]: one_shot tails must not set interval`,
    );
  }

  return {
    ...(typeof gambit.name === "string" ? { name: gambit.name } : {}),
    generator: parseAction(gambit.generator, `gambits[${index}].generator`),
    verifier: parseVerifier(gambit.verifier, `gambits[${index}].verifier`),
    ...(gambit.interval !== undefined
      ? {
        interval: parseInterval(gambit.interval, `gambits[${index}].interval`),
      }
      : {}),
    align: parseAlign(gambit.align, `gambits[${index}].align`),
    ...(gambit.at !== undefined
      ? { at: parseAt(gambit.at, `gambits[${index}].at`) }
      : {}),
    phase: parsePhase(gambit.phase, `gambits[${index}].phase`),
    one_shot: oneShot,
    metadata: parseStringRecord(gambit.metadata, `gambits[${index}].metadata`),
    secrets: parseSecrets(gambit.secrets),
  };
}

/** Parses a single gambit or a { gambits: [] } configuration document. */
export function parseUntilConfig(value: unknown): UntilConfig {
  const root = record(value, "gambit config");
  if (root.generator_interval_ms !== undefined) {
    throw new Error(
      "generator_interval_ms is removed; use top-level iterations and gambit interval/align",
    );
  }
  if (root.verifier_interval_ms !== undefined) {
    throw new Error(
      "verifier_interval_ms is removed; use top-level iterations and gambit interval/align",
    );
  }
  if (root.max_iterations !== undefined) {
    throw new Error(
      "max_iterations is removed; set top-level iterations instead",
    );
  }

  const gambitsRaw = root.gambits === undefined ? [root] : root.gambits;
  if (!Array.isArray(gambitsRaw) || gambitsRaw.length === 0) {
    throw new Error("gambits must be a non-empty array");
  }
  return {
    ...(root.sandbox === undefined
      ? {}
      : { sandbox: parseDnSandboxConfig(root.sandbox) }),
    iterations: positiveInteger(
      root.iterations,
      "iterations",
      DEFAULT_ITERATIONS,
    ),
    timeout_ms: positiveInteger(
      root.timeout_ms,
      "timeout_ms",
      DEFAULT_TIMEOUT_MS,
    ),
    gambits: gambitsRaw.map(parseGambit),
  };
}

function parseUntilDocument(
  content: string,
  configPath: string,
): Record<string, unknown> {
  const extension = configPath.toLowerCase().split(".").pop();
  if (extension === "json") return record(JSON.parse(content), "gambit config");
  if (extension === "toml") return record(parseToml(content), "gambit config");
  if (extension !== "md" && extension !== "markdown") {
    throw new Error("until config must be a .json, .toml, or .md file");
  }
  if (!content.startsWith("+++")) {
    throw new Error("markdown until configs require +++ TOML frontmatter");
  }
  const end = content.indexOf("\n+++", 3);
  if (end < 0) {
    throw new Error("markdown until config has unterminated frontmatter");
  }
  const root = record(parseToml(content.slice(4, end)), "gambit config");
  const body = content.slice(end + 5).trim();
  if (body !== "") {
    const generator = record(root.generator ?? {}, "generator");
    if (
      generator.url === undefined && generator.content === undefined &&
      generator.prompt === undefined && generator.script === undefined
    ) {
      root.generator = { ...generator, content: body };
    }
  }
  return root;
}

async function resolveActionSource(
  action: UntilAction,
  configDirectory: string,
): Promise<UntilAction> {
  if (!action.url) return action;
  const source = action.url.trim();
  if (isGitHubIssueUrl(source)) {
    const issue = await fetchIssueFromUrl(source);
    const content = (issue.body ?? "").trim();
    if (content === "") throw new Error(`until action url is empty: ${source}`);
    return { content };
  }
  const localPath = source.startsWith("file:") ? source.slice(5) : source;
  const content = await Deno.readTextFile(resolve(configDirectory, localPath));
  if (content.trim() === "") {
    throw new Error(`until action url is empty: ${source}`);
  }
  return { content };
}

/** Loads and normalizes a JSON, TOML, or markdown+frontmatter until config. */
export async function loadUntilConfig(
  configPath: string,
): Promise<UntilConfig> {
  const absolutePath = resolve(configPath);
  const raw = parseUntilDocument(
    await Deno.readTextFile(absolutePath),
    absolutePath,
  );
  const config = parseUntilConfig(raw);
  const configDirectory = dirname(absolutePath);
  const gambits = await Promise.all(config.gambits.map(async (gambit) => ({
    ...gambit,
    generator: await resolveActionSource(gambit.generator, configDirectory),
    verifier: {
      ...gambit.verifier,
      ...(await resolveActionSource(gambit.verifier, configDirectory)),
    },
  })));
  return { ...config, gambits };
}

/** Output paths produced by {@link importIssueAsUntilGoal}. */
export interface UntilImportResult {
  /** The primary file to pass to `dn until validate` or `dn until run`. */
  configPath: string;
  /** The sidecar issue body path when split output was requested. */
  bodyPath?: string;
}

function importSlug(issue: IssueData): string {
  return suggestPlanNameFromTitle(issue.title, 5) ?? `issue-${issue.number}`;
}

function untilFrontmatter(
  verifierPrompt: string,
  generatorUrl?: string,
): string {
  const generator = generatorUrl === undefined
    ? ""
    : `\n[generator]\nurl = ${JSON.stringify(generatorUrl)}\n`;
  return `+++\niterations = ${DEFAULT_ITERATIONS}\n${generator}\n[verifier]\nprompt = ${
    JSON.stringify(verifierPrompt)
  }\n+++\n\n`;
}

/**
 * Renders a fetched GitHub issue as an until goal document.
 *
 * The default form keeps the issue body as the markdown generator. Split form
 * output uses a TOML config whose generator points to a neighboring markdown
 * body file. Neither form mutates GitHub or starts an until run.
 */
export function renderUntilImport(
  issue: IssueData,
  split = false,
): { markdown: string; body?: string } {
  const body = issue.body;
  if (body.trim().length === 0) {
    throw new Error(`Issue #${issue.number} has an empty body`);
  }
  if (split) {
    return {
      markdown: `[generator]\nurl = ${
        JSON.stringify(`./${importSlug(issue)}.md`)
      }\n\n[verifier]\nprompt = ${JSON.stringify(DEFAULT_IMPORT_VERIFIER)}\n`,
      body: body.endsWith("\n") ? body : `${body}\n`,
    };
  }
  const verifier = untilFrontmatter(DEFAULT_IMPORT_VERIFIER);
  return {
    markdown: `${verifier}${body.endsWith("\n") ? body : `${body}\n`}`,
  };
}

/**
 * Writes a fetched issue to a local until goal file next to the working
 * directory, returning the paths written.
 */
export async function importIssueAsUntilGoal(
  issue: IssueData,
  directory = Deno.cwd(),
  split = false,
): Promise<UntilImportResult> {
  const slug = importSlug(issue);
  const rendered = renderUntilImport(issue, split);
  const configPath = join(directory, `${slug}${split ? ".toml" : ".md"}`);
  if (split) {
    const bodyPath = join(directory, `${slug}.md`);
    await Deno.writeTextFile(bodyPath, rendered.body ?? "");
    await Deno.writeTextFile(
      configPath,
      `iterations = ${DEFAULT_ITERATIONS}\n\n${rendered.markdown}`,
    );
    return { configPath, bodyPath };
  }
  await Deno.writeTextFile(configPath, rendered.markdown);
  return { configPath };
}

/**
 * Computes 1-based iteration indices where an interval gambit should fire.
 *
 * Fire count is `min(n, floor(n * interval))`. With `at`, those indices replace
 * `align` (length must be ≤ fire count and each index in `1..n`).
 */
export function scheduleIntervalIterations(
  n: number,
  interval: number,
  align: IntervalAlign = "spread",
  at?: number[],
): number[] {
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error("n must be a positive integer");
  }
  if (!(interval > 0 && interval <= 1)) {
    throw new Error("interval must be a number in (0, 1]");
  }
  const fireCount = Math.min(n, Math.floor(n * interval));
  if (at !== undefined) {
    if (at.length === 0) {
      throw new Error("at must be a non-empty array of positive integers");
    }
    if (at.length > fireCount) {
      throw new Error(
        `at length ${at.length} exceeds floor(iterations * interval) = ${fireCount}`,
      );
    }
    const unique = new Set<number>();
    for (const index of at) {
      if (!Number.isSafeInteger(index) || index < 1 || index > n) {
        throw new Error(`at indices must be integers in 1..${n}`);
      }
      unique.add(index);
    }
    return [...unique].sort((a, b) => a - b);
  }
  if (fireCount <= 0) return [];
  let slots: number[];
  if (align === "start") {
    slots = Array.from({ length: fireCount }, (_, i) => i + 1);
  } else if (align === "end") {
    slots = Array.from(
      { length: fireCount },
      (_, i) => n - fireCount + 1 + i,
    );
  } else {
    slots = Array.from({ length: fireCount }, (_, i) => {
      const raw = Math.round((i + 1) * n / (fireCount + 1));
      return Math.max(1, Math.min(n, raw));
    });
  }
  const unique: number[] = [];
  for (const slot of slots) {
    if (!unique.includes(slot)) unique.push(slot);
  }
  return unique;
}

/**
 * Substitutes `{{key}}` placeholders from metadata and prepends a Context block
 * so metadata is never silent for prompt actions.
 */
export function applyMetadataToPrompt(
  prompt: string,
  metadata: Record<string, string>,
): string {
  let rendered = prompt;
  for (const [key, value] of Object.entries(metadata)) {
    rendered = rendered.replaceAll(`{{${key}}}`, value);
  }
  if (Object.keys(metadata).length === 0) return rendered;
  const contextLines = Object.entries(metadata)
    .map(([key, value]) => `- ${key}: ${value}`)
    .join("\n");
  return `## Context\n\n${contextLines}\n\n${rendered}`;
}

function appendVerdictInstructions(
  prompt: string,
  verdictPath: string,
): string {
  return `${prompt}

## Done check

When the goal is met, write exactly this JSON to \`${verdictPath}\` (create
parent directories if needed):

\`\`\`json
{ "done": true, "reason": "short note" }
\`\`\`

If the goal is not met yet, write \`{ "done": false, "reason": "..." }\` to the
same path, or omit the file. Do not rely on stdout alone for the done signal.
`;
}

/**
 * Finds the last fenced JSON block or last JSON object in text.
 * Returns null when nothing parseable is found.
 */
export function extractVerdictJson(text: string): { done?: unknown } | null {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    const body = fenced[i][1]?.trim() ?? "";
    try {
      const parsed = JSON.parse(body) as { done?: unknown };
      if (typeof parsed === "object" && parsed !== null) return parsed;
    } catch {
      // try earlier fence / fallback
    }
  }
  const start = text.lastIndexOf("{");
  if (start === -1) return null;
  for (let end = text.length; end > start; end--) {
    const slice = text.slice(start, end).trim();
    try {
      const parsed = JSON.parse(slice) as { done?: unknown };
      if (typeof parsed === "object" && parsed !== null) return parsed;
    } catch {
      // shrink until parse succeeds or give up
    }
  }
  return null;
}

async function readVerdictFile(
  workspaceRoot: string,
  verdictPath: string,
): Promise<{ done?: unknown } | null> {
  const absolute = resolve(workspaceRoot, verdictPath);
  try {
    const text = await Deno.readTextFile(absolute);
    return JSON.parse(text) as { done?: unknown };
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/**
 * Resolves whether a prompt verifier reported done.
 * Order: verdict file → extracted stdout JSON → optional stdout_contains.
 */
export async function resolvePromptDone(
  workspaceRoot: string,
  verifier: VerifierConfig,
  result: ExecResult,
  strictVerdict: boolean,
): Promise<boolean> {
  if (result.code !== 0) return false;

  const verdictPath = verifier.verdict_path ?? DEFAULT_VERDICT_PATH;
  const fromFile = await readVerdictFile(workspaceRoot, verdictPath);
  if (fromFile !== null) {
    return fromFile.done === true;
  }

  const fromStdout = extractVerdictJson(result.stdout);
  if (fromStdout !== null) {
    return fromStdout.done === true;
  }

  if (verifier.done_when?.stdout_contains) {
    return result.stdout.includes(verifier.done_when.stdout_contains);
  }

  if (strictVerdict) {
    throw new Error(
      `prompt verifier produced no verdict file at ${verdictPath} and no parseable JSON in stdout`,
    );
  }
  console.warn(
    `until: no verdict at ${verdictPath} and no JSON in stdout; treating as not done`,
  );
  return false;
}

function withGambitSecrets(
  config: DnSandboxConfig,
  gambits: GambitConfig[],
): DnSandboxConfig {
  const secrets = [...new Set(gambits.flatMap((gambit) => gambit.secrets))];
  if (secrets.length === 0) return config;
  return {
    ...config,
    docker: {
      ...config.docker,
      env_pass_through: [
        ...new Set([...config.docker.env_pass_through, ...secrets]),
      ],
    },
  };
}

async function runScript(
  script: string,
  workspaceRoot: string,
): Promise<ExecResult> {
  const sandbox = getCurrentSandboxContext();
  if (sandbox) {
    return await sandbox.runner.exec(sandbox.handle, ["sh", "-c", script], {
      cwd: sandbox.handle.workspace,
    });
  }
  const output = await new Deno.Command("sh", {
    args: ["-c", script],
    cwd: workspaceRoot,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

async function ensureVerdictDir(
  workspaceRoot: string,
  verdictPath: string,
): Promise<void> {
  const absolute = resolve(workspaceRoot, verdictPath);
  await Deno.mkdir(dirname(absolute), { recursive: true });
}

async function runAction(
  action: UntilAction,
  workspaceRoot: string,
  agent: AgentSelection,
  metadata: Record<string, string>,
  verifierExtras?: Pick<VerifierConfig, "verdict_path">,
): Promise<ExecResult> {
  if (action.script) return await runScript(action.script, workspaceRoot);
  let prompt = applyMetadataToPrompt(
    action.content ?? action.prompt!,
    metadata,
  );
  if (verifierExtras) {
    const verdictPath = verifierExtras.verdict_path ?? DEFAULT_VERDICT_PATH;
    await ensureVerdictDir(workspaceRoot, verdictPath);
    prompt = appendVerdictInstructions(prompt, verdictPath);
  }
  const promptPath = await Deno.makeTempFile({
    dir: workspaceRoot,
    prefix: ".dn-until-",
    suffix: ".md",
  });
  try {
    await Deno.writeTextFile(promptPath, prompt);
    return await runAgentPhaseInSandbox(
      "implement",
      promptPath,
      workspaceRoot,
      false,
      agent.harness,
      undefined,
      toAgentRunOptions(agent),
    );
  } finally {
    await Deno.remove(promptPath).catch(() => undefined);
  }
}

async function verifierSucceeded(
  workspaceRoot: string,
  verifier: VerifierConfig,
  result: ExecResult,
  strictVerdict: boolean,
): Promise<boolean> {
  if (verifier.script) return result.code === 0;
  return await resolvePromptDone(
    workspaceRoot,
    verifier,
    result,
    strictVerdict,
  );
}

async function runGambitTick(
  gambit: GambitConfig,
  label: string,
  workspaceRoot: string,
  agent: AgentSelection,
  strictVerdict: boolean,
  options: { softVerifier: boolean },
): Promise<boolean> {
  console.log(`until ${label}: generator`);
  const generator = await runAction(
    gambit.generator,
    workspaceRoot,
    agent,
    gambit.metadata,
  );
  if (generator.code !== 0) {
    throw new Error(
      `Generator ${label} failed with exit code ${generator.code}: ${
        generator.stderr || generator.stdout
      }`,
    );
  }
  const verifier = await runAction(
    gambit.verifier,
    workspaceRoot,
    agent,
    gambit.metadata,
    (gambit.verifier.content ?? gambit.verifier.prompt)
      ? { verdict_path: gambit.verifier.verdict_path }
      : undefined,
  );
  const done = await verifierSucceeded(
    workspaceRoot,
    gambit.verifier,
    verifier,
    strictVerdict,
  );
  if (done) {
    console.log(`until ${label}: verifier reported done`);
    return true;
  }
  if (options.softVerifier) {
    console.log(
      `until ${label}: verifier not done (continuing)` +
        (verifier.stderr ? `; stderr: ${verifier.stderr.slice(0, 500)}` : ""),
    );
    return false;
  }
  if (!gambit.verifier.script) {
    console.log(
      `until ${label}: verifier not done yet` +
        (verifier.stderr ? `; stderr: ${verifier.stderr.slice(0, 500)}` : ""),
    );
  }
  return false;
}

/**
 * Runs an until config: primary gambit each iteration, interval satellites on
 * schedule, then optional one_shot tails after primary success.
 */
export async function runUntil(
  config: UntilConfig,
  workspaceRoot: string,
  agent: AgentHarness | AgentSelection,
  options: RunUntilOptions,
): Promise<void> {
  const [primary, ...rest] = config.gambits;
  if (!primary) {
    throw new Error("gambits must be a non-empty array");
  }
  const selection = asAgentSelection(agent);
  const intervalGambits = rest.filter((gambit) => !gambit.one_shot);
  const tailGambits = rest.filter((gambit) => gambit.one_shot);
  const limit = options.once ? 1 : config.iterations;
  const strictVerdict = options.strictVerdict === true;
  const startedAt = Date.now();
  const primaryLabel = primary.name ?? "primary";

  const schedules = intervalGambits.map((gambit) => {
    const interval = gambit.interval!;
    const slots = scheduleIntervalIterations(
      limit,
      interval,
      gambit.align,
      gambit.at,
    );
    return { gambit, slots: new Set(slots) };
  });

  for (let iteration = 1; iteration <= limit; iteration++) {
    if (Date.now() - startedAt > config.timeout_ms) {
      throw new Error(`until timed out after ${config.timeout_ms}ms`);
    }
    console.log(`until: iteration ${iteration}/${limit}`);

    for (const { gambit, slots } of schedules) {
      if (!slots.has(iteration) || gambit.phase !== "before") continue;
      const label = gambit.name ?? "interval";
      console.log(
        `until ${label}: interval tick at iteration ${iteration}`,
      );
      await runGambitTick(
        gambit,
        label,
        workspaceRoot,
        selection,
        strictVerdict,
        { softVerifier: true },
      );
    }

    const primaryDone = await runGambitTick(
      primary,
      primaryLabel,
      workspaceRoot,
      selection,
      strictVerdict,
      { softVerifier: false },
    );

    for (const { gambit, slots } of schedules) {
      if (!slots.has(iteration) || gambit.phase !== "after") continue;
      const label = gambit.name ?? "interval";
      console.log(
        `until ${label}: interval tick at iteration ${iteration}`,
      );
      await runGambitTick(
        gambit,
        label,
        workspaceRoot,
        selection,
        strictVerdict,
        { softVerifier: true },
      );
    }

    if (primaryDone) {
      for (const gambit of tailGambits) {
        const label = gambit.name ?? "tail";
        console.log(`until ${label}: one_shot tail`);
        const ok = await runGambitTick(
          gambit,
          label,
          workspaceRoot,
          selection,
          strictVerdict,
          { softVerifier: false },
        );
        if (!ok) {
          throw new Error(
            `Tail gambit ${label} verifier did not report done`,
          );
        }
      }
      return;
    }
  }
  throw new Error(
    `Primary gambit ${primaryLabel} did not complete within ${limit} iteration(s)`,
  );
}

function showHelp(): void {
  console.log(
    `dn until - Bounded multi-tick generator/verifier gambits

Usage:
  dn until import <issue-url|number> [--split]
  dn until validate <gambit.json|gambit.toml|gambit.md>
  dn until run <gambit.json|gambit.toml|gambit.md> [--once] [--strict-verdict] [--workspace-root <path>] [--agent <agent>]

One primary tick is loop-like (see dn loop). dn until repeats that tick up to
top-level iterations until the primary verifier reports done, and schedules
optional interval gambits as a fraction of that bound (interval + align/at).

Each action has exactly one of url, content, or script. JSON prompt is an alias
for content. Script verifiers report done
with exit code 0. Prompt verifiers write JSON to ${DEFAULT_VERDICT_PATH}
(or verifier.verdict_path), emit JSON in stdout, or match
verifier.done_when.stdout_contains. Interval gambit verifier failures are soft
(log and continue); primary and one_shot tail verifier failures are hard.
`,
  );
}

async function handleUntilImport(args: string[]): Promise<void> {
  const [issueInput, ...options] = args;
  if (!issueInput) {
    throw new Error("Usage: dn until import <issue-url|number> [--split]");
  }
  let split = false;
  for (const option of options) {
    if (option === "--split") split = true;
    else throw new Error(`Unknown until import option: ${option}`);
  }
  const issueUrl = await resolveIssueUrlInput(issueInput);
  const issue = await fetchIssueFromUrl(issueUrl);
  const result = await importIssueAsUntilGoal(issue, Deno.cwd(), split);
  console.log(`Wrote until goal: ${result.configPath}`);
  if (result.bodyPath) console.log(`Wrote issue body: ${result.bodyPath}`);
}

/** Handles the `dn until` command. */
export async function handleUntil(
  args: string[],
  globalAgent: AgentSelection | null = null,
  globalSandbox: SandboxFlagValue | null = null,
): Promise<void> {
  const { rest: argsAfterContext } = extractContextFiles(args);
  const { sandbox: localSandbox, rest } = extractSandboxFlag(argsAfterContext);
  const [command, configPath, ...options] = rest;
  if (command === "help" || command === "--help" || command === "-h") {
    return showHelp();
  }
  if (command === "import") {
    return await handleUntilImport(
      [configPath, ...options].filter((value) => value !== undefined),
    );
  }
  if ((command !== "validate" && command !== "run") || !configPath) {
    throw new Error("Usage: dn until <import|validate|run> <path-or-issue>");
  }
  let once = false;
  let strictVerdict = false;
  let workspaceRoot = Deno.cwd();
  const { selection: localAgent, rest: optionRest } =
    extractAgentSelectionFromArgs(options);
  for (let index = 0; index < optionRest.length; index++) {
    if (optionRest[index] === "--once") once = true;
    else if (optionRest[index] === "--strict-verdict") strictVerdict = true;
    else if (
      optionRest[index] === "--workspace-root" && optionRest[index + 1]
    ) {
      workspaceRoot = resolve(optionRest[++index]);
    } else throw new Error(`Unknown until option: ${optionRest[index]}`);
  }
  const parsed = await loadUntilConfig(configPath);
  if (command === "validate") {
    console.log(`Valid gambit config with ${parsed.gambits.length} gambit(s).`);
    return;
  }
  const agent = await resolveLocalAgentHarness({
    repoRoot: workspaceRoot,
    agent: mergeAgentSelections(globalAgent, localAgent),
  });
  const sandboxFlag = resolveSandboxFlagValue(globalSandbox, localSandbox);
  const resolvedSandbox = parsed.sandbox
    ? (() => {
      const provider = resolveSandboxProvider({
        cliFlag: sandboxFlag,
        envProvider: Deno.env.get("DN_SANDBOX_PROVIDER") ?? null,
        configProvider: parsed.sandbox.provider,
      });
      return {
        provider,
        config: withSandboxProvider(parsed.sandbox, provider),
      };
    })()
    : await resolveSandboxConfig(workspaceRoot, sandboxFlag);
  resolvedSandbox.config = withGambitSecrets(
    resolvedSandbox.config,
    parsed.gambits,
  );
  await runWithSandboxLifecycle(
    { repoRoot: workspaceRoot, ...resolvedSandbox },
    async () => {
      await runUntil(parsed, workspaceRoot, agent, { once, strictVerdict });
    },
  );
}
