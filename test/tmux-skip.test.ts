import { expect, test } from "bun:test";
import { join } from "node:path";
import { runProcess } from "../src/runtime/process";
import { tempState } from "./helpers";

test("Bun reports a reason when it skips a test that requires tmux", async () => {
  const temp = await tempState();
  try {
    const target = "persists exact sockets and routes lifecycle commands without ambient tmux state";
    const result = await runProcess([process.execPath, "test", "-t", target, "./test/socket-binding.test.ts"], {
      cwd: join(import.meta.dir, ".."),
      // Bun's agent mode hides skipped test names. Keep the reporter environment isolated.
      env: { PATH: temp.root, FORCE_COLOR: "0" },
      timeoutMs: 30_000,
    });
    const output = result.stdout + result.stderr;
    expect(result.code).toBe(0);
    expect(output).toMatch(/^\s*0 pass$/m);
    expect(output).toMatch(/^\s*[1-9]\d* skip$/m);
    expect(output).toMatch(/tmux not on PATH/i);
  } finally {
    await temp.cleanup();
  }
}, 35_000);
