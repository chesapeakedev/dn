// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import {
  getCurrentRepoFromRemote,
  listIssues,
  resolveLocalAgentHarness,
} from "@chesapeake/dn";
import {
  runFullKickstart,
  runLoopPhase,
  runMeldPhase,
  runResearchPhase,
} from "@chesapeake/dn/automation";
import {
  isNotFoundError,
  makeDirectory,
  readTextFile,
  removePath,
  writeTextFile,
} from "../../sdk/runtime/files.ts";
import {
  changeWorkingDirectory,
  getEnvironmentVariable,
  setEnvironmentVariable,
} from "../../sdk/runtime/environment.ts";
import {
  dirname,
  fromFileUrl,
  isAbsolute,
  join,
  relative,
  resolve,
} from "../../sdk/runtime/path.ts";
import { scorePeekIssues } from "../../glance/peekScore.ts";
import type { IssueData, IssueListItem } from "@chesapeake/dn";

const APP_DIRECTORY = dirname(fromFileUrl(import.meta.url));
const WORKSPACE_ROOT = resolve(
  getEnvironmentVariable("WORKSPACE_ROOT") ?? resolve(APP_DIRECTORY, "../.."),
);
changeWorkingDirectory(WORKSPACE_ROOT);
const STATE_DIRECTORY = resolve(
  getEnvironmentVariable("MAILROOM_STATE_DIRECTORY") ??
    join(WORKSPACE_ROOT, ".dn/mailroom"),
);
const REQUESTS_PATH = join(STATE_DIRECTORY, "requests.json");
const TEST_MODE = getEnvironmentVariable("MAILROOM_TEST_MODE") === "1";

type RequestStatus = "ready" | "working" | "review" | "done" | "failed";
type AutomationAction = "research" | "plan" | "loop" | "kickstart";

interface MailRequest {
  id: string;
  issueNumber: number;
  issueUrl: string;
  issueTitle: string;
  subject: string;
  message: string;
  status: RequestStatus;
  createdAt: string;
  updatedAt: string;
  lastAction?: AutomationAction;
  artifactPath?: string;
  planFilePath?: string;
  planOutputPath?: string;
  planTmpDir?: string;
  issueData?: IssueData | null;
  error?: string;
}

function jsonResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function readRequests(): Promise<MailRequest[]> {
  try {
    const content = await readTextFile(REQUESTS_PATH);
    const parsed: unknown = JSON.parse(content);
    return Array.isArray(parsed) ? parsed as MailRequest[] : [];
  } catch (error) {
    if (isNotFoundError(error)) return [];
    throw error;
  }
}

async function writeRequests(requests: MailRequest[]): Promise<void> {
  await makeDirectory(STATE_DIRECTORY, { recursive: true });
  await writeTextFile(
    REQUESTS_PATH,
    `${JSON.stringify(requests, null, 2)}\n`,
  );
}

async function getIssueBoard(): Promise<{
  repository: { owner: string; name: string };
  issues: ReturnType<typeof scorePeekIssues>;
  requests: MailRequest[];
}> {
  const repository = TEST_MODE
    ? { owner: "example", repo: "mailroom" }
    : await getCurrentRepoFromRemote();
  const issues = TEST_MODE
    ? [
      {
        id: "mailroom-test-issue-1",
        number: 1,
        title: "Improve the inbox experience",
        state: "OPEN" as const,
        author: "mailroom-test",
        assignees: [],
        labels: ["enhancement"],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: new Date().toISOString(),
        closedAt: null,
        url: "https://github.com/example/mailroom/issues/1",
        commentCount: 2,
      } satisfies IssueListItem,
    ]
    : await listIssues(repository.owner, repository.repo, {
      state: "open",
      limit: 100,
    });
  return {
    repository: { owner: repository.owner, name: repository.repo },
    issues: scorePeekIssues(issues),
    requests: await readRequests(),
  };
}

function findIssue(
  issues: ReturnType<typeof scorePeekIssues>,
  issueNumber: number,
): IssueListItem | undefined {
  return issues.find(({ issue }) => issue.number === issueNumber)?.issue;
}

