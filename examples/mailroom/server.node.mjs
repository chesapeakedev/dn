// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { createServer } from "node:http";
import process from "node:process";
import { Readable } from "node:stream";
import { handleRequest } from "./app.ts";

const hostname = "127.0.0.1";
const port = Number(process.env.PORT ?? 8766);

const server = createServer(async (incoming, outgoing) => {
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (Array.isArray(value)) {
        for (const part of value) headers.append(name, part);
      } else if (value !== undefined) {
        headers.set(name, value);
      }
    }
    const method = incoming.method ?? "GET";
    const body = method === "GET" || method === "HEAD"
      ? undefined
      : Readable.toWeb(incoming);
    const request = new Request(
      `http://${headers.get("host") ?? `${hostname}:${port}`}${
        incoming.url ?? "/"
      }`,
      {
        method,
        headers,
        ...(body ? { body, duplex: "half" } : {}),
      },
    );
    const response = await handleRequest(request);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body === null) {
      outgoing.end();
    } else {
      Readable.fromWeb(response.body).pipe(outgoing);
    }
  } catch (error) {
    outgoing.writeHead(500, { "Content-Type": "application/json" });
    outgoing.end(JSON.stringify({ error: String(error) }));
  }
});

server.listen(port, hostname, () => {
  console.log(`Mailroom is running at http://${hostname}:${port}`);
});
