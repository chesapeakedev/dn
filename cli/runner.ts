// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import { fromFileUrl, join, resolve } from "@std/path";
import denoConfig from "../deno.json" with { type: "json" };
import {
  DEFAULT_DENOISE_API_URL,
  RunnerApiClient,
  type RunnerPairingDevice,
} from "@chesapeake/dn/internal/sdk/runner/client.ts";
import {
  deleteRunnerCredential,
  loadRunnerConfig,
  loadRunnerCredential,
  registerRunnerRepository,
  saveRunnerCredential,
  setRunnerPaused,
  unregisterRunnerRepository,
} from "@chesapeake/dn/internal/sdk/runner/config.ts";
import {
  detectRunnerCapabilities,
  doctorRunner,
  inspectRunnerRepository,
  resolveGithubRepositoryId,
} from "@chesapeake/dn/internal/sdk/runner/doctor.ts";
import {
  generateRunnerService,
  inspectRunnerService,
  installRunnerService,
  refreshRunnerServiceIfPresent,
  RUNNER_SERVICE_LABEL,
  RUNNER_SYSTEMD_UNIT,
  startRunnerService,
  stopRunnerService,
  uninstallRunnerService,
} from "@chesapeake/dn/internal/sdk/runner/service.ts";
import {
  parseRepositorySlug,
  RUNNER_CONFIG_SCHEMA_VERSION,
  RUNNER_PROTOCOL_VERSION,
  serveRunner,
} from "@chesapeake/dn/runner";
import { bootstrapRunnerCredentialFromEnv } from "@chesapeake/dn/internal/sdk/runner/bootstrap.ts";

interface CommonRunnerOptions {
  json: boolean;
}

interface InstallRunnerOptions extends CommonRunnerOptions {
  ifPresent: boolean;
}

function showRunnerHelp(): void {
  console.log(
    "dn runner - Use this developer machine as Denoise infrastructure\n",
  );
  console.log("Usage:");
  console.log(
    "  dn runner connect <code> [-i|--install] [-r|--repo] [-u|--api-url <url>] [--name <name>]",
  );
  console.log("  dn runner register [path] [--yes] [--json]");
  console.log("  dn runner unregister <owner/repo> [--json]");
  console.log("  dn runner doctor [--json]");
  console.log("  dn runner status [--json]");
  console.log("  dn runner jobs [--json]");
  console.log("  dn runner pause|resume|disconnect [--json]");
  console.log("  dn runner rotate [--json]");
  console.log("  dn runner install");
  console.log("  dn runner start");
  console.log("  dn runner stop");
  console.log("  dn runner logs [--follow]");
  console.log("  dn runner serve [--once]");
  console.log("  dn runner bootstrap-env\n");
  console.log(
    "Global option: --home <dir> stores runner state outside ~/.dn/runner (or set DN_RUNNER_HOME).",
  );
  console.log(
    "Device jobs use your registered checkout, local agent login, and hardware.",
  );
  console.log(
    "Source code, checkout paths, GitHub credentials, and agent credentials stay on this machine.",
  );
}

function parseCommonOptions(args: string[]): CommonRunnerOptions {
  const unknown = args.filter((argument) => argument !== "--json");
  if (unknown.length > 0) {
    throw new Error(`Unexpected argument: ${unknown[0]}`);
  }
  return { json: args.includes("--json") };
}

function parseInstallOptions(args: string[]): InstallRunnerOptions {
  const unknown = args.filter((argument) =>
    argument !== "--json" && argument !== "--if-present"
  );
  if (unknown.length > 0) {
    throw new Error(`Unexpected argument: ${unknown[0]}`);
  }
  return {
    json: args.includes("--json"),
    ifPresent: args.includes("--if-present"),
  };
}

function homeDirectory(): string {
  const home = Deno.env.get("HOME")?.trim();
  if (!home) throw new Error("HOME is not set.");
  return home;
}

