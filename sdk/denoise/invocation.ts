// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

/**
 * Owner-session helpers for Denoise `POST /api/github/dispatch`.
 */

import {
  loadWorkflowManifest,
  validateDispatchPayload,
} from "../workflows/mod.ts";
import {
  githubActionsRunnerId,
  type KickstartInvocationSource,
} from "../runner/types.ts";
import { loadRunnerCredential } from "../runner/config.ts";
import { DEFAULT_DENOISE_API_URL } from "../runner/client.ts";
import { denoiseApiRequest } from "./client.ts";
import { resolveGitHubToken } from "../github/token.ts";

export const DN_DISPATCH_SCHEMA_VERSION = "1.0" as const;

export type DnDispatchEventType =
  | "dn.meld_issue_plan"
  | "dn.kickstart_issue";

export type DnPublishMode = "none" | "pr" | "direct";
export type DnPlanVerbosity = "low" | "medium" | "high";

export interface DnMeldIssuePlanPayload {
  schema_version: typeof DN_DISPATCH_SCHEMA_VERSION;
  dispatch_id: string;
  issue_numbers?: number[];
  issue_number?: number;
  issue_url?: string;
  plan_name?: string;
  agent?: string;
}

export interface DnKickstartIssuePayload {
  schema_version: typeof DN_DISPATCH_SCHEMA_VERSION;
  dispatch_id: string;
  issue_number?: number;
  issue_url?: string;
  issue_title?: string;
  agent?: string;
  awp?: boolean;
  publish?: DnPublishMode;
  steer?: string;
  verbosity?: DnPlanVerbosity;
  pause_after?: "plan";
  skip_plan?: boolean;
  plan_file?: string;
  plan_timeout_ms?: number;
  implement_timeout_ms?: number;
}

export type DnDispatchPayload =
  | DnMeldIssuePlanPayload
  | DnKickstartIssuePayload;

export interface ResolvedDispatchRuntime {
  source: KickstartInvocationSource;
  runnerId?: string;
}

export interface DispatchDenoiseInvocationInput {
  owner: string;
  repo: string;
  eventType: DnDispatchEventType;
  payload: DnDispatchPayload;
  runtime: ResolvedDispatchRuntime;
  executionRepository?: string;
  apiUrl?: string;
  githubToken?: string;
  fetch?: typeof fetch;
}

export interface DispatchDenoiseInvocationResult {
  dispatch_id: string;
}

export interface DenoiseDispatchRunRecord {
  dispatchId: string;
  status?: string;
  eventType?: string;
  source?: string;
  error?: string;
}

const TERMINAL_DISPATCH_STATUSES = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "awaiting_review",
]);

export function createDnMeldIssuePlanPayload(options: {
  issueNumbers?: number[];
  issueNumber?: number;
  issueUrl?: string;
  dispatchId?: string;
  planName?: string;
  agent?: string;
}): DnMeldIssuePlanPayload {
  const payload: DnMeldIssuePlanPayload = {
    schema_version: DN_DISPATCH_SCHEMA_VERSION,
    dispatch_id: options.dispatchId ?? crypto.randomUUID(),
  };
  if (options.issueNumbers != null) {
    if (options.issueNumbers.length === 0) {
      throw new Error("Select at least one GitHub issue to meld.");
    }
    payload.issue_number = options.issueNumbers[0];
    if (options.issueNumbers.length > 1) {
      payload.issue_numbers = options.issueNumbers.slice(1);
    }
  } else if (options.issueUrl != null && options.issueUrl.trim() !== "") {
    payload.issue_url = options.issueUrl.trim();
  } else if (
    options.issueNumber != null && Number.isFinite(options.issueNumber)
  ) {
    payload.issue_number = options.issueNumber;
  }
  if (options.planName) payload.plan_name = options.planName;
  if (options.agent) payload.agent = options.agent;
  return payload;
}

export function createDnKickstartIssuePayload(options: {
  issueNumber?: number;
  issueUrl?: string;
  issueTitle?: string;
  dispatchId?: string;
  agent?: string;
  awp?: boolean;
  publish?: DnPublishMode;
  steer?: string;
  verbosity?: DnPlanVerbosity;
  pauseAfter?: "plan";
  skipPlan?: boolean;
  planFile?: string;
  planTimeoutMs?: number;
  implementTimeoutMs?: number;
}): DnKickstartIssuePayload {
  const payload: DnKickstartIssuePayload = {
    schema_version: DN_DISPATCH_SCHEMA_VERSION,
    dispatch_id: options.dispatchId ?? crypto.randomUUID(),
  };
  if (options.issueUrl != null && options.issueUrl.trim() !== "") {
    payload.issue_url = options.issueUrl.trim();
  } else if (
    options.issueNumber != null && Number.isFinite(options.issueNumber)
  ) {
    payload.issue_number = options.issueNumber;
  }
  const issueTitle = options.issueTitle?.trim();
  if (issueTitle != null && issueTitle !== "") {
    payload.issue_title = issueTitle;
  }
  if (options.agent) payload.agent = options.agent;
  if (options.publish) payload.publish = options.publish;
  else if (options.awp === false) payload.awp = false;
  if (options.steer != null && options.steer.trim() !== "") {
    payload.steer = options.steer.trim();
  }
  if (options.verbosity != null) payload.verbosity = options.verbosity;
  if (options.pauseAfter === "plan") payload.pause_after = "plan";
  if (options.skipPlan === true) payload.skip_plan = true;
  if (options.planFile != null && options.planFile.trim() !== "") {
    payload.plan_file = options.planFile.trim();
  }
  if (
    options.planTimeoutMs != null && Number.isFinite(options.planTimeoutMs) &&
    options.planTimeoutMs > 0
  ) {
    payload.plan_timeout_ms = Math.round(options.planTimeoutMs);
  }
  if (
    options.implementTimeoutMs != null &&
    Number.isFinite(options.implementTimeoutMs) &&
    options.implementTimeoutMs > 0
  ) {
    payload.implement_timeout_ms = Math.round(options.implementTimeoutMs);
  }
  return payload;
}

