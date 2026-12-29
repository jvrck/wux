import { expect } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runProcess } from "../src/runtime/process";
import { tempState, tmuxTest } from "./helpers";

// Each CLI invocation uses a private server. The suite preload owns its socket.
async function withLaunch(
  realTmux: string,
  intercept: string,
  check: (fixture: {
    launch: (command: string) => ReturnType<typeof runProcess>;
    server: (...args: string[]) => ReturnType<typeof runProcess>;
    cli: (args: string[], overrides?: NodeJS.ProcessEnv) => ReturnType<typeof runProcess>;
    dir: string;
  }) => Promise<void>,
): Promise<void> {
  const temp = await tempState();
  const socket = join(process.env.WUX_TEST_TMUX_ROOT!, `launch-${crypto.randomUUID()}`);
  const server = (...args: string[]) => runProcess([realTmux, "-S", socket, ...args]);
  const dir = join(temp.stateHome, "wux", "runs", "worker");
  const bin = join(temp.root, "bin");
  try {
    expect((await server("-f", "/dev/null", "start-server", ";", "set", "-s", "exit-empty", "off")).code).toBe(0);
    await mkdir(bin);
    await writeFile(join(bin, "tmux"), `#!/bin/sh\n${intercept}\nexec "$REAL_TMUX" "$@"\n`, { mode: 0o755 });
    const env = {
      ...process.env, TMUX: `${socket},0,0`, REAL_TMUX: realTmux, RUN_DIR: dir,
      SHELL: "/bin/sh", XDG_STATE_HOME: temp.stateHome, PATH: `${bin}:${process.env.PATH}`,
    };
    const cli = (args: string[], overrides?: NodeJS.ProcessEnv) => runProcess([
      process.execPath, join(import.meta.dir, "../src/index.ts"), "--local", ...args,
    ], { env: { ...env, ...overrides } });
    const launch = (command: string) => cli([
      "run", "shell",
      "--name", "worker", "--cwd", temp.root, "--", "-c", command,
    ]);
    await check({ launch, server, cli, dir });
  } finally {
    await temp.cleanup();
  }
}

tmuxTest("a cleanup error preserves the recorded nonzero pane exit", async (tmux) => {
  await withLaunch(tmux, `
case " $* " in
  *" kill-session "*)
    cp "$RUN_DIR/events.jsonl" "$RUN_DIR/events-before-kill"
    cp "$RUN_DIR/meta.json" "$RUN_DIR/meta-before-kill"
    echo "cleanup refused" >&2
    exit 71 ;;
esac`, async ({ launch, dir }) => {
    const result = await launch("echo launch-tail; exit 3");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("pane exited (status 3): launch-tail");
    expect(result.stderr).toContain("session is still live");
    expect(JSON.parse(await readFile(join(dir, "meta-before-kill"), "utf8")).status).toBe("failed");
    expect(JSON.parse((await readFile(join(dir, "events-before-kill"), "utf8")).trim())).toMatchObject({
      type: "launch-error", exitStatus: "3", paneTail: "launch-tail", cause: "pane-exit",
    });
  });
});

const waitForDeadPane = `
    i=0
    while [ "$i" -lt 100 ]; do
      if [ "$("$REAL_TMUX" display-message -p -t '=wux_worker:' '#{pane_dead}')" = "1" ]; then
        break
      fi
      i=$((i + 1))
      sleep 0.01
    done
    [ "$i" -lt 100 ] || { echo "fixture timed out waiting for exit" >&2; exit 72; }`;

const failPipeAfterExit = `
case " $* " in
  *" pipe-pane "*)
    "$REAL_TMUX" "$@" || exit 1
    : > "$RUN_DIR/startup-ready"
${waitForDeadPane}
    echo "setup interrupted" >&2
    exit 71 ;;
esac`;

tmuxTest("a setup error reports the observed pane exit first", async (tmux) => {
  await withLaunch(tmux, failPipeAfterExit, async ({ launch, dir }) => {
    const result = await launch("echo setup-tail; exit 2");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^wux: pane exited \(status 2\): setup-tail; setup error: .*setup interrupted/m);
    expect(JSON.parse((await readFile(join(dir, "events.jsonl"), "utf8")).trim())).toMatchObject({
      type: "launch-error", exitStatus: "2", cause: "pane-exit", setupError: expect.stringContaining("setup interrupted"),
    });
  });
});

