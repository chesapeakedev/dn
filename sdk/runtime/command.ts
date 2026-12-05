// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { Readable } from "node:stream";
import { env as processEnvironment } from "node:process";

/** Standard stream behavior for a portable host process. */
export type RuntimeStdio = "inherit" | "null" | "piped";

/** Signals used to stop dn-managed child processes. */
export type RuntimeSignal = "SIGTERM" | "SIGKILL";

/** Options shared by dn's Deno, Node, and Bun subprocess calls. */
export interface RuntimeCommandOptions {
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: RuntimeStdio;
  stdout?: RuntimeStdio;
  stderr?: RuntimeStdio;
  signal?: AbortSignal;
}

/** Completed subprocess result. */
export interface RuntimeCommandOutput {
  code: number;
  success: boolean;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

/** Running subprocess streams and completion status. */
export interface RuntimeChildProcess {
  stdout: ReadableStream<Uint8Array> | null;
  stderr: ReadableStream<Uint8Array> | null;
  status: Promise<{ code: number; success: boolean }>;
  kill(signal?: RuntimeSignal): void;
}

/** Runs host commands through APIs shared by Deno, Node, and Bun. */
export class RuntimeCommand {
  private readonly command: string;
  private readonly options: RuntimeCommandOptions;

  constructor(
    command: string,
    options: RuntimeCommandOptions = {},
  ) {
    this.command = command;
    this.options = options;
  }

  /** Starts a child process and exposes its standard output streams. */
  spawn(): RuntimeChildProcess {
    const child = startChild(this.command, this.options);
    return childShape(child, this.options);
  }

  /** Runs a command and captures its piped standard output. */
  async output(): Promise<RuntimeCommandOutput> {
    const options = {
      ...this.options,
      stdin: this.options.stdin ?? "null",
      stdout: this.options.stdout ?? "piped",
      stderr: this.options.stderr ?? "piped",
    } satisfies RuntimeCommandOptions;
    const child = childShape(startChild(this.command, options), options);
    const outputPromise = Promise.all([
      readAll(child.stdout),
      readAll(child.stderr),
      child.status,
    ]);
    const [stdout, stderr, status] = await outputPromise;
    return { ...status, stdout, stderr };
  }
}

function startChild(
  command: string,
  options: RuntimeCommandOptions,
): ChildProcess {
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new Error("Command was aborted.");
  }
  const child = nodeSpawn(String(command), options.args ?? [], {
    cwd: options.cwd,
    env: options.env === undefined
      ? undefined
      : { ...processEnvironment, ...options.env },
    stdio: [
      toNodeStdio(options.stdin ?? "null"),
      toNodeStdio(options.stdout ?? "piped"),
      toNodeStdio(options.stderr ?? "piped"),
    ],
    signal: options.signal,
    windowsHide: true,
  });
  return child;
}

function toNodeStdio(value: RuntimeStdio): "inherit" | "ignore" | "pipe" {
  if (value === "null") return "ignore";
  if (value === "piped") return "pipe";
  return "inherit";
}

function childShape(
  child: ChildProcess,
  options: RuntimeCommandOptions,
): RuntimeChildProcess {
  return {
    stdout: options.stdout === "null" || options.stdout === "inherit" ||
        child.stdout === null
      ? null
      : toWebStream(child.stdout),
    stderr: options.stderr === "null" || options.stderr === "inherit" ||
        child.stderr === null
      ? null
      : toWebStream(child.stderr),
    status: childStatus(child),
    kill: (signal) => {
      child.kill(signal);
    },
  };
}

function toWebStream(
  stream: ChildProcess["stdout"],
): ReadableStream<Uint8Array> | null {
  if (stream === null) return null;
  return Readable.toWeb(stream) as ReadableStream<Uint8Array>;
}

function childStatus(
  child: ChildProcess,
): Promise<{ code: number; success: boolean }> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      const exitCode = code ?? 1;
      resolve({ code: exitCode, success: exitCode === 0 });
    });
  });
}

async function readAll(
  stream: ReadableStream<Uint8Array> | null,
): Promise<Uint8Array> {
  if (stream === null) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    chunks.push(chunk);
    size += chunk.byteLength;
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