/** Returns an argv prefix that can invoke this exact dn build. */
export function currentDnCommand(): string[] {
  if (Deno.build.standalone) return [Deno.execPath()];
  try {
    const mainUrl = new URL(Deno.mainModule);
    if (mainUrl.protocol === "file:" && mainUrl.pathname.endsWith(".ts")) {
      return [
        Deno.execPath(),
        "run",
        "--allow-all",
        fromFileUrl(mainUrl),
      ];
    }
  } catch {
    // Compiled binaries expose a non-source main module and use execPath below.
  }
  return [Deno.execPath()];
}

async function openApprovalUrl(url: string): Promise<void> {
  const command = Deno.build.os === "darwin"
    ? ["open", url]
    : Deno.build.os === "linux"
    ? ["xdg-open", url]
    : [];
  if (command.length === 0) return;
  try {
    await new Deno.Command(command[0], {
      args: command.slice(1),
      stdout: "null",
      stderr: "null",
    }).output();
  } catch {
    // The printed URL remains the reliable fallback.
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, milliseconds);
  });
}

async function handleConnect(args: string[]): Promise<void> {
  let code: string | null = null;
  let name = Deno.hostname();
  let apiUrl = DEFAULT_DENOISE_API_URL;
  let install = false;
  let registerCurrent = false;
  let noOpen = false;
  let json = false;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--name") {
      name = args[++index] ?? "";
      if (!name) throw new Error("--name requires a value.");
    } else if (argument === "--api-url" || argument === "-u") {
      apiUrl = args[++index] ?? "";
      if (!apiUrl) throw new Error("--api-url requires a value.");
    } else if (argument === "--install" || argument === "-i") {
      install = true;
    } else if (argument === "--repo" || argument === "-r") {
      registerCurrent = true;
    } else if (argument === "--no-open") {
      noOpen = true;
    } else if (argument === "--json") {
      json = true;
    } else if (argument.startsWith("-")) {
      throw new Error(`Unknown option: ${argument}`);
    } else if (!code) {
      code = argument;
    } else {
      throw new Error(`Unexpected argument: ${argument}`);
    }
  }
  if (!code) {
    throw new Error(
      "Usage: dn runner connect <code> [--install] [--repo]",
    );
  }
  try {
    const origin = new URL(apiUrl).origin;
    if (origin !== DEFAULT_DENOISE_API_URL) {
      console.error(
        `Warning: connecting to ${origin} instead of ${DEFAULT_DENOISE_API_URL}. Confirm this is the Denoise host you intend.`,
      );
    }
  } catch {
    throw new Error(`Invalid --api-url: ${apiUrl}`);
  }
  if (Deno.build.os !== "darwin" && Deno.build.os !== "linux") {
    throw new Error("Device runners require macOS or Linux.");
  }
  if (Deno.uid() === 0) {
    throw new Error("Device runners must run as a logged-in non-root user.");
  }

  // Register the cwd checkout before pairing so the device announces the
  // repository slug (never the local path) during approval and exchange.
  let registeredRepository: string | undefined;
  try {
    registeredRepository = await registerCurrentRepository(Deno.cwd(), true);
    if (!json) {
      console.error(
        `Registering ${registeredRepository} from the current checkout.`,
      );
    }
  } catch (error) {
    if (registerCurrent) {
      throw new Error(
        error instanceof Error
          ? `--repo requires a GitHub checkout: ${error.message}`
          : "--repo requires a GitHub checkout in the current directory.",
      );
    }
  }

  const [capabilities, config] = await Promise.all([
    detectRunnerCapabilities(),
    loadRunnerConfig(),
  ]);
  const device: RunnerPairingDevice = {
    display_name: name,
    platform: Deno.build.os,
    architecture: Deno.build.arch,
    dn_version: denoConfig.version,
    protocol_version: RUNNER_PROTOCOL_VERSION,
    capabilities,
    repositories: Object.keys(config.repositories),
  };
  const client = new RunnerApiClient({ apiUrl });
  const pairing = await client.startPairing(code, device);
  if (!json) {
    console.error(`Approve this device in Denoise: ${pairing.approval_url}`);
  }
  if (!noOpen) await openApprovalUrl(pairing.approval_url);

  let exchangeToken: string | undefined;
  while (Date.now() < Date.parse(pairing.expires_at)) {
    const status = await client.getPairingStatus(
      pairing.id,
      pairing.poll_token,
    );
    if (status.state === "approved") {
      exchangeToken = status.exchange_token;
      break;
    }
    if (status.state === "expired" || status.state === "denied") {
      throw new Error(`Pairing was ${status.state}.`);
    }
    await delay(2_000);
  }
  if (!exchangeToken) throw new Error("Pairing approval expired.");
  // Stop any already-running serve loop before exchange. Re-pairing revokes the
  // previous credential server-side; leaving the old process up produces a
  // noisy "Invalid or expired runner credential" crash in the launchd logs.
  const hadService = await runnerServiceUnitExists();
  await stopCurrentRunnerServiceBestEffort();
  const exchange = await client.exchangePairing(pairing.id, exchangeToken);
  await saveRunnerCredential({
    schema_version: RUNNER_CONFIG_SCHEMA_VERSION,
    runner_id: exchange.runner.id,
    owner_id: exchange.runner.owner_id,
    display_name: exchange.runner.display_name,
    api_url: apiUrl,
    credential: exchange.credential,
    created_at: new Date().toISOString(),
    expires_at: exchange.credential_expires_at,
  });
  const shouldInstall = install || hadService;
  if (shouldInstall) await installCurrentRunnerService();
  const result = {
    paired: true,
    runner: exchange.runner,
    service_installed: shouldInstall,
    repository_registered: registeredRepository ?? null,
  };
  if (json) console.log(JSON.stringify(result));
  else if (registeredRepository) {
    console.log(
      `${exchange.runner.display_name} paired with ${registeredRepository}.`,
    );
  } else {
    console.log(
      `${exchange.runner.display_name} paired. Register a checkout with dn runner register.`,
    );
  }
  if (!json && shouldInstall && !install) {
    console.log(
      "Existing runner user service restarted with the new credential.",
    );
  }
  if (!json && shouldInstall) {
    console.log(
      "The user service runs dn runner serve in the background. A foreground dn runner serve is not required.",
    );
  } else if (!json) {
    console.log(
      "This device is paired but offline until you run dn runner install or dn runner serve.",
    );
  }
}

