// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { handleRequest } from "./app.ts";

const hostname = "127.0.0.1";
const port = Number(Deno.env.get("PORT") ?? 8765);

console.log(`Mailroom is running at http://${hostname}:${port}`);
Deno.serve({ hostname, port }, handleRequest);