tmuxTest("a setup error with failed cleanup preserves a still-live run", async (tmux) => {
  await withLaunch(tmux, `
case " $* " in
  *" remain-on-exit off "*|*" -u "*" remain-on-exit "*) echo "restore interrupted" >&2; exit 72 ;;
  *" kill-session "*) echo "cleanup refused" >&2; exit 71 ;;
esac`, async ({ launch, server, dir }) => {
    const result = await launch("read line");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("restore interrupted");
    expect((await server("has-session", "-t", "=wux_worker")).code).toBe(0);
    expect(JSON.parse(await readFile(join(dir, "meta.json"), "utf8")).status).toBe("running");
    expect(result.stderr).toContain("session is still live");
  });
});

tmuxTest("a shell inherits remain-on-exit after launch", async (tmux) => {
  await withLaunch(tmux, "", async ({ launch, server }) => {
    expect((await server("set", "-g", "remain-on-exit", "on")).code).toBe(0);
    expect((await launch("read line; exit 0")).code).toBe(0);
    expect((await server("send-keys", "-t", "=wux_worker:", "Enter")).code).toBe(0);
    const deadline = Date.now() + 2000;
    let pane;
    do {
      pane = await server("display-message", "-p", "-t", "=wux_worker:", "#{pane_dead}:#{pane_dead_status}");
      if (pane.stdout.trim() !== "0:") break;
      await Bun.sleep(10);
    } while (Date.now() < deadline);
    expect(pane.stdout.trim()).toBe("1:0");
  });
});

tmuxTest("an unobserved exit after the retention toggle follows normal lifecycle", async (tmux) => {
  await withLaunch(tmux, `
case " $* " in
  *" remain-on-exit off "*|*" -u "*" remain-on-exit "*)
    "$REAL_TMUX" "$@" || exit 1
    "$REAL_TMUX" send-keys -t '=wux_worker:' Enter || exit 1
    i=0
    while "$REAL_TMUX" has-session -t '=wux_worker' 2>/dev/null; do
      i=$((i + 1))
      [ "$i" -lt 100 ] || { echo "fixture timed out waiting for exit" >&2; exit 72; }
      sleep 0.01
    done
    exit 0 ;;
  *" display-message "*"#{pane_dead}:#{pane_dead_status}"*)
    # Some tmux versions return a successful empty format for an absent target.
    "$REAL_TMUX" has-session -t '=wux_worker' 2>/dev/null || { echo "target pane is gone" >&2; exit 1; } ;;
esac`, async ({ launch, dir }) => {
    const result = await launch("read line; exit 0");
    expect(result.code).toBe(0);
    expect(JSON.parse(await readFile(join(dir, "meta.json"), "utf8")).status).toBe("running");
    const events = await readFile(join(dir, "events.jsonl"), "utf8");
    expect(events).toContain('"type":"create"');
    expect(events).not.toContain("launch-error");
  });
});

for (const [signal, status] of [["TERM", "signal 15"], ["KILL", "signal 9"], ["TERM", "unknown"]]) {
  tmuxTest(`a dead launch pane reports ${status} and is reaped`, async (tmux) => {
    // Simulate tmux versions without pane_dead_signal by masking that field only.
    const intercept = status === "unknown" ? `
case " $* " in
  *" display-message "*"#{pane_dead}:"*)
    "$REAL_TMUX" "$@" | cut -d: -f1-2
    exit $? ;;
esac` : "";
    await withLaunch(tmux, intercept, async ({ launch, server, dir }) => {
      const result = await launch(`kill -${signal} $$`);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`pane exited (status ${status})`);
      expect(JSON.parse(await readFile(join(dir, "meta.json"), "utf8")).status).toBe("failed");
      expect(JSON.parse((await readFile(join(dir, "events.jsonl"), "utf8")).trim())).toMatchObject({
        type: "launch-error", cause: "pane-exit", exitStatus: status,
      });
      expect((await server("has-session", "-t", "=wux_worker")).code).not.toBe(0);
    });
  });
}

for (const code of [0, 3]) {
  tmuxTest(`an exit ${code} before the retention restore is recorded and reaped`, async (tmux) => {
    await withLaunch(tmux, `
case " $* " in
  *" -u "*" remain-on-exit "*)
    "$REAL_TMUX" send-keys -t '=wux_worker:' Enter || exit 1
${waitForDeadPane} ;;
esac`, async ({ launch, server, dir }) => {
      const result = await launch(`read line; exit ${code}`);
      expect(result.code).toBe(code === 0 ? 0 : 1);
      expect(JSON.parse(await readFile(join(dir, "meta.json"), "utf8")).status).toBe(code === 0 ? "stopped" : "failed");
      expect(JSON.parse((await readFile(join(dir, "events.jsonl"), "utf8")).trim())).toMatchObject(
        code === 0 ? { type: "create", result: "exited-during-launch", exitStatus: "0" }
          : { type: "launch-error", cause: "pane-exit", exitStatus: "3" },
      );
      expect((await server("has-session", "-t", "=wux_worker")).code).not.toBe(0);
    });
  });
}