/**
 * Resolves a `--runtime` catalog id to Denoise dispatch `source` / `runner_id`.
 */
export async function resolveDispatchRuntime(
  runtimeId: string,
  owner: string,
  repo: string,
): Promise<ResolvedDispatchRuntime> {
  const normalized = runtimeId.trim();
  if (normalized === "local" || normalized === "device_runner") {
    const credential = await loadRunnerCredential();
    if (credential == null) {
      throw new Error(
        "No paired device runner. Run dn runner connect and dn runner serve.",
      );
    }
    return { source: "device_runner", runnerId: credential.runner_id };
  }
  if (normalized === "github_actions") {
    return {
      source: "github_actions",
      runnerId: githubActionsRunnerId(owner, repo),
    };
  }
  if (normalized.startsWith("device_runner:")) {
    const runnerId = normalized.slice("device_runner:".length).trim();
    if (runnerId === "") {
      throw new Error("device_runner runtime requires a runner id.");
    }
    return { source: "device_runner", runnerId };
  }
  if (normalized.startsWith("exe_dev:")) {
    const runnerId = normalized.slice("exe_dev:".length).trim();
    if (runnerId === "") {
      throw new Error("exe_dev runtime requires a pet id.");
    }
    return { source: "exe_dev", runnerId };
  }
  throw new Error(
    `Unknown runtime "${runtimeId}". Use local, github_actions, device_runner:<id>, or exe_dev:<id>.`,
  );
}

async function validateCanonicalPayload(
  eventType: DnDispatchEventType,
  payload: DnDispatchPayload,
): Promise<void> {
  const manifest = await loadWorkflowManifest();
  const template = manifest.templates.find((entry) => entry.id === eventType);
  if (template == null) {
    throw new Error(`Unknown canonical dispatch event ${eventType}.`);
  }
  validateDispatchPayload(
    template,
    payload as unknown as Record<string, unknown>,
  );
}

export async function dispatchDenoiseInvocation(
  input: DispatchDenoiseInvocationInput,
): Promise<DispatchDenoiseInvocationResult> {
  const clientPayload: DnDispatchPayload = {
    ...input.payload,
    schema_version: DN_DISPATCH_SCHEMA_VERSION,
    dispatch_id: input.payload.dispatch_id || crypto.randomUUID(),
  };
  await validateCanonicalPayload(input.eventType, clientPayload);

  const githubToken = input.githubToken ?? await resolveGitHubToken();
  const credential = await loadRunnerCredential();
  const apiUrl = input.apiUrl ?? credential?.api_url ?? DEFAULT_DENOISE_API_URL;

  const body: Record<string, unknown> = {
    owner: input.owner,
    repo: input.repo,
    event_type: input.eventType,
    client_payload: clientPayload,
    source: input.runtime.source,
    ...(input.runtime.runnerId == null
      ? {}
      : { runner_id: input.runtime.runnerId }),
    ...(input.executionRepository == null
      ? {}
      : { execution_repository: input.executionRepository }),
  };

  const response = await denoiseApiRequest<{
    dispatch_id?: string;
    error?: string;
  }>(
    "POST",
    "/api/github/dispatch",
    { githubToken, apiUrl, ...(input.fetch ? { fetch: input.fetch } : {}) },
    body,
  );

  if (typeof response.dispatch_id !== "string") {
    throw new Error(
      response.error ?? "Denoise dispatch did not return dispatch_id.",
    );
  }
  return { dispatch_id: response.dispatch_id };
}

export async function fetchDenoiseDispatchStatus(
  dispatchId: string,
  options: {
    apiUrl?: string;
    githubToken?: string;
    fetch?: typeof fetch;
  } = {},
): Promise<DenoiseDispatchRunRecord> {
  const githubToken = options.githubToken ?? await resolveGitHubToken();
  const credential = await loadRunnerCredential();
  const apiUrl = options.apiUrl ?? credential?.api_url ??
    DEFAULT_DENOISE_API_URL;
  return await denoiseApiRequest<DenoiseDispatchRunRecord>(
    "GET",
    `/api/github/dispatch/${encodeURIComponent(dispatchId)}`,
    { githubToken, apiUrl, ...(options.fetch ? { fetch: options.fetch } : {}) },
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls dispatch status until a terminal state or timeout. */
export async function waitForDenoiseDispatch(
  dispatchId: string,
  options: {
    apiUrl?: string;
    githubToken?: string;
    fetch?: typeof fetch;
    pollMs?: number;
    timeoutMs?: number;
  } = {},
): Promise<DenoiseDispatchRunRecord> {
  const pollMs = options.pollMs ?? 5_000;
  const timeoutMs = options.timeoutMs ?? 60 * 60_000;
  const startedAt = Date.now();
  while (true) {
    const record = await fetchDenoiseDispatchStatus(dispatchId, options);
    const status = record.status?.trim().toLowerCase();
    if (status != null && TERMINAL_DISPATCH_STATUSES.has(status)) {
      return record;
    }
    if (Date.now() - startedAt >= timeoutMs) {
      throw new Error(
        `Timed out waiting for dispatch ${dispatchId} (last status: ${
          status ?? "unknown"
        }).`,
      );
    }
    await sleep(pollMs);
  }
}
