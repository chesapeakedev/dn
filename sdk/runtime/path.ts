// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { fileURLToPath } from "node:url";
export {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
  sep as SEPARATOR,
} from "node:path";

/** Converts a file URL to its platform path. */
export function fromFileUrl(url: string | URL): string {
  return fileURLToPath(url);
}
