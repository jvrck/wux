import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { backendCommand } from "../backends";
import { appendEvent } from "../runtime/events";
import { WuxError } from "../runtime/errors";
import { createRunMeta, saveRun, type RunBackend } from "../runtime/runs";
import { runDir, runsRoot } from "../runtime/state";
import {
  ambientTmuxConnection,
  createSession,
  discoverSocketPath,
  hasSession,
  killSession,
  paneDeadStatus,
  probeSession,
  setRemainOnExit,
  socketTmuxConnection,
  unavailableTmuxMessage,
} from "../runtime/tmux";

export type { RunBackend } from "../runtime/runs";

export interface RunOptions {
  backend: RunBackend;
  name: string;
  cwd: string;
  owner?: string;
  env?: NodeJS.ProcessEnv;
  // Operator args after `--`; passed through to the backend verbatim.
  backendArgs?: string[];
}

export interface RunResult {
  name: string;
  backend: RunBackend;
  tmuxSession: string;
  cwd: string;
  runDir: string;
}

// A one-shot observation, not a watcher: it catches the trust-dialog exit
// immediately after the backend starts without changing later run lifecycle.
const CLAUDE_STARTUP_CHECK_MS = 500;
const STARTUP_PANE_TAIL_LINES = 20;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_EXCEPT_NEWLINE_RE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;

