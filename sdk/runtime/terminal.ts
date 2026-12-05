// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { writeSync } from "node:fs";
import { stderr, stdout } from "node:process";

/** Reports whether stdout is attached to a terminal. */
export function isStandardOutputTerminal(): boolean {
  return stdout.isTTY === true;
}

/** Writes bytes to stdout and resolves when the stream accepts the write. */
export function writeStandardOutput(chunk: Uint8Array): Promise<void> {
  return writeStream(stdout, chunk);
}

/** Writes bytes to stderr and resolves when the stream accepts the write. */
export function writeStandardError(chunk: Uint8Array): Promise<void> {
  return writeStream(stderr, chunk);
}

/** Writes bytes synchronously to stdout. */
export function writeStandardOutputSync(chunk: Uint8Array): void {
  writeSync(1, chunk);
}

function writeStream(
  stream: NodeJS.WriteStream,
  chunk: Uint8Array,
): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (error?: Error | null) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
