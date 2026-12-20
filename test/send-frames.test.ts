import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ambientTmuxConnection, capturePane, classifySubmission, type Submission } from "../src/runtime/tmux";

const cases = {
  short: "submitted",
  whole: "submitted",
  "head-lost": "truncated",
  held: "not-submitted",
  redraw: "submitted",
  repeated: "submitted",
} as const;

for (const backend of ["claude", "codex"]) {
  const expectations: Record<string, Submission> = { ...cases };
  if (backend === "codex") expectations["stale-repaint"] = "uncertain";
  for (const [name, expected] of Object.entries(expectations)) {
    test(`captured ${backend} submission: ${name}`, async () => {
      const dir = join(import.meta.dir, "fixtures", "submission", backend, name);
      const read = (file: string) => readFile(join(dir, file + ".txt"), "utf8");
      const capture = (file: string) => capturePane("fixture", 50, ambientTmuxConnection({
        runner: async () => ({ code: 0, stdout: await read(file), stderr: "" }),
      }));
      const [before, after, text] = await Promise.all([capture("before"), capture("after"), read("input")]);
      expect(classifySubmission(before, after, text, backend)).toBe(expected);
    });
  }
}