async function registerCurrentRepository(
  path: string,
  trusted: boolean,
): Promise<string> {
  const absolutePath = resolve(path);
  const inspected = await inspectRunnerRepository(absolutePath);
  if (!trusted) {
    console.error(
      "Warning: issue-driven agents can execute code from this repository as your logged-in user.",
    );
    console.error(
      "Use the Docker sandbox for untrusted repositories. Local paths and credentials are never uploaded.",
    );
    if (
      !Deno.stdin.isTerminal() || !confirm(
        `Trust ${inspected.repository} at ${absolutePath} for remote Kickstart jobs?`,
      )
    ) {
      throw new Error("Repository registration requires explicit trust.");
    }
  }
  const repositoryId = await resolveGithubRepositoryId(inspected.repository);
  await registerRunnerRepository(
    inspected.repository,
    absolutePath,
    undefined,
    repositoryId,
  );
  return inspected.repository;
}

async function handleRegister(args: string[]): Promise<void> {
  let path = Deno.cwd();
  let trusted = false;
  let json = false;
  for (const argument of args) {
    if (argument === "--yes" || argument === "--trust") trusted = true;
    else if (argument === "--json") json = true;
    else if (argument.startsWith("-")) {
      throw new Error(`Unknown option: ${argument}`);
    } else if (path === Deno.cwd()) path = argument;
    else throw new Error(`Unexpected argument: ${argument}`);
  }
  const repository = await registerCurrentRepository(path, trusted);
  const result = { registered: true, repository };
  if (json) console.log(JSON.stringify(result));
  else console.log(`${repository} is registered and trusted.`);
}