async function createRequest(request: Request): Promise<Response> {
  const body: unknown = await request.json();
  if (!isRecord(body)) return jsonResponse({ error: "Invalid request." }, 400);

  const issueNumber = body.issueNumber;
  const subject = body.subject;
  const message = body.message;
  if (
    typeof issueNumber !== "number" || !Number.isInteger(issueNumber) ||
    typeof subject !== "string" || subject.trim() === "" ||
    typeof message !== "string" || message.trim() === ""
  ) {
    return jsonResponse(
      { error: "Issue, subject, and request are required." },
      400,
    );
  }

  const board = await getIssueBoard();
  const issue = findIssue(board.issues, issueNumber);
  if (!issue) return jsonResponse({ error: "Open issue not found." }, 404);

  const now = new Date().toISOString();
  const mailRequest: MailRequest = {
    id: crypto.randomUUID(),
    issueNumber,
    issueUrl: issue.url,
    issueTitle: issue.title,
    subject: subject.trim(),
    message: message.trim(),
    status: "ready",
    createdAt: now,
    updatedAt: now,
  };
  const requests = await readRequests();
  requests.unshift(mailRequest);
  await writeRequests(requests);
  return jsonResponse(mailRequest, 201);
}

function promptFor(mailRequest: MailRequest): string {
  return `Subject: ${mailRequest.subject}\n\n${mailRequest.message}`;
}

async function runAutomation(
  requestId: string,
  request: Request,
): Promise<Response> {
  const body: unknown = await request.json();
  const action = isRecord(body) ? body.action : undefined;
  if (
    action !== "research" && action !== "plan" && action !== "loop" &&
    action !== "kickstart"
  ) {
    return jsonResponse({ error: "Choose research, plan, or kickstart." }, 400);
  }

  const requests = await readRequests();
  const mailRequest = requests.find((item) => item.id === requestId);
  if (!mailRequest) return jsonResponse({ error: "Request not found." }, 404);
  if (mailRequest.status === "working") {
    return jsonResponse({ error: "This request is already running." }, 409);
  }

  mailRequest.status = "working";
  mailRequest.updatedAt = new Date().toISOString();
  mailRequest.lastAction = action;
  delete mailRequest.error;
  await writeRequests(requests);

  try {
    const agent = await resolveLocalAgentHarness({ repoRoot: WORKSPACE_ROOT });
    const steeringPrompt = promptFor(mailRequest);
    let artifactPath: string | undefined;
    let summary: string;

    if (action === "research") {
      const result = await runResearchPhase({
        agentHarness: agent.harness,
        agentModel: agent.model,
        agentThinking: agent.thinking,
        allowCrossRepo: false,
        issueUrl: mailRequest.issueUrl,
        workspaceRoot: WORKSPACE_ROOT,
        steeringPrompt,
        verbosity: "medium",
      });
      if (!result.success) {
        throw new Error("Research did not complete successfully.");
      }
      const researchPath = `${STATE_DIRECTORY}/${mailRequest.id}-research.md`;
      await writeTextFile(researchPath, result.markdown);
      artifactPath = researchPath;
      summary = "Research is ready to review.";
      await removePath(result.tmpDir, { recursive: true }).catch(() => {});
      mailRequest.status = "review";
    } else if (action === "plan") {
      const result = await runMeldPhase({
        publish: "none",
        agentHarness: agent.harness,
        agentModel: agent.model,
        agentThinking: agent.thinking,
        allowCrossRepo: false,
        issueUrl: mailRequest.issueUrl,
        saveCtx: true,
        savedPlanName: null,
        workspaceRoot: WORKSPACE_ROOT,
        steeringPrompt,
        verbosity: "medium",
        skipPlan: false,
        planOnly: true,
        meldPhase: {
          targetRaw: null,
          overwrite: false,
          dryRun: false,
          autoYes: true,
        },
      });
      if (!result.success) {
        throw new Error("Planning did not complete successfully.");
      }
      artifactPath = result.planFilePath;
      mailRequest.planFilePath = result.planFilePath;
      mailRequest.planOutputPath = result.planOutputPath;
      mailRequest.planTmpDir = result.tmpDir;
      mailRequest.issueData = result.issueData;
      summary = "Plan is ready to review.";
      mailRequest.status = "review";
    } else if (action === "loop") {
      if (
        !mailRequest.planFilePath || !mailRequest.planOutputPath ||
        !mailRequest.planTmpDir
      ) {
        throw new Error("Create a plan before starting implementation.");
      }
      const result = await runLoopPhase(
        {
          publish: "none",
          agentHarness: agent.harness,
          agentModel: agent.model,
          agentThinking: agent.thinking,
          allowCrossRepo: false,
          issueUrl: mailRequest.issueUrl,
          saveCtx: true,
          savedPlanName: null,
          workspaceRoot: WORKSPACE_ROOT,
          steeringPrompt,
          verbosity: "medium",
          skipPlan: true,
          planOnly: false,
        },
        mailRequest.planFilePath,
        mailRequest.planOutputPath,
        mailRequest.issueData ?? null,
        mailRequest.planTmpDir,
      );
      if (!result.success) {
        throw new Error("Implementation did not complete successfully.");
      }
      artifactPath = mailRequest.planFilePath;
      summary = result.completionStatus.complete
        ? "Implementation is complete."
        : "Implementation needs another pass; review the plan for remaining work.";
      await removePath(mailRequest.planTmpDir, { recursive: true }).catch(
        () => {},
      );
      delete mailRequest.planTmpDir;
      mailRequest.status = result.completionStatus.complete ? "done" : "review";
    } else {
      const result = await runFullKickstart({
        publish: "none",
        agentHarness: agent.harness,
        agentModel: agent.model,
        agentThinking: agent.thinking,
        allowCrossRepo: false,
        issueUrl: mailRequest.issueUrl,
        saveCtx: true,
        savedPlanName: null,
        workspaceRoot: WORKSPACE_ROOT,
        steeringPrompt,
        verbosity: "medium",
        skipPlan: false,
        planOnly: false,
      });
      if (!result.success) {
        throw new Error("Kickstart did not complete successfully.");
      }
      artifactPath = result.planOutputPath;
      summary = "Kickstart finished.";
      mailRequest.status = "done";
    }

    mailRequest.artifactPath = artifactPath;
    mailRequest.updatedAt = new Date().toISOString();
    await writeRequests(requests);
    return jsonResponse({ request: mailRequest, summary, artifactPath });
  } catch (error) {
    mailRequest.status = "failed";
    mailRequest.error = error instanceof Error ? error.message : String(error);
    mailRequest.updatedAt = new Date().toISOString();
    await writeRequests(requests);
    return jsonResponse(
      { error: mailRequest.error, request: mailRequest },
      500,
    );
  }
}

