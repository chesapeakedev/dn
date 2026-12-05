// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { makeDirectory, makeTempDirectory } from "../runtime/files.ts";
import type { SandboxExecContext } from "./types.ts";
import { ensureWorkspaceStateDir } from "../workspaceState.ts";

let currentContext: SandboxExecContext | null = null;

export function setCurrentSandboxContext(
  ctx: SandboxExecContext | null,
): void {
  currentContext = ctx;
}

export function getCurrentSandboxContext(): SandboxExecContext | null {
  return currentContext;
}

export function isSandboxActive(): boolean {
  return currentContext !== null && currentContext.provider !== "none";
}

export function getWorkspaceTmpDir(workspaceRoot: string): string {
  return `${workspaceRoot}/.dn/tmp`;
}

/** Temp dir under workspace when sandbox is active; system /tmp otherwise. */
export async function createRunTmpDir(
  workspaceRoot: string,
  prefix: string,
): Promise<string> {
  if (isSandboxActive()) {
    await ensureWorkspaceStateDir(workspaceRoot);
    const baseDir = getWorkspaceTmpDir(workspaceRoot);
    await makeDirectory(baseDir, { recursive: true });
    return await makeTempDirectory({ dir: baseDir, prefix });
  }
  return await makeTempDirectory({ prefix });
}