async function handleUnregister(args: string[]): Promise<void> {
  const json = args.includes("--json");
  const repositoryArgument = args.find((argument) => !argument.startsWith("-"));
  if (!repositoryArgument) {
    throw new Error("Usage: dn runner unregister <owner/repo>");
  }
  const repository = parseRepositorySlug(repositoryArgument);
  await unregisterRunnerRepository(repository);
  if (json) console.log(JSON.stringify({ unregistered: true, repository }));
  else console.log(`${repository} is no longer available to Denoise.`);
}

async function authenticatedClient(): Promise<{
  client: RunnerApiClient;
  runnerId: string;
}> {
  const credential = await loadRunnerCredential();
  if (!credential) {
    throw new Error("Runner is not paired; run dn runner connect <code>.");
  }
  if (Date.parse(credential.expires_at) <= Date.now()) {
    throw new Error(
      "Runner credential has expired; run dn runner connect <code>.",
    );
  }
  return {
    client: new RunnerApiClient({
      apiUrl: credential.api_url,
      credential: credential.credential,
    }),
    runnerId: credential.runner_id,
  };
}

async function handleDoctor(args: string[]): Promise<void> {
  const { json } = parseCommonOptions(args);
  const result = await doctorRunner(undefined, {
    expectedServiceCommand: currentExpectedServiceCommand(),
  });
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  for (const check of result.checks) {
    console.log(
      `${check.ok ? "OK" : "ERROR"}  ${check.name}: ${check.message}`,
    );
  }
  for (const repository of result.repositories) {
    console.log(
      `${repository.ready ? "OK" : "ERROR"}  ${repository.repository}: ${
        repository.reason ?? "ready"
      }`,
    );
  }
  if (!result.ok) throw new Error("Runner is not ready.");
}

async function handleStatus(args: string[]): Promise<void> {
  const { json } = parseCommonOptions(args);
  const [{ client }, local, doctor, service] = await Promise.all([
    authenticatedClient(),
    loadRunnerConfig(),
    doctorRunner(undefined, {
      expectedServiceCommand: currentExpectedServiceCommand(),
    }),
    currentRunnerServiceStatus(),
  ]);
  const remote = await client.status();
  const result = {
    runner: remote.runner,
    active_job: remote.active_job,
    local: {
      paused: local.paused,
      repositories: doctor.repositories,
      harnesses: doctor.capabilities.harnesses,
      docker: doctor.capabilities.docker,
      service: {
        installed: service.installed,
        running: service.running,
        supervisor: service.supervisor,
        path: service.path,
        ...(service.pid !== undefined ? { pid: service.pid } : {}),
      },
    },
  };
  if (json) console.log(JSON.stringify(result));
  else {
    console.log(
      `${remote.runner.display_name} — ${remote.runner.state}`,
    );
    console.log(
      `${
        doctor.repositories.filter((repository) => repository.ready).length
      } repositories ready; agents: ${
        doctor.capabilities.harnesses.join(", ") || "none"
      }`,
    );
    if (service.running) {
      console.log(
        service.pid !== undefined
          ? `User service running (${service.supervisor}, pid ${service.pid}).`
          : `User service running (${service.supervisor}).`,
      );
    } else if (service.installed) {
      console.log(
        "User service installed but not running; denoise will show this device offline.",
      );
    } else {
      console.log(
        "No user service; denoise will show this device offline until dn runner install or dn runner serve.",
      );
    }
    if (remote.active_job) {
      console.log(
        `Active: ${remote.active_job.repository} ${remote.active_job.operation.type} (${remote.active_job.state})`,
      );
    }
  }
}

async function handleJobs(args: string[]): Promise<void> {
  const { json } = parseCommonOptions(args);
  const { client } = await authenticatedClient();
  const result = await client.jobs();
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  if (result.jobs.length === 0) {
    console.log("No recent device-runner jobs.");
    return;
  }
  for (const job of result.jobs) {
    const label = job.operation.type === "denoise-task"
      ? `denoise-task ${job.operation.task_document.title}`
      : job.operation.type === "init_stack"
      ? `milestone-${job.operation.milestone}`
      : job.operation.issue_url;
    console.log(
      `${job.state.padEnd(11)} ${job.repository} ${label}`,
    );
  }
}

