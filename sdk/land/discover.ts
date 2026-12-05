// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { isNotFoundError, readDirectory, statInfo } from "../runtime/files.ts";
import { getEnvironmentVariable } from "../runtime/environment.ts";
import { resolveRfcRef } from "../rfc/complete.ts";
import type { Rfc } from "../rfc/types.ts";
import type { RfcRepoOptions } from "../rfc/state.ts";

/**
 * Returns true when the path targets an execution plan (not an RFC).
 */
export function isPlanLandTarget(path: string): boolean {
  return path.endsWith(".plan.md");
}

/**
 * Resolves an RFC reference for `dn land` complete-mode.
 *
 * Returns null for plan paths or refs that do not match an RFC.
 */
export async function discoverRfcForLand(
  ref: string,
  options: RfcRepoOptions = {},
): Promise<Rfc | null> {
  if (isPlanLandTarget(ref)) {
    return null;
  }
  return await resolveRfcRef(ref, options);
}

/**
 * Resolves an explicit plan path or discovers one from PLAN env or plans/.
 *
 * @param explicitPath - User-provided plan path, if any
 * @returns Repository-relative path to the plan file
 */
export async function discoverPlanFile(
  explicitPath?: string,
): Promise<string> {
  if (explicitPath) {
    return explicitPath;
  }

  const fromEnv = getEnvironmentVariable("PLAN");
  if (fromEnv) {
    return fromEnv;
  }

  const candidates: { path: string; mtime: number }[] = [];

  try {
    for await (const entry of readDirectory("plans")) {
      if (!entry.isFile) continue;
      if (!entry.name.endsWith(".plan.md")) continue;
      if (entry.name.includes(".test.")) continue;

      const path = `plans/${entry.name}`;
      const stat = await statInfo(path);
      candidates.push({
        path,
        mtime: stat.mtime?.getTime() ?? 0,
      });
    }
  } catch (error) {
    if (!(isNotFoundError(error))) {
      throw error;
    }
  }

  if (candidates.length === 0) {
    throw new Error(
      "No plan file found. Pass a plan path, set PLAN, or add plans/*.plan.md.",
    );
  }

  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates[0].path;
}

/**
 * Resolves an optional test plan path from flag or naming convention.
 *
 * @param planFilePath - Primary plan file path
 * @param explicitTestPlan - User-provided test plan path, if any
 * @returns Test plan path when the file exists, otherwise undefined
 */
export async function discoverTestPlanFile(
  planFilePath: string,
  explicitTestPlan?: string,
): Promise<string | undefined> {
  const candidates: string[] = [];

  if (explicitTestPlan) {
    candidates.push(explicitTestPlan);
  }

  if (planFilePath.endsWith(".plan.md")) {
    candidates.push(
      planFilePath.replace(/\.plan\.md$/, ".test.plan.md"),
    );
  }

  for (const path of candidates) {
    try {
      await statInfo(path);
      return path;
    } catch (error) {
      if (!(isNotFoundError(error))) {
        throw error;
      }
    }
  }

  return undefined;
}
