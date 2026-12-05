// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { handleRequest } from "./app.ts";
import process from "node:process";

const hostname = "127.0.0.1";
const port = Number(process.env.PORT ?? 8767);

const server = Bun.serve({ hostname, port, fetch: handleRequest });
console.log(`Mailroom is running at ${server.url}`);