async function handlePauseState(
  paused: boolean,
  args: string[],
): Promise<void> {
  const { json } = parseCommonOptions(args);
  const { client } = await authenticatedClient();
  await client.setPaused(paused);
  await setRunnerPaused(paused);
  const result = { paused };
  if (json) console.log(JSON.stringify(result));
  else console.log(paused ? "Runner paused." : "Runner resumed.");
}

function currentExpectedServiceCommand(): string[] {
  return [...currentDnCommand(), "runner", "serve"];
}

function currentRunnerServiceDefinition() {
  return generateRunnerService(
    currentExpectedServiceCommand(),
    homeDirectory(),
  );
}

async function currentRunnerServiceStatus() {
  if (Deno.build.os !== "darwin" && Deno.build.os !== "linux") {
    return {
      installed: false,
      running: false,
      supervisor: "none" as const,
      path: "",
    };
  }
  return await inspectRunnerService(currentRunnerServiceDefinition());
}

async function runnerServiceUnitExists(): Promise<boolean> {
  try {
    await Deno.stat(currentRunnerServiceDefinition().path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

async function installCurrentRunnerService(): Promise<void> {
  await installRunnerService(currentRunnerServiceDefinition());
}

/** Stops a previously installed runner service if its unit file exists. */
async function stopCurrentRunnerServiceBestEffort(): Promise<void> {
  if (!(await runnerServiceUnitExists())) return;
  await stopRunnerService(currentRunnerServiceDefinition());
}

function printInstallResult(
  json: boolean,
  status: Awaited<ReturnType<typeof currentRunnerServiceStatus>>,
): void {
  if (json) {
    console.log(JSON.stringify({
      installed: true,
      ...(status.pid !== undefined ? { pid: status.pid } : {}),
    }));
    return;
  }
  if (status.pid !== undefined) {
    console.log(`Denoise runner user service installed (pid ${status.pid}).`);
    return;
  }
  console.log("Denoise runner user service installed and started.");
}

async function handleInstall(args: string[]): Promise<void> {
  const { json, ifPresent } = parseInstallOptions(args);
  if (Deno.uid() === 0) {
    throw new Error("Device runners must run as a logged-in non-root user.");
  }
  if (ifPresent) {
    try {
      const { refreshed } = await refreshRunnerServiceIfPresent(
        currentRunnerServiceDefinition(),
      );
      if (!refreshed) {
        if (json) {
          console.log(JSON.stringify({ installed: false, skipped: true }));
        }
        return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (json) {
        console.log(JSON.stringify({
          installed: false,
          skipped: false,
          warning: message,
        }));
        return;
      }
      console.error(
        `Could not refresh the Denoise runner user service: ${message}`,
      );
      console.error(
        "Run dn runner install from a logged-in session if this device is paired.",
      );
      return;
    }
    printInstallResult(json, await currentRunnerServiceStatus());
    return;
  }
  await authenticatedClient();
  await installCurrentRunnerService();
  printInstallResult(json, await currentRunnerServiceStatus());
}

async function handleStart(args: string[]): Promise<void> {
  const { json } = parseCommonOptions(args);
  if (Deno.uid() === 0) {
    throw new Error("Device runners must run as a logged-in non-root user.");
  }
  await authenticatedClient();
  if (await runnerServiceUnitExists()) {
    await startRunnerService(currentRunnerServiceDefinition());
  } else {
    await installCurrentRunnerService();
  }
  if (json) console.log(JSON.stringify({ started: true }));
  else console.log("Denoise runner user service started.");
}

async function handleStop(args: string[]): Promise<void> {
  const { json } = parseCommonOptions(args);
  await stopCurrentRunnerServiceBestEffort();
  if (json) console.log(JSON.stringify({ stopped: true }));
  else console.log("Denoise runner user service stopped.");
}

/** Native command used to display the installed runner service logs. */
export interface RunnerLogsCommand {
  /** Executable to invoke. */
  command: string;
  /** Arguments passed to the executable. */
  args: string[];
}

/**
 * Builds the platform-native command for `dn runner logs`.
 *
 * macOS reads both LaunchAgent output files. Linux reads the systemd user
 * journal, which is where the runner service sends its stdout and stderr.
 */
export function buildRunnerLogsCommand(
  platform: string,
  home: string,
  follow: boolean,
): RunnerLogsCommand {
  if (platform === "darwin") {
    const logDirectory = join(home, ".dn", "runner");
    return {
      command: "tail",
      args: [
        "-n",
        "200",
        ...(follow ? ["-f"] : []),
        `${logDirectory}/runner.log`,
        `${logDirectory}/runner.error.log`,
      ],
    };
  }
  if (platform === "linux") {
    return {
      command: "journalctl",
      args: [
        "--user",
        "-u",
        RUNNER_SYSTEMD_UNIT,
        "-n",
        "200",
        "--no-pager",
        ...(follow ? ["-f"] : []),
      ],
    };
  }
  throw new Error("Device runner logs require macOS or Linux.");
}

async function handleLogs(args: string[]): Promise<void> {
  const unknown = args.filter((argument) => argument !== "--follow");
  if (unknown.length > 0) {
    throw new Error(`Unexpected argument: ${unknown[0]}`);
  }
  const logs = buildRunnerLogsCommand(
    Deno.build.os,
    homeDirectory(),
    args.includes("--follow"),
  );
  const status = await new Deno.Command(logs.command, {
    args: logs.args,
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!status.success) {
    throw new Error(
      `${logs.command} exited with code ${status.code ?? "unknown"}.`,
    );
  }
}

async function handleBootstrapEnv(): Promise<void> {
  const stored = await bootstrapRunnerCredentialFromEnv();
  if (!stored) {
    throw new Error(
      "Set DN_RUNNER_ID, DN_RUNNER_CREDENTIAL, and DN_RUNNER_API_URL to pair this VM.",
    );
  }
}

async function handleServe(args: string[]): Promise<void> {
  let once = false;
  for (const argument of args) {
    if (argument === "--once") once = true;
    else throw new Error(`Unknown option: ${argument}`);
  }
  if (
    (Deno.build.os === "darwin" || Deno.build.os === "linux") &&
    Deno.uid() === 0
  ) {
    throw new Error("Device runners must run as a logged-in non-root user.");
  }
  // The service process sees its own LaunchAgent/systemd unit as running. The
  // explicit marker prevents the duplicate-process guard from making the
  // installed service exit immediately after launch.
  const launchedByService = Deno.env.get("DN_RUNNER_SERVICE") === "1";
  const service = launchedByService
    ? undefined
    : await currentRunnerServiceStatus();
  if (service?.running) {
    const pid = service.pid !== undefined ? ` (pid ${service.pid})` : "";
    const supervisor = service.supervisor === "systemd"
      ? "systemd unit"
      : `LaunchAgent ${RUNNER_SERVICE_LABEL}`;
    const logs = service.supervisor === "systemd"
      ? "journalctl --user -u denoise-runner.service -f"
      : "tail -f ~/.dn/runner/runner.log";
    const isolatedHome = Deno.env.get("DN_RUNNER_HOME")?.trim();
    const isolationHint = isolatedHome
      ? ` To run a second isolated loop alongside the user service, set DN_RUNNER_SERVICE=1 (DN_RUNNER_HOME=${isolatedHome}).`
      : "";
    throw new Error(
      `${supervisor} is already running${pid}. That loop is what denoise uses. ` +
        `Watch ${logs}, or run dn runner stop then dn runner serve for foreground diagnostics.` +
        isolationHint,
    );
  }
  await bootstrapRunnerCredentialFromEnv();
  const { client, runnerId } = await authenticatedClient();
  try {
    await serveRunner({
      runnerId,
      dnVersion: denoConfig.version,
      commandPrefix: currentDnCommand(),
      client,
      once,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/invalid or expired runner credential/i.test(message)) {
      console.error(
        "Runner credential was rejected. In Denoise → Runners → Devices, use Reconnect, then: dn runner connect <code> -i",
      );
      // Exit 0 so launchd KeepAlive (SuccessfulExit=false) and systemd
      // Restart=on-failure do not tight-loop on a permanent auth failure.
      Deno.exit(0);
    }
    console.error(message);
    Deno.exit(1);
  }
}

async function handleDisconnect(args: string[]): Promise<void> {
  const { json } = parseCommonOptions(args);
  const { client } = await authenticatedClient();
  // Stop before server-side revoke so the serve loop cannot heartbeat with a
  // credential that disconnect is about to invalidate.
  await stopCurrentRunnerServiceBestEffort();
  await client.disconnect();
  const definition = currentRunnerServiceDefinition();
  let serviceRemoved = true;
  try {
    await uninstallRunnerService(definition);
  } catch {
    serviceRemoved = false;
  }
  await deleteRunnerCredential();
  const result = { disconnected: true, service_removed: serviceRemoved };
  if (json) console.log(JSON.stringify(result));
  else {
    console.log(
      serviceRemoved
        ? "Runner revoked and its user service removed."
        : "Runner revoked. Remove its user service manually.",
    );
  }
}

async function handleRotate(args: string[]): Promise<void> {
  const { json } = parseCommonOptions(args);
  const credential = await loadRunnerCredential();
  if (!credential) {
    throw new Error("Runner is not paired; run dn runner connect <code>.");
  }
  const client = new RunnerApiClient({
    apiUrl: credential.api_url,
    credential: credential.credential,
  });
  // Stop first so the serve loop cannot heartbeat with the value rotate revokes.
  await stopCurrentRunnerServiceBestEffort();
  const rotated = await client.rotateCredential();
  await saveRunnerCredential({
    ...credential,
    credential: rotated.credential,
    created_at: new Date().toISOString(),
    expires_at: rotated.credential_expires_at,
  });
  let serviceRestarted = false;
  if (await runnerServiceUnitExists()) {
    await installCurrentRunnerService();
    serviceRestarted = true;
  }
  const result = {
    rotated: true,
    expires_at: rotated.credential_expires_at,
    service_restarted: serviceRestarted,
  };
  if (json) console.log(JSON.stringify(result));
  else {
    console.log(
      serviceRestarted
        ? `Runner credential rotated and service restarted; expires ${rotated.credential_expires_at}.`
        : `Runner credential rotated; expires ${rotated.credential_expires_at}.`,
    );
  }
}

function applyRunnerHomeFlag(args: string[]): string[] {
  const next: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--home") {
      const value = args[index + 1]?.trim();
      if (!value) {
        throw new Error("--home requires a directory path.");
      }
      Deno.env.set("DN_RUNNER_HOME", resolve(value));
      index += 1;
      continue;
    }
    next.push(argument);
  }
  return next;
}

/** Handles the complete `dn runner` command family. */
export async function handleRunner(args: string[]): Promise<void> {
  const parsed = applyRunnerHomeFlag(args);
  const subcommand = parsed[0];
  const rest = parsed.slice(1);
  if (!subcommand || ["help", "--help", "-h"].includes(subcommand)) {
    showRunnerHelp();
    return;
  }
  switch (subcommand) {
    case "connect":
      await handleConnect(rest);
      break;
    case "register":
      await handleRegister(rest);
      break;
    case "unregister":
      await handleUnregister(rest);
      break;
    case "doctor":
      await handleDoctor(rest);
      break;
    case "status":
      await handleStatus(rest);
      break;
    case "jobs":
      await handleJobs(rest);
      break;
    case "pause":
      await handlePauseState(true, rest);
      break;
    case "resume":
      await handlePauseState(false, rest);
      break;
    case "install":
      await handleInstall(rest);
      break;
    case "start":
      await handleStart(rest);
      break;
    case "stop":
      await handleStop(rest);
      break;
    case "logs":
      await handleLogs(rest);
      break;
    case "serve":
      await handleServe(rest);
      break;
    case "bootstrap-env":
      await handleBootstrapEnv();
      break;
    case "disconnect":
      await handleDisconnect(rest);
      break;
    case "rotate":
      await handleRotate(rest);
      break;
    default:
      throw new Error(`Unknown runner subcommand: ${subcommand}`);
  }
}
