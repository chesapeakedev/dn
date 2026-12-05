// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import {
  isNotFoundError,
  makeDirectory,
  readTextFile,
  removePath,
  statInfo,
  writeTextFile,
} from "../runtime/files.ts";
import { dirname, join } from "../runtime/path.ts";
import {
  type AgentHarness,
  parseAgentHarness,
} from "../github/agentHarness.ts";
import { parseDnSandboxConfig } from "../sandbox/config.ts";
import type { DnSandboxConfig } from "../sandbox/types.ts";
import { validateSandboxPrerequisites } from "../sandbox/validate.ts";
import { $ } from "@david/dax";
import { computeSha256 } from "./mod.ts";
import { resolveDnConfig } from "../config/resolve.ts";

/** Relative path to the legacy Actions bridge (deprecated; use root `dn.json`). */
export const DN_CONFIG_REL_PATH = ".github/dn/config.json";

/** Relative path to the generated agent install script. */
export const DN_INSTALL_SCRIPT_REL_PATH = ".github/dn/install-agent.sh";

const INSTALL_SCRIPT_TEMPLATE_URL = new URL(
  "../../templates/workflows/install-agent.sh",
  import.meta.url,
);

/**
 * JSON shape for `.github/dn/config.json` in consumer repositories.
 */
export interface DnWorkflowAgentConfig {
  /** Config schema version. */
  schema_version: "1.0" | "1.1";
  /** Preferred agent harness for all dn workflows in this repo. */
  agent: AgentHarness;
  /** Optional sandbox provider settings (schema 1.1). */
  sandbox?: DnSandboxConfig;
}

/**
 * Result of installing workflow support files.
 */
export interface WorkflowSupportWriteResult {
  /** Absolute path written or targeted. */
  path: string;
  /** Whether the file was written. */
  written: boolean;
  /** Dry run only reported the operation. */
  dry_run: boolean;
}

/**
 * Returns the GitHub Actions secret name required for an agent harness in CI.
 */
export function requiredSecretForAgent(
  agent: AgentHarness,
):
  | "OPENAI_API_KEY"
  | "ANTHROPIC_API_KEY"
  | "CURSOR_API_KEY"
  | "COPILOT_GITHUB_TOKEN" {
  if (agent === "opencode") return "OPENAI_API_KEY";
  if (agent === "claude") {
    return "ANTHROPIC_API_KEY";
  }
  if (agent === "cursor") {
    return "CURSOR_API_KEY";
  }
  if (agent === "copilot") {
    return "COPILOT_GITHUB_TOKEN";
  }
  return "OPENAI_API_KEY";
}

/**
 * Human setup hint for configuring the secret matching an agent.
 */
export function secretSetupHint(agent: AgentHarness): string {
  const secret = requiredSecretForAgent(agent);
  return `gh secret set ${secret}`;
}

/**
 * Parses and validates `.github/dn/config.json` content.
 */
export function parseDnWorkflowAgentConfig(
  content: string,
): DnWorkflowAgentConfig {
  const parsed = JSON.parse(content) as Record<string, unknown>;
  const schemaVersion = parsed.schema_version;
  if (schemaVersion !== "1.0" && schemaVersion !== "1.1") {
    throw new Error(
      `${DN_CONFIG_REL_PATH} schema_version must be "1.0" or "1.1"`,
    );
  }
  if (typeof parsed.agent !== "string") {
    throw new Error(`${DN_CONFIG_REL_PATH} must include string field "agent"`);
  }
  const agent = parseAgentHarness(parsed.agent);

  if (schemaVersion === "1.0") {
    return { schema_version: "1.0", agent };
  }

  const sandbox = parsed.sandbox === undefined
    ? undefined
    : parseDnSandboxConfig(parsed.sandbox);
  return {
    schema_version: "1.1",
    agent,
    ...(sandbox ? { sandbox } : {}),
  };
}

/**
 * Reads the consumer repo agent config when present.
 */
export async function readDnWorkflowAgentConfig(
  repoRoot: string,
): Promise<DnWorkflowAgentConfig | null> {
  const resolved = await resolveDnConfig({ repoRoot, includeUser: false });
  if (!resolved.agent) return null;
  return {
    schema_version: resolved.sandbox ? "1.1" : "1.0",
    agent: resolved.agent,
    ...(resolved.sandbox ? { sandbox: resolved.sandbox } : {}),
  };
}

/**
 * Serializes a valid agent config document.
 */
