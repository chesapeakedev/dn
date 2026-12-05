// Copyright 2026 Chesapeake Computing
// SPDX-License-Identifier: Apache-2.0

import {
  changeMode,
  isNotFoundError,
  makeDirectory,
  readTextFile,
  removePath,
  statInfo,
  writeTextFile,
} from "../runtime/files.ts";
import { getEnvironmentVariable } from "../runtime/environment.ts";
import { RuntimeCommand } from "../runtime/command.ts";
import {
  getHostPlatform,
  getUserId,
  killProcess,
} from "../runtime/platform.ts";
import { dirname, join } from "../runtime/path.ts";

/** Supported user-service managers for device runners. */
export type RunnerServicePlatform = "darwin" | "linux";

/** Supervisor that owns a device-runner serve loop. */
export type RunnerServiceSupervisor = "launchd" | "systemd" | "none";

/** Generated user-service file and its installation path. */
export interface RunnerServiceDefinition {
  /** Native service manager targeted by the definition. */
  platform: RunnerServicePlatform;
  /** Absolute user-service installation path. */
  path: string;
  /** Complete native service file contents. */
  content: string;
}

/** Local launchd or systemd status for the device-runner serve loop. */
export interface RunnerServiceStatus {
  /** Whether the user-service unit file exists. */
  installed: boolean;
  /** Whether the supervisor reports the serve loop as running. */
  running: boolean;
  /** Native supervisor, or none when the platform has no user service. */
  supervisor: RunnerServiceSupervisor;
  /** Absolute unit-file path, even when the file is missing. */
  path: string;
  /** Supervisor-reported process id when the loop is running. */
  pid?: number;
  /** ProgramArguments or ExecStart parsed from the unit file when present. */
  command?: string[];
}

/** Result of one supervisor command invoked through a service probe. */
export interface RunnerServiceCommandResult {
  /** Whether the command exited 0. */
  success: boolean;
  /** Trimmed standard output. */
  stdout: string;
  /** Trimmed standard error. */
  stderr: string;
  /** Process exit code when the probe reports one. */
  code?: number;
}

/** Injectable command and filesystem probe used by service inspection tests. */
export interface RunnerServiceCommandProbe {
  /** Runs one supervisor query or mutate command and captures its result. */
  run(
    command: string,
    args: string[],
  ): Promise<RunnerServiceCommandResult>;
  /** Returns whether a unit file exists at the given path. */
  exists(path: string): Promise<boolean>;
  /** Reads a unit file for argv comparison. */
  readText(path: string): Promise<string>;
  /** Returns whether a leftover LaunchAgent pid is still alive. */
  processExists?(pid: number): Promise<boolean>;
  /** Sends SIGTERM or SIGKILL to a leftover LaunchAgent pid. */
  killProcess?(
    pid: number,
    signal: "SIGTERM" | "SIGKILL",
  ): Promise<void>;
}

/** Options for {@link inspectRunnerService}. */
export interface InspectRunnerServiceOptions {
  /** Command and filesystem probe; defaults to the live supervisor tools. */
  probe?: RunnerServiceCommandProbe;
  /** User id for the launchd `gui/<uid>` domain. */
  uid?: number | null;
}

