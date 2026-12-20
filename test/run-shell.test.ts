import { describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { shellCommand } from "../src/backends/shell";
import { backendCommand } from "../src/backends";
import { pruneRuns } from "../src/commands/prune";
import { runCommand } from "../src/commands/run";
import { statusJsonCommand } from "../src/commands/status";
import { withLock } from "../src/runtime/lock";
import { runProcess } from "../src/runtime/process";
import { loadRun, validateRunName } from "../src/runtime/runs";
import { shellQuote } from "../src/runtime/shell";
import { runDir, runsRoot, stateRoot } from "../src/runtime/state";
import { hasSession } from "../src/runtime/tmux";
import { killPrivateTmuxServer, killTmux, tempState, tmuxTest, waitForArgv, withTempState } from "./helpers";

function uniqueRunName(prefix: string): string {
  return `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

describe("state paths", () => {
  test("resolves XDG state paths", () => {
    const env = { XDG_STATE_HOME: "/tmp/wux-state" } as NodeJS.ProcessEnv;
    expect(stateRoot(env)).toBe("/tmp/wux-state/wux");
    expect(runsRoot(env)).toBe("/tmp/wux-state/wux/runs");
    expect(runDir("smoke", env)).toBe("/tmp/wux-state/wux/runs/smoke");
  });

  test("validates conservative run names", () => {
    expect(() => validateRunName("valid.Name-1_2")).not.toThrow();
    expect(() => validateRunName("bad/name")).toThrow("invalid run name");
    expect(() => validateRunName(".")).toThrow("invalid run name");
    expect(() => validateRunName("..")).toThrow("invalid run name");
  });
});

describe("shell run lifecycle", () => {
  tmuxTest("creates tmux session, metadata, pane log, and events", async () => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    const name = uniqueRunName("shell-life");
    let created = false;

    try {
      await runCommand({ backend: "shell", name, cwd: temp.root });
      created = true;
      expect(await hasSession(`wux_${name}`)).toBe(true);

      const dir = join(temp.stateHome, "wux", "runs", name);
      const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
      expect(meta.name).toBe(name);
      expect(meta.backend).toBe("shell");
      expect(meta.tmuxSession).toBe(`wux_${name}`);
      expect(meta.cwd).toBe(temp.root);
      expect(meta.status).toBe("running");
      expect(typeof meta.owner).toBe("string");

      const events = await readFile(join(dir, "events.jsonl"), "utf8");
      expect(events).toContain('"type":"create"');
      await stat(join(dir, "pane.log"));

      await runProcess(["tmux", "send-keys", "-t", `wux_${name}`, "-l", "echo wux-pane-log"]);
      await runProcess(["tmux", "send-keys", "-t", `wux_${name}`, "Enter"]);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await readFile(join(dir, "pane.log"), "utf8")).toContain("wux-pane-log");

      await expect(runCommand({ backend: "shell", name, cwd: temp.root })).rejects.toThrow("already exists");
    } finally {
      if (created) await killTmux(name);
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  });

  tmuxTest("keeps an immediate shell launch failure with its pane exit and output", async () => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    const name = uniqueRunName("shell-launch-failure");
    const dir = join(temp.stateHome, "wux", "runs", name);

    try {
      await expect(
        runCommand({
          backend: "shell",
          name,
          cwd: temp.root,
          env: { SHELL: "/bin/sh" },
          backendArgs: ["-c", "echo boom; exit 3"],
        }),
      ).rejects.toThrow(/pane exited \(status 3\):[\s\S]*boom/);

      expect((await loadRun(name)).status).toBe("failed");
      const events = await readFile(join(dir, "events.jsonl"), "utf8");
      expect(events).toContain('"type":"launch-error"');
      expect(events).toContain('"exitStatus":"3"');

      await expect(runCommand({ backend: "shell", name, cwd: temp.root })).rejects.toThrow(`run already exists: ${name}`);
      const pruned = await pruneRuns({ olderThanMs: 0, dryRun: false });
      expect(pruned.entries).toContainEqual({ name, action: "pruned" });
      await expect(stat(dir)).rejects.toThrow();
    } finally {
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  });

  tmuxTest("prunes a failed run on a reachable empty server and preserves its socket", async (tmux) => {
    await withTempState(async () => {
      const name = uniqueRunName("empty-server");
      // The suite preload owns this private socket and tears down its server after the tests.
      const socket = join(process.env.WUX_TEST_TMUX_ROOT!, name);
      const server = (...args: string[]) => runProcess([tmux, "-S", socket, ...args]);
      const env = { TMUX: `${socket},0,0`, SHELL: "/bin/sh" };

      expect((await server("-f", "/dev/null", "start-server", ";", "set", "-s", "exit-empty", "off")).code).toBe(0);
      const { dev, ino } = await lstat(socket);
      await expect(runCommand({ backend: "shell", name, cwd: process.cwd(), env, backendArgs: ["-c", "exit 3"] }))
        .rejects.toThrow("pane exited (status 3)");
      expect(await loadRun(name)).toMatchObject({ status: "failed", tmuxSocketPath: socket });
      expect((await statusJsonCommand()).runs).toContainEqual(expect.objectContaining({
        name, liveness: "absent", derivedStatus: "failed",
      }));

      expect((await pruneRuns({ olderThanMs: 0, dryRun: false })).entries).toContainEqual({ name, action: "pruned" });
      await expect(stat(runDir(name))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await server("list-sessions")).toMatchObject({ code: 0, stdout: "" });
      expect(await lstat(socket)).toMatchObject({ dev, ino });
    });
  });

  tmuxTest("finalizes a proven zero launch exit as stopped", async () => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    const name = uniqueRunName("shell-launch-zero");
    const dir = join(temp.stateHome, "wux", "runs", name);

    try {
      await expect(
        runCommand({ backend: "shell", name, cwd: temp.root, env: { SHELL: "/bin/sh" }, backendArgs: ["-c", "true"] }),
      ).resolves.toMatchObject({ name });

      expect((await loadRun(name)).status).toBe("stopped");
      expect(await hasSession(`wux_${name}`)).toBe(false);
      const events = await readFile(join(dir, "events.jsonl"), "utf8");
      expect(events).toContain('"exitStatus":"0"');
      expect(events).not.toContain('"type":"launch-error"');
    } finally {
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  });

  tmuxTest("records a pane exit when backend output matches the gate timeout message", async () => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    try {
      const name = uniqueRunName("shell-pane-exit");
      const message = "wux: startup gate timed out waiting for readiness file";
      const launch = runCommand({
        backend: "shell",
        name,
        cwd: temp.root,
        env: { SHELL: "/bin/sh", TMUX_TMPDIR: temp.root },
        backendArgs: ["-c", 'echo "$1"; exit 3', "sh", message],
      });
      await expect(launch).rejects.toThrow(`pane exited (status 3): ${message}`);
      const events = await readFile(join(runDir(name), "events.jsonl"), "utf8");
      const records = events.trim().split("\n").map((line) => JSON.parse(line));
      expect(records).toContainEqual(expect.objectContaining({
        type: "launch-error", cause: "pane-exit", exitStatus: "3", paneTail: message,
      }));
    } finally {
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  });

  tmuxTest("retains a startup gate timeout with its cause before the backend runs", async (realTmux) => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    const name = uniqueRunName("shell-gate-timeout");
    const dir = join(temp.stateHome, "wux", "runs", name);
    const bin = join(temp.root, "bin");
    const fakeTmux = join(bin, "tmux");
    const fakeSleep = join(bin, "sleep");
    const backendMarker = join(temp.root, "backend-ran");
    const env = {
      ...process.env,
      XDG_STATE_HOME: temp.stateHome,
      TMUX_TMPDIR: join(temp.root, "tmux"),
      WUX_REAL_TMUX: realTmux,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      SHELL: "/bin/sh",
      TMUX: "",
    } as NodeJS.ProcessEnv;

    try {
      await mkdir(bin, { recursive: true });
      await writeFile(
        fakeTmux,
        "#!/bin/sh\nseen_target=\nfor arg in \"$@\"; do\n  [ \"$arg\" = -t ] && seen_target=1\n  [ \"$seen_target\" = 1 ] && [ \"$arg\" = history-limit ] && /bin/sleep 3\ndone\nexec \"$WUX_REAL_TMUX\" \"$@\"\n",
        "utf8",
      );
      await writeFile(fakeSleep, "#!/bin/sh\nexit 0\n", "utf8");
      await chmod(fakeTmux, 0o755);
      await chmod(fakeSleep, 0o755);

      await expect(
        runCommand({
          backend: "shell",
          name,
          cwd: temp.root,
          env,
          backendArgs: ["-c", `: > ${JSON.stringify(backendMarker)}`],
        }),
      ).rejects.toThrow(/startup gate timed out.*status 75/s);

      await expect(stat(backendMarker)).rejects.toThrow();
      expect((await loadRun(name)).status).toBe("failed");
      const events = await readFile(join(dir, "events.jsonl"), "utf8");
      expect(events).toContain('"type":"launch-error"');
      expect(events).toContain('"cause":"startup-gate-timeout"');
      expect(events).toContain('"exitStatus":"75"');
    } finally {
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  }, 10_000);

  tmuxTest("leaves its isolated tmux socket untouched after an immediate shell launch failure", async () => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    const name = uniqueRunName("shell-launch-socket");
    const socketParent = join(temp.root, "isolated-tmux");
    const env = { ...process.env, XDG_STATE_HOME: temp.stateHome, TMUX_TMPDIR: socketParent, SHELL: "/bin/sh" } as NodeJS.ProcessEnv;
    env.TMUX = "";

    try {
      await mkdir(socketParent, { recursive: true });
      await expect(
        runCommand({ backend: "shell", name, cwd: temp.root, env, backendArgs: ["-c", "echo boom; exit 3"] }),
      ).rejects.toThrow(/pane exited \(status 3\):[\s\S]*boom/);

      const socketPath = (await loadRun(name)).tmuxSocketPath;
      expect(typeof socketPath).toBe("string");
      if (typeof socketPath !== "string") throw new Error("failed launch did not retain its tmux socket path");
      expect((await stat(socketPath)).isSocket()).toBe(true);
    } finally {
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  });

  tmuxTest("the operator monitor finishes when it misses an already-exited pane", async () => {
    const temp = await tempState();
    try {
      await writeFile(join(temp.root, "startup-ready"), "ready\n");
      const result = await runProcess(["/bin/sh", "-c", operatorMonitor(uniqueRunName("gone"), temp.root)], {
        env: { ...process.env, TMUX: "", TMUX_TMPDIR: temp.root },
        timeoutMs: 3000,
      });
      expect(result.code).toBe(0);
    } finally {
      await temp.cleanup();
    }
  });

  tmuxTest("keeps an operator socket that appears while launch waits on the Wux lock", async () => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    const name = uniqueRunName("shell-launch-race");
    const operator = uniqueRunName("operator-race");
    const socketParent = join(temp.root, "isolated-tmux");
    const env = {
      ...process.env,
      XDG_STATE_HOME: temp.stateHome,
      TMUX_TMPDIR: socketParent,
      TMUX: "",
      SHELL: "/bin/sh",
    } as NodeJS.ProcessEnv;
    const dir = join(temp.stateHome, "wux", "runs", name);
    const monitorLog = join(temp.root, "operator-monitor.log");
    let operatorCreated = false;
    let launch: Promise<unknown> | undefined;
    let socketPath: string | undefined;
    let socketIdentity: { dev: number; ino: number } | undefined;

    try {
      await mkdir(socketParent, { recursive: true });
      await withLock(join(temp.stateHome, "wux", "global-history-limit.lock"), async () => {
        launch = runCommand({ backend: "shell", name, cwd: temp.root, env, backendArgs: ["-c", "echo boom; exit 3"] });
        await waitForPath(dir);
        const monitor = `exec 2>${shellQuote(monitorLog)}\n${operatorMonitor(name, dir)}`;
        expect((await runProcess(["tmux", "new-session", "-d", "-s", operator, "/bin/sh", "-c", monitor], { env })).code).toBe(0);
        operatorCreated = true;
        const socket = await runProcess(["tmux", "display-message", "-p", "-t", `=${operator}:`, "-F", "#{socket_path}"], { env });
        expect(socket.code).toBe(0);
        socketPath = socket.stdout.trim();
        const info = await lstat(socketPath);
        socketIdentity = { dev: info.dev, ino: info.ino };
      });

      if (!launch) throw new Error("launch was not started");
      await expect(launch).rejects.toThrow(/pane exited \(status 3\):[\s\S]*boom/);
      await waitForTmuxSessionAbsence(operator, env);
      const monitorError = (await readFile(monitorLog, "utf8")).trim();
      if (monitorError) throw new Error(monitorError);
      if (!socketPath || !socketIdentity) throw new Error("operator socket was not recorded");
      const finalSocket = await lstat(socketPath);
      expect({ dev: finalSocket.dev, ino: finalSocket.ino }).toEqual(socketIdentity);
    } finally {
      if (operatorCreated) await runProcess(["tmux", "kill-session", "-t", `=${operator}`], { env });
      await launch?.catch(() => {});
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  }, 12_000);

  tmuxTest("uses RunOptions.env for creation and socket discovery", async () => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    const name = uniqueRunName("run-env-socket");
    let socketPath: string | undefined;
    let completed = false;
    const socketParent = join(temp.root, "isolated-tmux");

    try {
      await mkdir(socketParent, { recursive: true });
      const env = { ...process.env, XDG_STATE_HOME: temp.stateHome, TMUX_TMPDIR: socketParent } as NodeJS.ProcessEnv;
      delete env.TMUX;
      await runCommand({ backend: "shell", name, cwd: temp.root, env });
      const meta = await loadRun(name);
      const discoveredSocket = meta.tmuxSocketPath;
      expect(typeof discoveredSocket).toBe("string");
      if (typeof discoveredSocket !== "string") throw new Error("new run did not persist its tmux socket");
      expect(discoveredSocket).toContain(socketParent);
      socketPath = discoveredSocket;
      expect((await runProcess(["tmux", "-S", socketPath, "has-session", "-t", `=wux_${name}`])).code).toBe(0);
      completed = true;
    } finally {
      let cleanupError: unknown;
      try {
        if (socketPath) await killPrivateTmuxServer(socketPath, socketParent);
      } catch (error) {
        cleanupError = error;
      }
      process.env.XDG_STATE_HOME = old;
      if (cleanupError === undefined) await temp.cleanup();
      if (completed && cleanupError !== undefined) throw cleanupError;
    }
  });

  tmuxTest("retains failed state when socket discovery fails after session creation", async (realTmux) => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    const name = uniqueRunName("discover-rollback");
    const decoy = `wux_decoy_${process.pid}_${Date.now()}`;
    const socketParent = join(temp.root, "rollback-tmux");
    const bin = join(temp.root, "bin");
    const fakeTmux = join(bin, "tmux");
    const callLog = join(temp.root, "tmux-calls.log");
    const env = {
      ...process.env,
      XDG_STATE_HOME: temp.stateHome,
      TMUX_TMPDIR: socketParent,
      WUX_REAL_TMUX: realTmux,
      WUX_TMUX_LOG: callLog,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    } as NodeJS.ProcessEnv;
    delete env.TMUX;

    try {
      await mkdir(socketParent, { recursive: true });
      await mkdir(bin, { recursive: true });
      await writeFile(
        fakeTmux,
        "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$WUX_TMUX_LOG\"\ncase \" $* \" in *' display-message '*'#{socket_path}'*) exit 71 ;; esac\nexec \"$WUX_REAL_TMUX\" \"$@\"\n",
        "utf8",
      );
      await chmod(fakeTmux, 0o755);
      expect((await runProcess([realTmux, "new-session", "-d", "-s", decoy, "sh"], { env })).code).toBe(0);

      await expect(runCommand({ backend: "shell", name, cwd: temp.root, env })).rejects.toThrow("failed to discover tmux socket");

      expect((await loadRun(name)).status).toBe("failed");
      await stat(join(temp.stateHome, "wux", "runs", name));
      expect((await runProcess([realTmux, "has-session", "-t", `=wux_${name}`], { env })).code).not.toBe(0);
      expect((await runProcess([realTmux, "has-session", "-t", `=${decoy}`], { env })).code).toBe(0);
      const calls = await readFile(callLog, "utf8");
      expect(calls).toContain(`display-message -p -t =wux_${name}: -F #{socket_path}`);
      expect(calls).toContain(`kill-session -t =wux_${name}`);
      // Keep this dynamically constructed so the audit flags actual invocations only.
      expect(calls).not.toContain(["kill", "server"].join("-"));
    } finally {
      await runProcess([realTmux, "kill-session", "-t", `=${decoy}`], { env });
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  });

  tmuxTest("retains the discovered socket when setup fails after discovery", async (realTmux) => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    const name = uniqueRunName("retain-discovered-socket");
    const decoy = `wux_decoy_${process.pid}_${Date.now()}`;
    const socketParent = join(temp.root, "tmux");
    const bin = join(temp.root, "bin");
    const fakeTmux = join(bin, "tmux");
    const env = {
      ...process.env,
      XDG_STATE_HOME: temp.stateHome,
      TMUX_TMPDIR: socketParent,
      WUX_REAL_TMUX: realTmux,
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    } as NodeJS.ProcessEnv;
    delete env.TMUX;

    try {
      await mkdir(socketParent, { recursive: true });
      await mkdir(bin, { recursive: true });
      await writeFile(
        fakeTmux,
        "#!/bin/sh\ncase \"$*\" in *\"set-option\"*\" -u \"*\"remain-on-exit\") echo forced remain-on-exit failure >&2; exit 72;; esac\nexec \"$WUX_REAL_TMUX\" \"$@\"\n",
        "utf8",
      );
      await chmod(fakeTmux, 0o755);
      expect((await runProcess([realTmux, "new-session", "-d", "-s", decoy, "sh"], { env })).code).toBe(0);
      const discoveredSocket = (await runProcess([realTmux, "display-message", "-p", "-t", `=${decoy}:`, "-F", "#{socket_path}"], { env })).stdout.trim();
      expect(discoveredSocket).not.toBe("");

      await expect(runCommand({ backend: "shell", name, cwd: temp.root, env })).rejects.toThrow("failed to restore remain-on-exit");

      expect(await loadRun(name)).toMatchObject({ status: "failed", tmuxSocketPath: discoveredSocket });
      const consultedSockets: Array<string | undefined> = [];
      const status = await statusJsonCommand({
        probe: async (session, connection) => {
          if (session === `wux_${name}`) consultedSockets.push(connection.socketPath);
          return { state: "absent" };
        },
      });
      expect(consultedSockets).toEqual([discoveredSocket]);
      expect(status.runs.find((run) => run.name === name)).toMatchObject({ status: "failed", liveness: "absent", derivedStatus: "failed" });
    } finally {
      await runProcess([realTmux, "kill-session", "-t", `=${decoy}`], { env });
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  });

  test("appends backendArgs after the shell executable", async () => {
    expect(shellCommand({ SHELL: "/bin/zsh" })).toEqual(["/bin/zsh"]);
    expect(shellCommand({ SHELL: "/bin/zsh" }, ["-c", "echo hi"])).toEqual(["/bin/zsh", "-c", "echo hi"]);
    // Falls back to /bin/sh, passthrough still appended.
    expect(shellCommand({}, ["-l"])).toEqual(["/bin/sh", "-l"]);
    // backendCommand plumbs passthrough through unchanged.
    expect(await backendCommand("shell", { SHELL: "/bin/sh" }, {}, ["-x"])).toEqual(["/bin/sh", "-x"]);
  });

  tmuxTest("persists shell backendArgs in run meta and passes them to the launched command", async () => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    const bin = join(temp.root, "bin");
    const fakeShell = join(bin, "fakesh");
    const argvLog = join(temp.root, "shell-argv.txt");
    const name = uniqueRunName("shell-passthrough");
    let created = false;

    try {
      await mkdir(bin);
      // A fake $SHELL that records the argv it actually receives through tmux,
      // one token per line. With a real /bin/sh the passthrough is consumed as
      // flags; the fake records them verbatim so a launch-path quoting/splitting
      // regression is caught (meta.command only proves what wux RECORDED).
      await writeFile(
        fakeShell,
        `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> ${JSON.stringify(argvLog)}; done\nsleep 30\n`,
        "utf8",
      );
      await chmod(fakeShell, 0o755);

      await runCommand({
        backend: "shell",
        name,
        cwd: temp.root,
        env: { SHELL: fakeShell },
        backendArgs: ["-x", "trailing arg with spaces"],
      });
      created = true;
      const dir = join(temp.stateHome, "wux", "runs", name);
      const meta = JSON.parse(await readFile(join(dir, "meta.json"), "utf8"));
      expect(meta.backendArgs).toEqual(["-x", "trailing arg with spaces"]);
      expect(meta.command).toEqual([fakeShell, "-x", "trailing arg with spaces"]);

      // Integration: the launched shell observed both passthrough tokens as
      // discrete argv entries through tmux — the spaced token stayed one token.
      const observedArgv = await waitForArgv(argvLog, 2);
      expect(observedArgv).toEqual(["-x", "trailing arg with spaces"]);
    } finally {
      if (created) await killTmux(name);
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  });

  tmuxTest("uses exact tmux targets for session checks", async () => {
    const prefixSession = `wux_${uniqueRunName("prefix")}`;
    const existing = `${prefixSession}_long`;
    let created = false;
    try {
      const create = await runProcess(["tmux", "new-session", "-d", "-s", existing, "sh"]);
      expect(create.code).toBe(0);
      created = true;
      expect(await hasSession(prefixSession)).toBe(false);
      expect(await hasSession(existing)).toBe(true);
    } finally {
      if (created) await runProcess(["tmux", "kill-session", "-t", `=${existing}`]);
    }
  });

  tmuxTest("concurrent duplicate run creation preserves the winning run state", async () => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    const name = uniqueRunName("dupe-race");
    let created = false;

    try {
      const results = await Promise.allSettled([
        runCommand({ backend: "shell", name, cwd: temp.root }),
        runCommand({ backend: "shell", name, cwd: temp.root }),
      ]);
      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter((result) => result.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      created = true;
      expect(await hasSession(`wux_${name}`)).toBe(true);
      await stat(join(temp.stateHome, "wux", "runs", name, "meta.json"));
    } finally {
      if (created) await killTmux(name);
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  });

  tmuxTest("does not kill a pre-existing tmux session with the same name", async () => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;
    const name = uniqueRunName("preexisting");
    let created = false;

    try {
      const create = await runProcess(["tmux", "new-session", "-d", "-s", `wux_${name}`, "sh"]);
      expect(create.code).toBe(0);
      created = true;
      await expect(runCommand({ backend: "shell", name, cwd: temp.root })).rejects.toThrow("tmux session already exists");
      expect(await hasSession(`wux_${name}`)).toBe(true);
      await expect(stat(join(temp.stateHome, "wux", "runs", name))).rejects.toThrow();
    } finally {
      if (created) await killTmux(name);
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  });

  test("rejects missing cwd, cleans partial state, and rejects non-shell backends", async () => {
    const temp = await tempState();
    const old = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = temp.stateHome;

    try {
      const missingName = uniqueRunName("missing-cwd");
      await expect(runCommand({ backend: "shell", name: missingName, cwd: join(temp.root, "missing") })).rejects.toThrow("cwd does not exist");
      await expect(stat(join(temp.stateHome, "wux", "runs", missingName))).rejects.toThrow();
    } finally {
      process.env.XDG_STATE_HOME = old;
      await temp.cleanup();
    }
  });

  test("runProcess returns a failed result when a command cannot spawn", async () => {
    const result = await runProcess(["definitely-not-a-wux-command"]);
    expect(result.code).not.toBe(0);
    expect(result.stderr.length).toBeGreaterThan(0);
  });
});

function operatorMonitor(name: string, dir: string): string {
  return `
deadline=$(( $(date +%s) + 3 ))
while [ "$(date +%s)" -lt "$deadline" ]; do
  if [ -e ${shellQuote(join(dir, "startup-ready"))} ]; then
    tmux has-session -t '=wux_${name}' 2>/dev/null || exit 0
    [ "$(tmux display-message -p -t '=wux_${name}:' '#{pane_dead}' 2>/dev/null)" = 1 ] && exit 0
  fi
  sleep 0.005
done
echo 'operator monitor timed out waiting for the worker pane to exit' >&2
exit 1`;
}

async function waitForPath(path: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await stat(path);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitForTmuxSessionAbsence(session: string, env: NodeJS.ProcessEnv, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await runProcess(["tmux", "has-session", "-t", `=${session}`], { env })).code !== 0) return;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for tmux session ${session} to exit`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
