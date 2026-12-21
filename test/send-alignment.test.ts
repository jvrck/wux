import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { classifySubmission } from "../src/runtime/tmux";
import { submissionFrames } from "./submission-frames";

const file = (name: string) => readFile(join(import.meta.dir, "fixtures/submission/fix-round-1", name + ".txt"), "utf8");
// capturePane supplies the final 50 rows of tmux's capture.
const pane = (raw: string) => raw.replace(/\n+$/, "").split("\n").slice(-50).join("\n") + "\n";
const ok = "Reply with just OK.";

test("shape 1: newest Codex reply disappears (composed from real rows)", async () => {
  const before = pane(await file("codex-repeated"));
  const rows = before.split("\n");
  const lastOK = rows.lastIndexOf("• OK");
  expect(lastOK).toBeGreaterThan(rows.indexOf("• OK"));
  const after = [...rows.slice(0, lastOK), ...rows.slice(lastOK + 1)].join("\n");
  expect(classifySubmission(before, after, ok, "codex")).toBe("uncertain");
});

test("shape 2: Claude clear moves the old screen into history (composed from real rows)", async () => {
  const before = await file("claude-before-resize");
  const resized = (await file("claude-after-resize")).split("\n");
  const tail = resized.lastIndexOf("❯ " + ok);
  expect(tail).toBeGreaterThan(0);
  const after = before + resized.slice(tail).join("\n");
  expect(classifySubmission(pane(before), pane(after), ok, "claude")).toBe("uncertain");
});

for (const backend of ["claude", "codex"] as const) {
  const marker = backend === "claude" ? "❯" : "›";
  const chrome = backend === "claude" ? "\n────\n❯ \n────" : "\n› \n  ? for shortcuts";
  const history = marker + " First request\n\n• First reply\n";
  const entry = marker + " Second request";
  const text = "Second request";

  test(`${backend}: two added user turns cannot identify one send`, () => {
    const after = history + marker + " Other request\n\n" + entry + chrome;
    expect(classifySubmission(history + chrome, after, text, backend)).toBe("uncertain");
  });
  test(`${backend}: missing composer chrome prevents confirmation`, () => {
    const malformed = "\n" + marker + " ";
    expect(classifySubmission(history + chrome, history + entry + malformed, text, backend)).toBe("uncertain");
  });
  test(`${backend}: one shared nonblank row cannot identify the boundary`, () => {
    const old = "different row\nshared row\n\n";
    const changed = "other row\nshared row\n\n";
    expect(classifySubmission(old + chrome, changed + entry + chrome, text, backend)).toBe("uncertain");
  });
  test(`${backend}: punctuation-only user turn is historical even when the pane footer redraws`, () => {
    const old = history + marker + " !!!" + chrome;
    expect(classifySubmission(old, old + "\n  footer changed", "!!!", backend)).toBe("uncertain");
  });
  const paragraphs = [
    ["A copper bell.\n\nReply with just CHIME.", "submitted"],
    ["A copper bell.", "uncertain"],
    ["A copper bell.\nReply with just CHIME.", "uncertain"],
  ] as const;
  for (const [literal, verdict] of paragraphs) {
    test(`${backend}: a captured multi-paragraph turn compared with ${JSON.stringify(literal)}`, async () => {
      const before = pane(await file(backend + "-paragraph-before"));
      const after = pane(await file(backend + "-paragraph-after"));
      expect(classifySubmission(before, after, literal, backend)).toBe(verdict);
    });
  }
}

test("a missing first line can be a substring of the surviving suffix", async () => {
  const { before, after } = await submissionFrames("claude", "head-lost");
  expect(classifySubmission(before, after, "silver\nA silver card.\nReply with just COPPER.", "claude")).toBe("truncated");
});

test("a hard wrap within a token preserves a complete user turn", () => {
  const history = "❯ Previous\n⏺ Answer\n";
  const chrome = "\n────\n❯ \n────";
  expect(classifySubmission(history + chrome, history + "❯ long/path/seg\n  ment/card\n  label" + chrome,
    "long/path/segment/card label", "claude")).toBe("submitted");
});

test("a wrapped tip disappearing leaves the preceding transcript as the anchor", async () => {
  const { after: busy } = await submissionFrames("claude", "head-lost");
  const start = busy.indexOf("✢ Channeling…");
  expect(start).toBeGreaterThan(0);
  const after = busy.slice(0, start) + "⏺ COPPER\n\n❯ Next turn\n\n────\n❯ \n────";
  expect(classifySubmission(busy, after, "Next turn", "claude")).toBe("submitted");
});

test("first Codex send below an intact captured welcome card", async () => {
  const before = pane(await file("codex-welcome-before"));
  const after = pane(await file("codex-welcome-after"));
  expect(classifySubmission(before, after, "Reply only with CHECK-01.", "codex")).toBe("submitted");
});

test("first Codex send after the animated welcome card changes", async () => {
  const before = pane(await file("codex-animated-before"));
  const after = pane(await file("codex-animated-after"));
  expect(classifySubmission(before, after,
    "Print the numbers 1 to 100, one per line. Finish with COUNTED on a separate line.", "codex")).toBe("uncertain");
});

for (const viewport of ["clear", "grow"] as const) {
  test(`Claude ${viewport} repaints the stale turn without its last status (composed from real rows)`, async () => {
    const rows = (await file("claude-before-resize")).trimEnd().split("\n");
    const turn = rows.lastIndexOf("❯ " + ok);
    const status = rows.findIndex((row, i) => i > turn && row.includes(" · done "));
    expect(status).toBeGreaterThan(turn);
    const before = viewport === "grow" ? rows.slice(turn) : rows;
    // A clear preserves the old composer in history. On growth the older
    // rows above that screen also become visible.
    const repaint = [...rows.slice(turn, status), ...rows.slice(status + 1)];
    expect(classifySubmission(pane(before.join("\n")), pane([...rows, ...repaint].join("\n")), ok, "claude")).toBe("uncertain");
  });
}
