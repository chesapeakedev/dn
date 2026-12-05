// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import {
  chdir as processChdir,
  cwd as processCwd,
  env as processEnvironment,
} from "node:process";

/** Reads an environment variable from the current process. */
export function getEnvironmentVariable(name: string): string | undefined {
  return processEnvironment[name];
}

/** Sets an environment variable in the current process. */
export function setEnvironmentVariable(name: string, value: string): void {
  processEnvironment[name] = value;
}

/** Removes an environment variable from the current process. */
export function deleteEnvironmentVariable(name: string): void {
  delete processEnvironment[name];
}

/** Returns the current process environment as a plain object. */
export function getEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(processEnvironment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

/** Returns the current working directory. */
export function getWorkingDirectory(): string {
  return processCwd();
}

/** Changes the current working directory. */
export function changeWorkingDirectory(path: string): void {
  processChdir(path);
}