/** Options for installing or replacing a device-runner user service. */
export interface InstallRunnerServiceOptions {
  /** Command, filesystem, and process probe; defaults to live supervisor tools. */
  probe?: RunnerServiceCommandProbe;
  /** User id for the launchd `gui/<uid>` domain. */
  uid?: number | null;
  /** Delay used by bootout retries and pid waits; injectable in tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** Launchd label for the device-runner user agent. */
export const RUNNER_SERVICE_LABEL = "cloud.denoise.runner";

/** systemd user unit name for the device-runner service. */
export const RUNNER_SYSTEMD_UNIT = "denoise-runner.service";

/**
 * launchd service-target for this user's device-runner agent.
 *
 * Bootout must use this label form. `bootout gui/<uid> <plist-path>` can no-op
 * while launchd still keeps the hung PID.
 */
export function launchdServiceTarget(uid: number): string {
  return `gui/${uid}/${RUNNER_SERVICE_LABEL}`;
}

/** launchctl `bootout` exit status while unload is still in progress. */
export const LAUNCHCTL_EINPROGRESS = 36;

function requireUserId(): number {
  const uid = getUserId();
  if (uid === undefined) {
    throw new Error("Device runners require a logged-in user id.");
  }
  return uid;
}

function xmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(
    ">",
    "&gt;",
  ).replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function systemdQuote(value: string): string {
  return `"${
    value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll(
      "%",
      "%%",
    )
  }"`;
}

/** Generates a launchd user agent for `dn runner serve`. */
export function generateLaunchdService(
  command: string[],
  homeDirectory: string,
  pathValue: string = getEnvironmentVariable("PATH") ??
    "/usr/local/bin:/usr/bin:/bin",
): RunnerServiceDefinition {
  if (command.length === 0) throw new Error("Runner service command is empty.");
  const argumentsXml = command.map((argument) =>
    `      <string>${xmlEscape(argument)}</string>`
  ).join("\n");
  const logDirectory = join(homeDirectory, ".dn", "runner");
  return {
    platform: "darwin",
    path: join(
      homeDirectory,
      "Library",
      "LaunchAgents",
      `${RUNNER_SERVICE_LABEL}.plist`,
    ),
    content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${RUNNER_SERVICE_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
${argumentsXml}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>ProcessType</key>
    <string>Background</string>
    <key>EnvironmentVariables</key>
    <dict>
      <key>HOME</key>
      <string>${xmlEscape(homeDirectory)}</string>
      <key>DN_RUNNER_SERVICE</key>
      <string>1</string>
      <key>PATH</key>
      <string>${xmlEscape(pathValue)}</string>
    </dict>
    <key>StandardOutPath</key>
    <string>${xmlEscape(join(logDirectory, "runner.log"))}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(join(logDirectory, "runner.error.log"))}</string>
  </dict>
</plist>
`,
  };
}

/** Generates a systemd user service for `dn runner serve`. */
export function generateSystemdService(
  command: string[],
  homeDirectory: string,
  pathValue: string = getEnvironmentVariable("PATH") ??
    "/usr/local/bin:/usr/bin:/bin",
): RunnerServiceDefinition {
  if (command.length === 0) throw new Error("Runner service command is empty.");
  return {
    platform: "linux",
    path: join(
      homeDirectory,
      ".config",
      "systemd",
      "user",
      RUNNER_SYSTEMD_UNIT,
    ),
    content: `[Unit]
Description=Denoise developer device runner
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${command.map(systemdQuote).join(" ")}
Environment=${systemdQuote(`HOME=${homeDirectory}`)}
Environment="DN_RUNNER_SERVICE=1"
Environment=${systemdQuote(`PATH=${pathValue}`)}
Restart=on-failure
RestartSec=5
NoNewPrivileges=true

[Install]
WantedBy=default.target
`,
  };
}

/** Generates the native user-service definition for the current platform. */
export function generateRunnerService(
  command: string[],
  homeDirectory: string,
  platform: string = getHostPlatform(),
): RunnerServiceDefinition {
  if (platform === "darwin") {
    return generateLaunchdService(command, homeDirectory);
  }
  if (platform === "linux") {
    return generateSystemdService(command, homeDirectory);
  }
  throw new Error("Device runner services require macOS or Linux.");
}

function xmlUnescape(value: string): string {
  return value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll(
    "&quot;",
    '"',
  ).replaceAll("&apos;", "'").replaceAll("&amp;", "&");
}

async function defaultProcessExists(pid: number): Promise<boolean> {
  try {
    const output = await new RuntimeCommand("ps", {
      args: ["-p", String(pid), "-o", "pid="],
      stdout: "piped",
      stderr: "piped",
    }).output();
    return output.success &&
      new TextDecoder().decode(output.stdout).trim() !== "";
  } catch {
    return false;
  }
}

function defaultKillProcess(
  pid: number,
  signal: "SIGTERM" | "SIGKILL",
): Promise<void> {
  killProcess(pid, signal);
  return Promise.resolve();
}

const defaultServiceProbe: RunnerServiceCommandProbe = {
  async run(command, args) {
    const timeout = AbortSignal.timeout(10_000);
    try {
      const output = await new RuntimeCommand(command, {
        args,
        stdout: "piped",
        stderr: "piped",
        signal: timeout,
      }).output();
      return {
        success: output.success,
        stdout: new TextDecoder().decode(output.stdout).trim(),
        stderr: new TextDecoder().decode(output.stderr).trim(),
        code: output.code,
      };
    } catch (error) {
      if (timeout.aborted) {
        return {
          success: false,
          stdout: "",
          stderr: `${command} probe timed out after 10 seconds`,
          code: 124,
        };
      }
      if (isNotFoundError(error)) {
        return {
          success: false,
          stdout: "",
          stderr: "command not found",
          code: 127,
        };
      }
      throw error;
    }
  },
  async exists(path) {
    try {
      await statInfo(path);
      return true;
    } catch (error) {
      if (isNotFoundError(error)) return false;
      throw error;
    }
  },
  readText(path) {
    return readTextFile(path);
  },
  processExists: defaultProcessExists,
  killProcess: defaultKillProcess,
};

/** Parses `launchctl print` output for running state and pid. */
export function parseLaunchctlPrint(
  stdout: string,
): { running: boolean; pid?: number } {
  const running = /^\s*state = running\s*$/m.test(stdout);
  const pidMatch = stdout.match(/^\s*pid = (\d+)\s*$/m);
  const pid = pidMatch ? Number(pidMatch[1]) : undefined;
  if (!running || pid === undefined || pid <= 0) {
    return { running };
  }
  return { running: true, pid };
}

/** Parses `systemctl show` ActiveState/MainPID output. */
export function parseSystemdShow(
  stdout: string,
): { running: boolean; pid?: number } {
  const active = /^\s*ActiveState=active\s*$/m.test(stdout);
  const pidMatch = stdout.match(/^\s*MainPID=(\d+)\s*$/m);
  const pid = pidMatch ? Number(pidMatch[1]) : undefined;
  if (!active) return { running: false };
  if (pid === undefined || pid <= 0) return { running: true };
  return { running: true, pid };
}

/** Reads ProgramArguments from a generated launchd plist. */
export function parseLaunchdProgramArguments(
  plist: string,
): string[] | undefined {
  const block = plist.match(
    /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/,
  );
  if (!block) return undefined;
  const values = [...block[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map(
    (match) => xmlUnescape(match[1]),
  );
  return values.length > 0 ? values : undefined;
}

/** Reads ExecStart argv from a generated systemd user unit. */
export function parseSystemdExecStart(unit: string): string[] | undefined {
  const line = unit.split("\n").find((entry) => entry.startsWith("ExecStart="));
  if (!line) return undefined;
  const values = [
    ...line.slice("ExecStart=".length).matchAll(/"((?:\\.|[^"\\])*)"/g),
  ].map((match) =>
    match[1].replaceAll('\\"', '"').replaceAll("\\\\", "\\").replaceAll(
      "%%",
      "%",
    )
  );
  return values.length > 0 ? values : undefined;
}

/** Returns whether two service argv lists are identical. */
export function runnerServiceCommandsEqual(
  left: string[],
  right: string[],
): boolean {
  return left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

/**
 * Reports whether the launchd or systemd user service is installed and running.
 *
 * Inspection is read-only. A missing supervisor tool is treated as not running.
 */
export async function inspectRunnerService(
  definition: RunnerServiceDefinition,
  options: InspectRunnerServiceOptions = {},
): Promise<RunnerServiceStatus> {
  const probe = options.probe ?? defaultServiceProbe;
  const supervisor: RunnerServiceSupervisor = definition.platform === "darwin"
    ? "launchd"
    : "systemd";
  const installed = await probe.exists(definition.path);
  let command: string[] | undefined;
  if (installed) {
    try {
      const contents = await probe.readText(definition.path);
      command = supervisor === "launchd"
        ? parseLaunchdProgramArguments(contents)
        : parseSystemdExecStart(contents);
    } catch {
      // Unit file presence still counts as installed even when argv cannot be read.
    }
  }
  const queried = supervisor === "launchd"
    ? await probe.run("launchctl", [
      "print",
      `gui/${options.uid ?? getUserId()}/${RUNNER_SERVICE_LABEL}`,
    ])
    : await probe.run("systemctl", [
      "--user",
      "show",
      RUNNER_SYSTEMD_UNIT,
      "--property=ActiveState",
      "--property=MainPID",
    ]);
  const parsed = supervisor === "launchd"
    ? parseLaunchctlPrint(queried.stdout)
    : parseSystemdShow(queried.stdout);
  const running = queried.success && parsed.running;
  return {
    installed,
    running,
    supervisor,
    path: definition.path,
    ...(running && parsed.pid !== undefined ? { pid: parsed.pid } : {}),
    ...(command ? { command } : {}),
  };
}

function resolveUid(uid?: number | null): number {
  if (uid !== undefined && uid !== null) return uid;
  return requireUserId();
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function runViaProbe(
  probe: RunnerServiceCommandProbe,
  command: string,
  args: string[],
  allowFailure = false,
): Promise<RunnerServiceCommandResult> {
  const result = await probe.run(command, args);
  if (!result.success && !allowFailure) {
    throw new Error(
      `${command} ${args.join(" ")} failed: ${
        result.stderr || result.code || "nonzero"
      }`,
    );
  }
  return result;
}

async function unloadLaunchdService(
  uid: number,
  probe: RunnerServiceCommandProbe = defaultServiceProbe,
  sleepFn: (ms: number) => Promise<void> = sleep,
): Promise<void> {
  const target = launchdServiceTarget(uid);
  for (let attempt = 0; attempt < 20; attempt++) {
    const result = await probe.run("launchctl", ["bootout", target]);
    if (result.code === LAUNCHCTL_EINPROGRESS) {
      await sleepFn(100);
      continue;
    }
    return;
  }
}

async function ensureProcessGone(
  pid: number,
  probe: RunnerServiceCommandProbe,
  sleepFn: (ms: number) => Promise<void>,
): Promise<void> {
  const processExists = probe.processExists ?? defaultProcessExists;
  const killProcess = probe.killProcess ?? defaultKillProcess;
  if (!await processExists(pid)) return;
  try {
    await killProcess(pid, "SIGTERM");
  } catch {
    return;
  }
  for (let i = 0; i < 20; i++) {
    await sleepFn(50);
    if (!await processExists(pid)) return;
  }
  try {
    await killProcess(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
  await sleepFn(50);
  if (await processExists(pid)) {
    throw new Error(
      `LaunchAgent pid ${pid} survived SIGKILL. Run dn runner install again.`,
    );
  }
}

async function waitForReplacedLaunchdService(
  definition: RunnerServiceDefinition,
  uid: number,
  previousPid: number | undefined,
  probe: RunnerServiceCommandProbe,
  sleepFn: (ms: number) => Promise<void>,
): Promise<RunnerServiceStatus> {
  for (let i = 0; i < 30; i++) {
    const status = await inspectRunnerService(definition, { probe, uid });
    if (
      status.running && status.pid !== undefined &&
      status.pid !== previousPid
    ) {
      return status;
    }
    await sleepFn(100);
  }
  const last = await inspectRunnerService(definition, { probe, uid });
  if (!last.running || last.pid === undefined) {
    throw new Error("LaunchAgent did not start after dn runner install.");
  }
  if (previousPid !== undefined && last.pid === previousPid) {
    throw new Error(
      `dn runner install did not replace LaunchAgent pid ${previousPid}.`,
    );
  }
  return last;
}

/**
 * Unloads the current launchd job, kills a leftover PID, and bootstraps this
 * plist. Retries `bootout` while launchd reports EINPROGRESS, enables the
 * service-target, and `kickstart -k` if the PID did not change.
 */
export async function replaceLaunchdService(
  definition: RunnerServiceDefinition,
  options: InstallRunnerServiceOptions = {},
): Promise<void> {
  const probe = options.probe ?? defaultServiceProbe;
  const uid = resolveUid(options.uid);
  const sleepFn = options.sleep ?? sleep;
  const previous = await inspectRunnerService(definition, { probe, uid });
  await unloadLaunchdService(uid, probe, sleepFn);
  if (previous.pid !== undefined) {
    await ensureProcessGone(previous.pid, probe, sleepFn);
  }
  const target = launchdServiceTarget(uid);
  await runViaProbe(probe, "launchctl", ["enable", target]);
  await runViaProbe(probe, "launchctl", [
    "bootstrap",
    `gui/${uid}`,
    definition.path,
  ]);
  const afterBootstrap = await inspectRunnerService(definition, { probe, uid });
  if (
    !afterBootstrap.running ||
    (previous.pid !== undefined && afterBootstrap.pid === previous.pid)
  ) {
    await runViaProbe(probe, "launchctl", ["kickstart", "-k", target], true);
  }
  await waitForReplacedLaunchdService(
    definition,
    uid,
    previous.pid,
    probe,
    sleepFn,
  );
}

async function runServiceCommand(
  command: string,
  args: string[],
  allowFailure = false,
): Promise<void> {
  const output = await new RuntimeCommand(command, {
    args,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!output.success && !allowFailure) {
    const stderr = new TextDecoder().decode(output.stderr).trim();
    throw new Error(
      `${command} ${args.join(" ")} failed: ${stderr || output.code}`,
    );
  }
}

/**
 * Installs and starts a launchd or systemd user service.
 *
 * The service runs as the logged-in user and never requests root privileges.
 */
export async function installRunnerService(
  definition: RunnerServiceDefinition,
  options: InstallRunnerServiceOptions = {},
): Promise<void> {
  await makeDirectory(dirname(definition.path), { recursive: true });
  await writeTextFile(definition.path, definition.content, {
    mode: 0o600,
  });
  if (getHostPlatform() !== "windows") {
    await changeMode(definition.path, 0o600);
  }
  if (definition.platform === "darwin") {
    await replaceLaunchdService(definition, options);
    return;
  }
  await runServiceCommand("systemctl", ["--user", "daemon-reload"]);
  await runServiceCommand(
    "systemctl",
    ["--user", "enable", RUNNER_SYSTEMD_UNIT],
  );
  await runServiceCommand(
    "systemctl",
    ["--user", "restart", RUNNER_SYSTEMD_UNIT],
  );
}

/**
 * Rewrites and replaces an already-installed user service.
 *
 * Returns `{ refreshed: false }` when the unit file is missing so package
 * postinstall can no-op for CLI-only machines.
 */
export async function refreshRunnerServiceIfPresent(
  definition: RunnerServiceDefinition,
  options: InstallRunnerServiceOptions = {},
): Promise<{ refreshed: boolean }> {
  const probe = options.probe ?? defaultServiceProbe;
  if (!(await probe.exists(definition.path))) {
    return { refreshed: false };
  }
  await installRunnerService(definition, options);
  return { refreshed: true };
}

/**
 * Starts a previously installed device-runner user service without rewriting it.
 *
 * Callers should install the service when the unit file is missing.
 */
export async function startRunnerService(
  definition: RunnerServiceDefinition,
  options: InstallRunnerServiceOptions = {},
): Promise<void> {
  try {
    await statInfo(definition.path);
  } catch (error) {
    if (isNotFoundError(error)) {
      throw new Error(
        `Runner user service is not installed at ${definition.path}.`,
      );
    }
    throw error;
  }
  if (definition.platform === "darwin") {
    await replaceLaunchdService(definition, options);
    return;
  }
  await runServiceCommand("systemctl", ["--user", "daemon-reload"]);
  await runServiceCommand(
    "systemctl",
    ["--user", "restart", RUNNER_SYSTEMD_UNIT],
  );
}

/**
 * Stops a previously installed device-runner user service without removing it.
 *
 * Use this before rotating or replacing a runner credential so an already-running
 * serve loop cannot keep heartbeating with a value the server is about to revoke.
 */
export async function stopRunnerService(
  definition: RunnerServiceDefinition,
): Promise<void> {
  if (definition.platform === "darwin") {
    await unloadLaunchdService(requireUserId());
    return;
  }
  await runServiceCommand(
    "systemctl",
    ["--user", "stop", RUNNER_SYSTEMD_UNIT],
    true,
  );
}

/** Stops and removes a previously installed device-runner user service. */
export async function uninstallRunnerService(
  definition: RunnerServiceDefinition,
): Promise<void> {
  await stopRunnerService(definition);
  try {
    await removePath(definition.path);
  } catch (error) {
    if (!(isNotFoundError(error))) throw error;
  }
  if (definition.platform === "linux") {
    await runServiceCommand(
      "systemctl",
      ["--user", "disable", RUNNER_SYSTEMD_UNIT],
      true,
    );
    await runServiceCommand("systemctl", ["--user", "daemon-reload"], true);
  }
}
