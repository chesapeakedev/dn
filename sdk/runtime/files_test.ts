// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  fileInfo,
  isNotFoundError,
  makeDirectory,
  readTextFile,
  removePath,
  statInfo,
  writeTextFile,
} from "./files.ts";

test("runtime filesystem helpers read, write, and remove files", async () => {
  const root = await mkdtemp(join(tmpdir(), "dn-runtime-files-"));
  const folder = join(root, "nested");
  const path = join(folder, "note.txt");
  try {
    await makeDirectory(folder, { recursive: true });
    await writeTextFile(path, "portable file access\n");
    await writeTextFile(path, "append", { append: true, create: false });

    assert.equal(await readTextFile(path), "portable file access\nappend");
    assert.deepEqual(await fileInfo(path), {
      isDirectory: false,
      isFile: true,
      isSymlink: false,
      mtime: (await statInfo(path)).mtime,
    });
    await removePath(path);
    await statInfo(path).then(
      () => assert.fail("removed file should not exist"),
      (error: unknown) => assert.ok(isNotFoundError(error)),
    );
  } finally {
    await rm(root, { recursive: true });
  }
});

test("writeTextFile can require an existing file", async () => {
  const root = await mkdtemp(join(tmpdir(), "dn-runtime-no-create-"));
  try {
    await assert.rejects(() =>
      writeTextFile(join(root, "missing.txt"), "content", { create: false })
    );
  } finally {
    await rm(root, { recursive: true });
  }
});
