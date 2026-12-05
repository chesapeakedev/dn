// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { readFileSync, statSync as nodeStatSync } from "node:fs";
import {
  chmod as nodeChmod,
  copyFile as nodeCopyFile,
  lstat as nodeLstat,
  mkdir as nodeMkdir,
  mkdtemp,
  open as nodeOpen,
  opendir,
  readFile,
  realpath as nodeRealPath,
  rename as nodeRename,
  rm as nodeRemove,
  stat as nodeStat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** File metadata used by dn's runtime-independent workspace code. */
export interface RuntimeFileInfo {
  isDirectory: boolean;
  isFile: boolean;
  isSymlink: boolean;
  mtime: Date | null;
}

/** Directory entry metadata used by dn's workspace and task tools. */
export interface RuntimeDirectoryEntry {
  name: string;
  isDirectory: boolean;
  isFile: boolean;
  isSymlink: boolean;
}

/** Reads a UTF-8 text file using the host runtime's Node-compatible API. */
export async function readTextFile(path: string | URL): Promise<string> {
  return await readFile(path, "utf8");
}

/** Writes UTF-8 text, replacing an existing file. */
export async function writeTextFile(
  path: string,
  content: string,
  options: { append?: boolean; create?: boolean; mode?: number } = {},
): Promise<void> {
  const create = options.create ?? true;
  if (create) {
    await writeFile(path, content, {
      encoding: "utf8",
      flag: options.append ? "a" : "w",
      ...(options.mode === undefined ? {} : { mode: options.mode }),
    });
    return;
  }

  const file = await nodeOpen(path, "r+");
  try {
    if (options.append) {
      const info = await file.stat();
      await file.write(content, info.size, "utf8");
    } else {
      await file.truncate(0);
      await file.writeFile(content, "utf8");
    }
  } finally {
    await file.close();
  }
}

/** Reads a UTF-8 text file synchronously. */
export function readTextFileSync(path: string | URL): string {
  return readFileSync(path, "utf8");
}

/** Reads a file as bytes. */
export async function readFileBytes(path: string): Promise<Uint8Array> {
  return await readFile(path);
}

/** Reads up to the final `maxBytes` bytes of a file. */
export async function readFileTailBytes(
  path: string,
  maxBytes: number,
): Promise<Uint8Array> {
  const file = await nodeOpen(path, "r");
  try {
    const info = await file.stat();
    const size = Math.min(info.size, maxBytes);
    const bytes = new Uint8Array(size);
    const { bytesRead } = await file.read(
      bytes,
      0,
      size,
      Math.max(0, info.size - size),
    );
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/** Creates a directory, optionally creating missing parents. */
export async function makeDirectory(
  path: string,
  options: { recursive?: boolean; mode?: number } = {},
): Promise<void> {
  await nodeMkdir(path, {
    recursive: options.recursive ?? false,
    ...(options.mode === undefined ? {} : { mode: options.mode }),
  });
}

/** Reads file metadata without following a symbolic link. */
export async function fileInfo(path: string): Promise<RuntimeFileInfo> {
  const info = await nodeLstat(path);
  return {
    isDirectory: info.isDirectory(),
    isFile: info.isFile(),
    isSymlink: info.isSymbolicLink(),
    mtime: info.mtime,
  };
}

/** Reads file metadata while following symbolic links. */
export async function statInfo(path: string): Promise<RuntimeFileInfo> {
  const info = await nodeStat(path);
  return {
    isDirectory: info.isDirectory(),
    isFile: info.isFile(),
    isSymlink: info.isSymbolicLink(),
    mtime: info.mtime,
  };
}

/** Reads file metadata synchronously while following symbolic links. */
export function statInfoSync(path: string): RuntimeFileInfo {
  const info = nodeStatSync(path);
  return {
    isDirectory: info.isDirectory(),
    isFile: info.isFile(),
    isSymlink: info.isSymbolicLink(),
    mtime: info.mtime,
  };
}

/** Renames a file or directory. */
export async function renamePath(from: string, to: string): Promise<void> {
  await nodeRename(from, to);
}

/** Removes a file or directory. */
export async function removePath(
  path: string,
  options: { recursive?: boolean } = {},
): Promise<void> {
  await nodeRemove(path, {
    recursive: options.recursive ?? false,
    force: false,
  });
}

/** Copies a file. */
export async function copyFile(from: string, to: string): Promise<void> {
  await nodeCopyFile(from, to);
}

/** Changes file or directory permission bits. */
export async function changeMode(path: string, mode: number): Promise<void> {
  await nodeChmod(path, mode);
}

/** Resolves a path to its canonical absolute path. */
export async function realPath(path: string): Promise<string> {
  return await nodeRealPath(path);
}

/** Creates a unique temporary directory. */
export async function makeTempDirectory(
  options: { dir?: string; prefix?: string } = {},
): Promise<string> {
  return await mkdtemp(join(options.dir ?? tmpdir(), options.prefix ?? "tmp-"));
}

/** Creates an empty, uniquely named temporary file. */
export async function makeTempFile(
  options: { dir?: string; prefix?: string; suffix?: string } = {},
): Promise<string> {
  const directory = options.dir ?? tmpdir();
  const prefix = options.prefix ?? "tmp-";
  const suffix = options.suffix ?? "";
  for (let attempt = 0; attempt < 10; attempt++) {
    const path = join(directory, `${prefix}${crypto.randomUUID()}${suffix}`);
    try {
      const file = await nodeOpen(path, "wx", 0o600);
      await file.close();
      return path;
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
    }
  }
  throw new Error("Could not create a unique temporary file.");
}

/** Iterates over a directory's immediate entries. */
export async function* readDirectory(
  path: string,
): AsyncGenerator<RuntimeDirectoryEntry> {
  const directory = await opendir(path);
  for await (const entry of directory) {
    yield {
      name: entry.name,
      isDirectory: entry.isDirectory(),
      isFile: entry.isFile(),
      isSymlink: entry.isSymbolicLink(),
    };
  }
}

/** Returns whether a filesystem error represents a missing path. */
export function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    error.code === "ENOENT";
}

function isAlreadyExistsError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    error.code === "EEXIST";
}
