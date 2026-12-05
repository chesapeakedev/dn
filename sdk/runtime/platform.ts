// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { arch, platform, userInfo } from "node:os";
import { execPath, kill, pid } from "node:process";
import process from "node:process";
import type { RuntimeSignal } from "./command.ts";

/** Returns the host OS using Deno-compatible platform names. */
export function getHostPlatform(): string {
  const hostPlatform = platform();
  if (hostPlatform === "win32") return "windows";
  if (hostPlatform === "sunos") return "solaris";
  return hostPlatform;
}

/** Returns the host CPU architecture using Deno-compatible names. */
export function getHostArchitecture(): string {
  const architecture = arch();
  if (architecture === "x64") return "x86_64";
  if (architecture === "arm64") return "aarch64";
  if (architecture === "ia32") return "x86";
  return architecture;
}

/** Returns the current user ID on Unix-like systems, when available. */
export function getUserId(): number | undefined {
  try {
    return process.getuid?.();
  } catch {
    return undefined;
  }
}

/** Returns the current process ID. */
export function getProcessId(): number {
  return pid;
}

/** Sends a signal to a process. */
export function killProcess(
  processId: number,
  signal: RuntimeSignal,
): void {
  kill(processId, signal);
}

/** Returns the current user's home directory. */
export function getHomeDirectory(): string {
  return userInfo().homedir;
}

/** Returns the path to the active runtime executable. */
export function getRuntimeExecutablePath(): string {
  return execPath;
}
