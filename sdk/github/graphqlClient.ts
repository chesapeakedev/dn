// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { githubGraphqlUrl } from "./endpoints.ts";

/** GraphQL error returned by the GitHub API. */
export interface GitHubGraphQLError {
  message?: string;
  extensions?: Record<string, unknown>;
}

/** Data and errors returned by a GitHub GraphQL request. */
export interface GitHubGraphQLResponse {
  data?: unknown;
  errors?: GitHubGraphQLError[];
}

/** Options for a GitHub GraphQL query. */
export interface GitHubGraphQLQueryOptions {
  variables?: Record<string, unknown>;
  /** Compatibility option accepted by existing callers; responses are not cached. */
  cacheRead?: boolean;
  /** Compatibility option accepted by existing callers; responses are not cached. */
  cacheWrite?: boolean;
}

/** Sends GitHub GraphQL queries using the runtime's standard Fetch API. */
export class GitHubGraphQLClient {
  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImplementation: typeof fetch;

  constructor(options: {
    endpoint: string;
    headers: Record<string, string>;
    fetchImplementation?: typeof fetch;
  }) {
    this.endpoint = options.endpoint;
    this.headers = options.headers;
    this.fetchImplementation = options.fetchImplementation ?? fetch;
  }

  /** Executes a GraphQL query and returns the API's data and errors. */
  async query(
    query: string,
    options: GitHubGraphQLQueryOptions = {},
  ): Promise<GitHubGraphQLResponse> {
    const response = await this.fetchImplementation(this.endpoint, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        ...this.headers,
      },
      body: JSON.stringify({
        query,
        ...(options.variables === undefined
          ? {}
          : { variables: options.variables }),
      }),
    });
    const payload: unknown = await response.json();
    if (!isRecord(payload)) {
      throw new Error("GitHub GraphQL response must be a JSON object.");
    }

    const data = payload.data;
    const rawErrors = payload.errors;
    if (rawErrors !== undefined && !Array.isArray(rawErrors)) {
      throw new Error("GitHub GraphQL errors must be an array.");
    }
    const errors = rawErrors?.filter(isGraphQLError);
    if (rawErrors !== undefined && errors?.length !== rawErrors.length) {
      throw new Error("GitHub GraphQL response contains an invalid error.");
    }

    return {
      ...(Object.hasOwn(payload, "data") ? { data } : {}),
      ...(errors === undefined ? {} : { errors }),
    };
  }

  /** Executes a GraphQL mutation using the same HTTP transport as a query. */
  mutate(
    mutation: string,
    options: GitHubGraphQLQueryOptions = {},
  ): Promise<GitHubGraphQLResponse> {
    return this.query(mutation, options);
  }
}

/** Creates an authenticated GraphQL client for the GitHub API. */
export function createGitHubGraphQLClient(
  token: string,
): GitHubGraphQLClient {
  return new GitHubGraphQLClient({
    endpoint: githubGraphqlUrl(),
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": "dn-github-graphql",
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isGraphQLError(value: unknown): value is GitHubGraphQLError {
  if (!isRecord(value)) return false;
  if (value.message !== undefined && typeof value.message !== "string") {
    return false;
  }
  if (value.extensions !== undefined && !isRecord(value.extensions)) {
    return false;
  }
  return true;
}