export async function runCommand(options: RunOptions): Promise<RunResult> {
  const cwd = resolve(options.cwd);
  const backendArgs = options.backendArgs ?? [];
  const command = await backendCommand(options.backend, options.env, backendHooks(options.backend, options.name, options.env), backendArgs);
  const meta = await createRunMeta({ name: options.name, backend: options.backend, cwd, owner: options.owner, command, backendArgs });
  const dir = runDir(meta.name);
  // RunOptions.env is historically a partial process-env overlay (tests pass only
  // SHELL, for example). Apply that overlay once so every creation-adjacent tmux
  // command sees the same TMUX/TMUX_TMPDIR selection as new-session.
  const tmuxEnv = options.env ? { ...process.env, ...options.env } : undefined;
  const connection = ambientTmuxConnection({ env: tmuxEnv });
  if (await hasSession(meta.tmuxSession, connection)) {
    throw new WuxError(`tmux session already exists: ${meta.tmuxSession}`);
  }

  try {
    await mkdir(runsRoot(), { recursive: true });
    await mkdir(dir, { recursive: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new WuxError(`run already exists: ${meta.name}`);
    }
    throw error;
  }

  let sessionCreated = false;
  let startupExitReported = false;
  let startupObservationUnavailable = false;
  let launchFailureReported = false;
  let launchExitFinalized = false;
  let discoveredTmuxSocketPath: string | undefined;
  try {
    const paneLog = join(dir, "pane.log");
    const startupGatePath = join(dir, "startup-ready");
    const observeClaudeStartup = meta.backend === "claude" && !isClaudePrintMode(backendArgs);
    await touch(paneLog);
    await touch(join(dir, "events.jsonl"));
    await createSession({
      session: meta.tmuxSession,
      cwd: meta.cwd,
      command,
      logPath: paneLog,
      // Hold every backend until per-session options and logging are ready.
      // This makes a short-lived pane observable without changing any global
      // tmux setting or creating a watcher.
      startupGatePath,
      env: tmuxEnv,
      connection,
      onSessionCreated: () => {
        sessionCreated = true;
      },
    });
    const tmuxSocketPath = await discoverSocketPath(meta.tmuxSession, connection);
    discoveredTmuxSocketPath = tmuxSocketPath;
    await saveRun({ ...meta, tmuxSocketPath });
    const startupConnection = socketTmuxConnection(tmuxSocketPath, { executable: connection.executable, env: tmuxEnv });
    await writeFile(startupGatePath, "ready\n", "utf8");
    if (observeClaudeStartup) {
      // Startup observation must follow the exact server that created this run.
      // An ambient connection maps a transport failure to "absent", which would
      // falsely claim a live backend exited; a socket-bound probe preserves the
      // authoritative unavailable state instead.
      await delay(CLAUDE_STARTUP_CHECK_MS);
      const reportUnavailable = (detail: string | undefined): never => {
        startupObservationUnavailable = true;
        throw new WuxError(unavailableTmuxMessage(startupConnection, detail));
      };

      const startupState = async (): Promise<string | undefined> => {
        const probe = await probeSession(meta.tmuxSession, startupConnection);
        if (probe.state === "unavailable") return reportUnavailable(probe.detail);
        if (probe.state === "absent") return "unknown";
        const pane = await paneDeadStatus(meta.tmuxSession, startupConnection);
        if (pane.state === "dead") return pane.exitStatus;
        if (pane.state === "live") return undefined;

        // The pane query itself could not establish liveness. Re-probe once to
        // distinguish a confirmed disappearance from a transport failure.
        const retry = await probeSession(meta.tmuxSession, startupConnection);
        if (retry.state === "absent") return "unknown";
        if (retry.state === "unavailable") return reportUnavailable(retry.detail);
        return reportUnavailable(pane.detail);
      };
      const reportStartupExit = async (exitStatus: string): Promise<never> => {
        const paneTail = await paneLogTail(paneLog, STARTUP_PANE_TAIL_LINES);
        if (await exists(`${startupGatePath}.timed-out`)) {
          throw new WuxError("startup gate timed out before claude launch; retry the run");
        }
        const probe = await probeSession(meta.tmuxSession, startupConnection);
        if (probe.state === "unavailable") return reportUnavailable(probe.detail);
        if (probe.state === "live") {
          try {
            await killSession(meta.tmuxSession, startupConnection);
          } catch (error) {
            return reportUnavailable(errorMessage(error));
          }
        }
        const stoppedAt = new Date().toISOString();
        await saveRun({ ...meta, tmuxSocketPath, status: "stopped", stoppedAt, updatedAt: stoppedAt });
        await appendEvent(meta.name, {
          type: "create",
          backend: meta.backend,
          owner: meta.owner,
          result: "exited-during-startup",
          exitStatus,
          paneTail,
        });
        startupExitReported = true;
        throw new WuxError(`exited-during-startup: ${meta.name}; pane tail:\n${paneTail || "(no pane output captured)"}`);
      };

      const exitStatus = await startupState();
      if (exitStatus !== undefined) await reportStartupExit(exitStatus);
      try {
        await setRemainOnExit(meta.tmuxSession, false, startupConnection);
      } catch (error) {
        return reportUnavailable(errorMessage(error));
      }
      // A process can exit while remain-on-exit is being toggled. Check once more
      // so an inert retained pane cannot be returned as a live worker.
      const exitAfterToggle = await startupState();
      if (exitAfterToggle !== undefined) await reportStartupExit(exitAfterToggle);
    } else {
      // Yield once after opening the gate so an immediate command exit is still
      // inside launch. This is deliberately a one-shot observation, not a
      // lifecycle watcher or retry loop.
      await delay(25);
      const launchExit = await launchExitStatus(meta.tmuxSession, startupConnection);
      if (launchExit !== undefined) {
        if (launchExit === "0") {
          await reportLaunchSuccess(launchExit);
        } else {
          await reportLaunchFailure(launchExit);
        }
      }
      if (!launchExitFinalized) {
        await setRemainOnExit(meta.tmuxSession, false, startupConnection);
        // A zero exit that races this toggle can lose the retained pane before
        // its status is readable; report that unproven outcome as unknown rather
        // than claiming successful completion.
        const exitAfterToggle = await launchExitStatus(meta.tmuxSession, startupConnection);
        if (exitAfterToggle !== undefined) {
          if (exitAfterToggle === "0") {
            await reportLaunchSuccess(exitAfterToggle);
          } else {
            await reportLaunchFailure(exitAfterToggle);
          }
        }
      }
    }
    if (!launchExitFinalized) {
      await appendEvent(meta.name, { type: "create", backend: meta.backend, owner: meta.owner });
    }

    async function launchExitStatus(session: string, launchConnection: ReturnType<typeof socketTmuxConnection>): Promise<string | undefined> {
      const pane = await paneDeadStatus(session, launchConnection);
      if (pane.state === "dead") return pane.exitStatus;
      if (pane.state === "live") return undefined;
      const probe = await probeSession(session, launchConnection);
      if (probe.state === "absent") return "unknown";
      throw new WuxError(unavailableTmuxMessage(launchConnection, probe.detail ?? pane.detail));
    }

    async function reportLaunchSuccess(exitStatus: string): Promise<void> {
      const paneTail = await paneLogTail(paneLog, STARTUP_PANE_TAIL_LINES);
      const probe = await probeSession(meta.tmuxSession, startupConnection);
      if (probe.state === "unavailable") {
        throw new WuxError(unavailableTmuxMessage(startupConnection, probe.detail));
      }
      if (probe.state === "live") {
        try {
          await killSession(meta.tmuxSession, startupConnection);
        } catch (error) {
          const afterKill = await probeSession(meta.tmuxSession, startupConnection);
          if (afterKill.state === "live") throw error;
          if (afterKill.state === "unavailable") {
            throw new WuxError(unavailableTmuxMessage(startupConnection, afterKill.detail));
          }
        }
      }
      const stoppedAt = new Date().toISOString();
      await saveRun({ ...meta, tmuxSocketPath, status: "stopped", stoppedAt, updatedAt: stoppedAt });
      await appendEvent(meta.name, {
        type: "create",
        backend: meta.backend,
        owner: meta.owner,
        result: "exited-during-launch",
        exitStatus,
        paneTail,
      });
      launchExitFinalized = true;
    }

    async function reportLaunchFailure(exitStatus: string): Promise<never> {
      // From here on the pane exit is the primary failure, even if retention or cleanup fails.
      launchFailureReported = true;
      const notes: string[] = [];
      const paneTail = await paneLogTail(paneLog, STARTUP_PANE_TAIL_LINES).catch(noteFailure(notes, "read pane log")) ?? "";
      const timedOut = await exists(`${startupGatePath}.timed-out`).catch(noteFailure(notes, "read timeout marker"));
      const headline = timedOut ? "startup gate timed out before backend launch" : "pane exited";
      const primary = `${headline} (status ${exitStatus}): ${paneTail || "(no pane output captured)"}`;
      await saveRun({ ...meta, tmuxSocketPath, status: "failed", updatedAt: new Date().toISOString() })
        .catch(noteFailure(notes, "save failed metadata"));
      await appendEvent(meta.name, {
        type: "launch-error", backend: meta.backend, owner: meta.owner, exitStatus, paneTail,
        cause: timedOut ? "startup-gate-timeout" : "pane-exit",
      }).catch(noteFailure(notes, "append launch-error"));

      try {
        await killSession(meta.tmuxSession, startupConnection);
      } catch (cleanupError) {
        const after = await probeSession(meta.tmuxSession, startupConnection).catch(noteFailure(notes, "check cleanup"));
        if (after?.state === "live") notes.push(`session is still live: ${errorMessage(cleanupError)}`);
        else if (after?.state !== "absent") notes.push(`cleanup unconfirmed: ${errorMessage(cleanupError)}`);
      }
      throw new WuxError([primary, ...notes].join("; "));
    }
  } catch (error) {
    if (startupExitReported || startupObservationUnavailable || launchFailureReported) throw error;
    if (sessionCreated) {
      // new-session succeeded, so retain launch evidence even if a later setup
      // operation failed before the creating socket could be persisted.
      const notes: string[] = [];
      const retainedConnection = discoveredTmuxSocketPath
        ? socketTmuxConnection(discoveredTmuxSocketPath, { executable: connection.executable, env: tmuxEnv })
        : connection;
      const pane = await paneDeadStatus(meta.tmuxSession, retainedConnection).catch(noteFailure(notes, "read pane status"));
      const exitStatus = pane?.state === "dead" ? pane.exitStatus : "unknown";
      const paneTail = await paneLogTail(join(dir, "pane.log"), STARTUP_PANE_TAIL_LINES).catch(noteFailure(notes, "read pane log")) ?? "";
      const timedOut = await exists(join(dir, "startup-ready.timed-out")).catch(noteFailure(notes, "read timeout marker"));
      let probe = await probeSession(meta.tmuxSession, retainedConnection).catch(noteFailure(notes, "check session"));
      let gone = probe?.state === "absent";
      if (probe?.state === "live") {
        try {
          await killSession(meta.tmuxSession, retainedConnection);
          gone = true;
        } catch (cleanupError) {
          probe = await probeSession(meta.tmuxSession, retainedConnection).catch(noteFailure(notes, "check cleanup"));
          gone = probe?.state === "absent";
          if (!gone) notes.push(`${probe?.state === "live" ? "session is still live" : "cleanup unconfirmed"}: ${errorMessage(cleanupError)}`);
        }
      }
      await saveRun({
        ...meta,
        ...(discoveredTmuxSocketPath !== undefined ? { tmuxSocketPath: discoveredTmuxSocketPath } : {}),
        status: gone ? "failed" : meta.status,
        updatedAt: new Date().toISOString(),
      }).catch(noteFailure(notes, "save retained metadata"));
      await appendEvent(meta.name, {
        type: "launch-error", backend: meta.backend, owner: meta.owner, exitStatus, paneTail,
        cause: timedOut ? "startup-gate-timeout" : exitStatus === "unknown" ? "setup-error" : "pane-exit",
        setupError: errorMessage(error),
      }).catch(noteFailure(notes, "append launch-error"));

      const causes: string[] = [];
      if (exitStatus !== "unknown") causes.push(`pane exited (status ${exitStatus}): ${paneTail || "(no pane output captured)"}`);
      if (timedOut) causes.push(`startup gate timed out before backend launch (status ${exitStatus})`);
      if (causes.length === 0 && notes.length === 0) throw error;
      causes.push(causes.length ? `setup error: ${errorMessage(error)}` : errorMessage(error));
      throw new WuxError([...causes, ...notes].join("; "));
    }
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (rollbackFailure) {
      throw new WuxError(`${errorMessage(error)}; rollback failed: ${errorMessage(rollbackFailure)}`);
    }
    throw error;
  }

  return { name: meta.name, backend: meta.backend, tmuxSession: meta.tmuxSession, cwd: meta.cwd, runDir: dir };
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function isClaudePrintMode(backendArgs: string[]): boolean {
  for (const arg of backendArgs) {
    if (arg === "--") return false;
    if (arg === "--print" || arg === "-p") return true;
  }
  return false;
}

async function paneLogTail(path: string, lines: number): Promise<string> {
  try {
    const raw = await readFile(path, "utf8");
    return raw
      .replace(ANSI_RE, "")
      .replace(/\x1b/g, "")
      .replace(CONTROL_EXCEPT_NEWLINE_RE, "")
      .split("\n")
      .filter((line) => line.length > 0)
      .slice(-lines)
      .join("\n");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function noteFailure(notes: string[], operation: string): (error: unknown) => undefined {
  return (error) => {
    notes.push(`${operation}: ${errorMessage(error)}`);
    return undefined;
  };
}

async function touch(path: string): Promise<void> {
  const handle = await open(path, "a");
  await handle.close();
}

function backendHooks(backend: RunBackend, runName: string, env: NodeJS.ProcessEnv = process.env): { notifyCommand?: string[] } {
  // Grok has no verified per-run hook injection (see backends/grok.ts). Do not
  // mutate global or project Grok config to manufacture one.
  if (backend === "shell" || backend === "grok") return {};
  return { notifyCommand: notifyCommand(runName, env) };
}

function notifyCommand(runName: string, env: NodeJS.ProcessEnv): string[] {
  if (env.WUX_NOTIFY_PATH && env.WUX_NOTIFY_PATH.length > 0) {
    return [resolve(env.WUX_NOTIFY_PATH), runName];
  }

  const sourceHelper = fileURLToPath(new URL("../bin/wux-notify.ts", import.meta.url));
  const entry = process.argv[1] ? resolve(process.argv[1]) : "";
  if (entry.endsWith("src/index.ts")) {
    return [process.execPath, sourceHelper, runName];
  }
  return [process.execPath, "notify", runName];
}