export function formatDnWorkflowAgentConfig(
  agent: AgentHarness,
): string {
  const config: DnWorkflowAgentConfig = {
    schema_version: "1.0",
    agent,
  };
  return JSON.stringify(config, null, 2) + "\n";
}

async function readSupportTemplate(url: URL): Promise<string> {
  if (url.protocol === "file:") {
    return await readTextFile(url);
  }
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Failed to load dn support template: HTTP ${response.status}`,
    );
  }
  return await response.text();
}

/**
 * Installs workflow support files for agent harness installation in CI.
 *
 * Updates repository `dn.json` when `--agent` is passed. Refreshes
 * `.github/dn/install-agent.sh` from the shipped template when an agent is
 * configured in `dn.json`.
 */
export async function installWorkflowSupport(
  repoRoot: string,
  options: {
    agent?: AgentHarness;
    dryRun?: boolean;
  } = {},
): Promise<WorkflowSupportWriteResult[]> {
  const results: WorkflowSupportWriteResult[] = [];
  const dryRun = options.dryRun === true;

  if (options.agent !== undefined) {
    const { upsertRepositoryHarnessAgent } = await import(
      "../config/actions.ts"
    );
    const upsert = await upsertRepositoryHarnessAgent(
      repoRoot,
      options.agent,
      { dryRun },
    );
    results.push({
      path: upsert.path,
      written: upsert.written,
      dry_run: dryRun,
    });
  }

  const config = await readDnWorkflowAgentConfig(repoRoot);
  if (config !== null || options.agent !== undefined) {
    results.push(await refreshInstallAgentScript(repoRoot, { dryRun }));
  }

  return results;
}

async function refreshInstallAgentScript(
  repoRoot: string,
  options: { dryRun?: boolean },
): Promise<WorkflowSupportWriteResult> {
  const scriptPath = join(repoRoot, DN_INSTALL_SCRIPT_REL_PATH);
  const content = await readSupportTemplate(INSTALL_SCRIPT_TEMPLATE_URL);
  const dryRun = options.dryRun === true;
  if (!dryRun) {
    await makeDirectory(dirname(scriptPath), { recursive: true });
    await writeTextFile(scriptPath, content);
  }
  return {
    path: scriptPath,
    written: !dryRun,
    dry_run: dryRun,
  };
}

/**
 * Removes the retired generated install script when it was not customized.
 * Returns `"modified"` without removing user-owned content.
 */
export async function removeLegacyInstallScript(
  repoRoot: string,
  options: { dryRun?: boolean } = {},
): Promise<"missing" | "removed" | "modified"> {
  const scriptPath = join(repoRoot, DN_INSTALL_SCRIPT_REL_PATH);
  try {
    const installed = await readTextFile(scriptPath);
    const canonical = await readSupportTemplate(INSTALL_SCRIPT_TEMPLATE_URL);
    if (installed !== canonical) return "modified";
    if (options.dryRun !== true) await removePath(scriptPath);
    return "removed";
  } catch (error) {
    if (isNotFoundError(error)) return "missing";
    throw error;
  }
}

/**
 * Expected sha256 checksum for the shipped install-agent.sh template.
 */
export async function expectedInstallScriptChecksum(): Promise<string> {
  const script = await readSupportTemplate(INSTALL_SCRIPT_TEMPLATE_URL);
  return await computeSha256(script);
}

/**
 * Validates that the installed support script matches the shipped template.
 */
export async function getInstallScriptStatus(
  repoRoot: string,
): Promise<"missing" | "current" | "outdated"> {
  const scriptPath = join(repoRoot, DN_INSTALL_SCRIPT_REL_PATH);
  try {
    const installed = await readTextFile(scriptPath);
    const expected = await expectedInstallScriptChecksum();
    const installedChecksum = await computeSha256(installed);
    return installedChecksum === expected ? "current" : "outdated";
  } catch (error) {
    if (isNotFoundError(error)) {
      return "missing";
    }
    throw error;
  }
}

/**
 * Extracts `--agent <name>` from CLI args. Returns the remaining args.
 */
export function extractAgentFlag(
  args: string[],
): { agent: AgentHarness | undefined; rest: string[] } {
  const rest: string[] = [];
  let agent: AgentHarness | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--agent") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("Missing value for --agent");
      }
      agent = parseAgentHarness(value);
      i++;
      continue;
    }
    rest.push(arg);
  }

  return { agent, rest };
}

function parseGitHubRemoteUrl(
  url: string,
): { owner: string; repo: string } | null {
  const patterns = [
    /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/|$)/,
    /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/,
  ];
  for (const pattern of patterns) {
    const match = url.match(pattern);
    if (match) {
      return { owner: match[1], repo: match[2] };
    }
  }
  return null;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await statInfo(path);
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
}

/**
 * Normalizes `sl paths` output (`url` or `default = url`) to a remote URL.
 */
function normalizeSaplingRemote(raw: string): string {
  const trimmed = raw.trim();
  const separator = trimmed.indexOf("=");
  if (separator === -1) return trimmed;
  return trimmed.slice(separator + 1).trim();
}

/**
 * Resolves owner/repo from a checkout without GraphQL verification.
 *
 * Prefers Sapling when `.sl` is present and only probes Git when `.git`
 * exists, so Sapling-only checkouts never emit `fatal: not a git repository`.
 */
export async function resolveRepoFromRoot(
  repoRoot: string,
): Promise<{ owner: string; repo: string } | null> {
  const hasSapling = await pathExists(join(repoRoot, ".sl"));
  const hasGit = await pathExists(join(repoRoot, ".git"));
  if (!hasSapling && !hasGit) return null;

  // Prefer native Sapling metadata when both are present; never probe a VCS
  // whose checkout metadata is missing (avoids noisy git failures under sl).
  const readers: Array<() => Promise<string>> = [];
  if (hasSapling) {
    readers.push(async () =>
      normalizeSaplingRemote(
        await $`sl -R ${repoRoot} paths default`.quiet("stderr").text(),
      )
    );
  }
  if (hasGit) {
    readers.push(async () =>
      (await $`git -C ${repoRoot} remote get-url origin`.quiet("stderr")
        .text()).trim()
    );
  }

  for (const readRemote of readers) {
    try {
      const parsed = parseGitHubRemoteUrl(await readRemote());
      if (parsed) {
        return parsed;
      }
    } catch {
      // try next VCS command
    }
  }

  return null;
}

/**
 * Non-fatal validation for workflow agent config and required secrets.
 */
export async function validateWorkflowAgentSetup(
  repoRoot: string,
): Promise<Array<{ code: string; message: string }>> {
  const warnings: Array<{ code: string; message: string }> = [];
  const config = await readDnWorkflowAgentConfig(repoRoot);

  if (!config) {
    warnings.push({
      code: "dn_config_missing",
      message:
        `Repository dn.json is missing harness.defaults.agent (or legacy top-level agent). Run: dn init workflows --agent <opencode|cursor|claude|codex|copilot>`,
    });
    return warnings;
  }

  const scriptStatus = await getInstallScriptStatus(repoRoot);
  if (scriptStatus === "outdated") {
    warnings.push({
      code: "dn_install_script_outdated",
      message:
        `${DN_INSTALL_SCRIPT_REL_PATH} is outdated. Run: dn workflows update`,
    });
  } else if (scriptStatus === "missing") {
    warnings.push({
      code: "dn_install_script_missing",
      message:
        `${DN_INSTALL_SCRIPT_REL_PATH} is missing. Run: dn workflows install`,
    });
  }

  const requiredSecret = requiredSecretForAgent(config.agent);
  try {
    const resolved = await resolveRepoFromRoot(repoRoot);
    if (!resolved) {
      warnings.push({
        code: "agent_secret_check_skipped",
        message:
          `Could not determine GitHub repository from ${repoRoot} to verify ${requiredSecret}`,
      });
    } else {
      const { listRepositoryActionSecrets } = await import(
        "../github/secrets.ts"
      );
      const { owner, repo } = resolved;
      const secrets = await listRepositoryActionSecrets(owner, repo);
      if (!secrets.has(requiredSecret)) {
        warnings.push({
          code: "agent_secret_missing",
          message:
            `Agent "${config.agent}" requires repository secret ${requiredSecret}. Run: ${
              secretSetupHint(config.agent)
            }`,
        });
      }
    }
  } catch (error) {
    warnings.push({
      code: "agent_secret_check_skipped",
      message:
        `Could not verify ${requiredSecret} for agent "${config.agent}": ${
          error instanceof Error ? error.message : String(error)
        }`,
    });
  }

  if (config.sandbox) {
    const sandboxWarnings = await validateSandboxPrerequisites(
      config.sandbox.provider,
    );
    warnings.push(...sandboxWarnings);
  }

  return warnings;
}