async function serveArtifact(requestId: string): Promise<Response> {
  const mailRequest = (await readRequests()).find((item) =>
    item.id === requestId
  );
  if (!mailRequest?.artifactPath) {
    return jsonResponse({ error: "No output is saved for this request." }, 404);
  }
  const artifactPath = isAbsolute(mailRequest.artifactPath)
    ? resolve(mailRequest.artifactPath)
    : resolve(WORKSPACE_ROOT, mailRequest.artifactPath);
  const workspacePath = resolve(WORKSPACE_ROOT);
  const relativePath = relative(workspacePath, artifactPath);
  if (
    relativePath.startsWith("../") || relativePath === ".." ||
    isAbsolute(relativePath)
  ) {
    return jsonResponse(
      { error: "Output is outside the current workspace." },
      403,
    );
  }
  try {
    const content = await readTextFile(artifactPath);
    return new Response(content, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": "inline",
      },
    });
  } catch (error) {
    if (isNotFoundError(error)) {
      return jsonResponse(
        { error: "Output file is no longer available." },
        404,
      );
    }
    throw error;
  }
}

async function serveStatic(pathname: string): Promise<Response> {
  const staticFiles: Record<string, { file: string; contentType: string }> = {
    "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
    "/app.js": {
      file: "app.js",
      contentType: "text/javascript; charset=utf-8",
    },
    "/styles.css": {
      file: "styles.css",
      contentType: "text/css; charset=utf-8",
    },
  };
  const asset = staticFiles[pathname];
  if (!asset) return new Response("Not found", { status: 404 });
  const text = await readTextFile(
    new URL(`./ui/${asset.file}`, import.meta.url),
  );
  return new Response(text, { headers: { "Content-Type": asset.contentType } });
}

export async function handleRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  try {
    if (request.method === "GET" && url.pathname === "/api/board") {
      return jsonResponse(await getIssueBoard());
    }
    if (request.method === "GET" && url.pathname === "/api/health") {
      return jsonResponse({ status: "ok" });
    }
    if (request.method === "POST" && url.pathname === "/api/requests") {
      return await createRequest(request);
    }
    const actionMatch = url.pathname.match(/^\/api\/requests\/([^/]+)\/run$/);
    if (request.method === "POST" && actionMatch) {
      return await runAutomation(decodeURIComponent(actionMatch[1]), request);
    }
    const artifactMatch = url.pathname.match(
      /^\/api\/requests\/([^/]+)\/artifact$/,
    );
    if (request.method === "GET" && artifactMatch) {
      return await serveArtifact(decodeURIComponent(artifactMatch[1]));
    }
    if (request.method === "GET") return await serveStatic(url.pathname);
    return new Response("Method not allowed", { status: 405 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return jsonResponse({ error: message }, 500);
  }
}

// The app owns operator input, so skip terminal-only gates during SDK calls.
setEnvironmentVariable("CI", "1");
