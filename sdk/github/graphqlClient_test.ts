// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHubGraphQLClient } from "./graphqlClient.ts";

test("GitHubGraphQLClient sends a portable authenticated POST request", async () => {
  let requestUrl = "";
  let requestInit: RequestInit | undefined;
  const client = new GitHubGraphQLClient({
    endpoint: "https://api.github.com/graphql",
    headers: { Authorization: "Bearer test-token" },
    fetchImplementation: (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return Promise.resolve(
        Response.json({ data: { viewer: { login: "test-user" } } }),
      );
    },
  });

  const result = await client.query(
    "query Viewer($login: String!) { user(login: $login) { login } }",
    { variables: { login: "test-user" }, cacheRead: false, cacheWrite: false },
  );

  assert.equal(requestUrl, "https://api.github.com/graphql");
  assert.equal(requestInit?.method, "POST");
  assert.equal(
    new Headers(requestInit?.headers).get("authorization"),
    "Bearer test-token",
  );
  assert.deepEqual(JSON.parse(String(requestInit?.body)), {
    query: "query Viewer($login: String!) { user(login: $login) { login } }",
    variables: { login: "test-user" },
  });
  assert.deepEqual(result, { data: { viewer: { login: "test-user" } } });
});

test("GitHubGraphQLClient preserves GraphQL errors", async () => {
  const client = new GitHubGraphQLClient({
    endpoint: "https://api.github.com/graphql",
    headers: {},
    fetchImplementation: () =>
      Promise.resolve(Response.json({
        errors: [{
          message: "Resource not accessible",
          extensions: { code: "FORBIDDEN" },
        }],
      })),
  });

  assert.deepEqual(await client.query("query { viewer { login } }"), {
    errors: [{
      message: "Resource not accessible",
      extensions: { code: "FORBIDDEN" },
    }],
  });
});
