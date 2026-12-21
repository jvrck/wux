import { expect, test } from "bun:test";
import { classifySubmission, type Submission } from "../src/runtime/tmux";
import { submissionFrames } from "./submission-frames";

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
  if (backend === "claude") expectations["head-only"] = "uncertain";
  if (backend === "codex") {
    expectations["stale-repaint"] = "uncertain";
    expectations["stale-head-tail"] = "truncated";
  }
  for (const [name, expected] of Object.entries(expectations)) {
    test(`captured ${backend} submission: ${name}`, async () => {
      const { before, after, text } = await submissionFrames(backend, name);
      expect(classifySubmission(before, after, text, backend)).toBe(expected);
    });
  }
}