tmuxTest("a setup failure saves a dead pane before refused cleanup and permits later pruning", async (tmux) => {
  await withLaunch(tmux, `${failPipeAfterExit}
case " $* " in
  *" kill-session "*)
    cp "$RUN_DIR/meta.json" "$RUN_DIR/meta-before-kill"
    cp "$RUN_DIR/events.jsonl" "$RUN_DIR/events-before-kill"
    echo "cleanup refused" >&2
    exit 71 ;;
esac`, async ({ launch, server, cli, dir }) => {
    const result = await launch("echo setup-tail; exit 2");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("pane exited (status 2): setup-tail");
    expect(result.stderr).toContain("cleanup refused");
    expect(JSON.parse(await readFile(join(dir, "meta.json"), "utf8")).status).toBe("failed");
    expect(JSON.parse(await readFile(join(dir, "meta-before-kill"), "utf8")).status).toBe("failed");
    expect(JSON.parse((await readFile(join(dir, "events-before-kill"), "utf8")).trim())).toMatchObject({
      type: "launch-error", cause: "pane-exit", exitStatus: "2", paneTail: "setup-tail",
    });
    expect((await server("kill-session", "-t", "=wux_worker")).code).toBe(0);
    expect((await cli(["prune", "--older-than", "0"])).code).toBe(0);
    await expect(readFile(join(dir, "meta.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

tmuxTest("a setup failure after exit zero leads with the setup diagnostic", async (tmux) => {
  await withLaunch(tmux, failPipeAfterExit, async ({ launch, dir }) => {
    const result = await launch("exit 0");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^wux: failed to start pane logging: setup interrupted; pane exited \(status 0\)/m);
    expect(JSON.parse((await readFile(join(dir, "events.jsonl"), "utf8")).trim())).toMatchObject({
      type: "launch-error", cause: "setup-error", exitStatus: "0",
    });
  });
});

tmuxTest("failed socket discovery keeps a same-named ambient decoy out of status and prune", async (tmux) => {
  await withLaunch(tmux, `
case " $* " in
  *" display-message "*"#{socket_path}"*) echo "discovery interrupted" >&2; exit 71 ;;
esac`, async ({ launch, cli, dir }) => {
    expect((await launch("read line")).stderr).toContain("discovery interrupted");
    const socket = join(process.env.WUX_TEST_TMUX_ROOT!, `decoy-${crypto.randomUUID()}`);
    const decoy = (...args: string[]) => runProcess([tmux, "-S", socket, ...args]);
    expect((await decoy("-f", "/dev/null", "new-session", "-d", "-s", "wux_worker", "sh")).code).toBe(0);
    const ambient = { TMUX: `${socket},0,0` };
    const status = await cli(["status", "--json"], ambient);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)[0]).toMatchObject({ derivedStatus: "failed", liveness: "absent" });
    const pruned = await cli(["prune", "--older-than", "0"], ambient);
    expect(pruned.code).toBe(0);
    expect(pruned.stdout).toContain("worker");
    await expect(readFile(join(dir, "meta.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await decoy("has-session", "-t", "=wux_worker")).code).toBe(0);
  });
});

tmuxTest("failed socket discovery with no creation reply leaves server identity unknown", async (tmux) => {
  await withLaunch(tmux, `
case " $* " in
  *" new-session "*) exec "$REAL_TMUX" "$@" >/dev/null ;;
  *" display-message "*"#{socket_path}"*) exit 71 ;;
esac`, async ({ launch, cli, dir }) => {
    expect((await launch("read line")).code).toBe(1);
    expect(JSON.parse((await cli(["status", "--json"])).stdout)[0]).toMatchObject({
      liveness: "unavailable", derivedStatus: "unknown",
    });
    expect((await cli(["status"])).stdout).toContain("unknown");
    expect((await cli(["prune", "--older-than", "0"])).code).toBe(0);
    expect(JSON.parse(await readFile(join(dir, "meta.json"), "utf8")).tmuxSocketUnknown).toBe(true);
  });
});
