import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { classifySubmission } from "../src/runtime/tmux";
import { submissionFrames } from "./submission-frames";

const file = (name: string) => readFile(join(import.meta.dir, "fixtures/submission/alignment", name + ".txt"), "utf8");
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
  const rule = "─".repeat(15);
  const chrome = "\n" + rule + "\n❯ \n" + rule;
  expect(classifySubmission(history + chrome, history + "❯ long/path/seg\n  ment/card label" + chrome,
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

const claudeChrome = "\n" + "─".repeat(24) + "\n❯ \n" + "─".repeat(24);
const codexChrome = "\n\n› Ask Codex to do anything\n\n  ? for shortcuts";
const history = "❯ Previous request\n⏺ Previous answer\n";

test("a duplicated baseline block cannot identify the later turn", () => {
  expect(classifySubmission(history + history + claudeChrome, history + "❯ Hello" + claudeChrome,
    "Hello", "claude")).toBe("uncertain");
});

test("the first of two new turns cannot confirm the send", () => {
  expect(classifySubmission(history + claudeChrome, history + "❯ Hello\n⏺ OK\n❯ Another" + claudeChrome,
    "Hello", "claude")).toBe("uncertain");
});

for (const [name, prefix, card] of [
  ["content above the card", "Old viewport\n", "  >_ OpenAI Codex (v0.179.0)\n     /tmp/sample"],
  ["lone banner", "", "  >_ OpenAI Codex (v0.179.0)"],
  ["boxed card missing its bottom border", "", "╭────────────────────────────╮\n│ >_ OpenAI Codex (v0.179.0) │\n│ directory: /tmp/sample     │"],
  ["card with older content beneath it", "", "  >_ OpenAI Codex (v0.179.0)\n     /tmp/sample\n• Prior answer"],
]) {
  test(`no first-send credit for ${name}`, () => {
    const before = prefix + card;
    expect(classifySubmission(before + codexChrome, before + "\n› Hello" + codexChrome, "Hello", "codex")).toBe("uncertain");
  });
}

test("a second welcome card after the echoed turn is late history (composed from real rows)", async () => {
  const before = (await file("codex-welcome-before")).split("\n");
  const after = (await file("codex-welcome-after")).split("\n");
  const composer = after.findIndex((row) => row.startsWith("› Ask Codex"));
  const card = before.slice(0, before.findIndex((row) => row.startsWith("› ")));
  expect(composer).toBeGreaterThan(0);
  expect(classifySubmission(pane(before.join("\n")), pane([...after.slice(0, composer), ...card, ...after.slice(composer)].join("\n")),
    "Reply only with CHECK-01.", "codex")).toBe("uncertain");
});

test("welcome rows cannot serve as ordinary transcript history", () => {
  const old = "  >_ OpenAI Codex (v0.179.0)\n     /tmp/old\ncommon row one\ncommon row two";
  const fresh = old.replace("/old", "/fresh");
  expect(classifySubmission(old + codexChrome, fresh + "\n› Hello" + codexChrome, "Hello", "codex")).toBe("uncertain");
});

for (const [backend, marker, chrome] of [["claude", "❯", claudeChrome], ["codex", "›", codexChrome]] as const) {
  const base = marker + " Previous request\n• Answer\n";
  const verdict = (echo: string, literal: string) =>
    classifySubmission(base + chrome, base + marker + " " + echo + chrome, literal, backend);
  test(`${backend} preserves leading indentation on each line`, () => {
    expect(verdict("if flag:\n      act()", "if flag:\n    act()")).toBe("submitted");
    expect(verdict("if flag:\n  act()", "if flag:\n    act()")).toBe("uncertain");
    expect(verdict("act()", "    act()")).toBe("uncertain");
  });
  test(`${backend} cannot join two short lines into a token`, () => {
    expect(verdict("/one/\n  two", "/one/two")).toBe("uncertain");
  });
}

test("a genuine edge wrap can consume a run of spaces", () => {
  const stem = "x".repeat(22);
  expect(classifySubmission(history + claudeChrome, history + "❯ " + stem + "\n  end" + claudeChrome,
    stem + "   end", "claude")).toBe("submitted");
});

test("Codex text mentioning context left cannot substitute for the live composer footer", () => {
  const base = "› Old turn\n• Answer\n";
  const after = base + "› Hello\n• Old reply\n› Newest user turn\n  discuss context left in this example";
  expect(classifySubmission(base + codexChrome, after, "Hello", "codex")).toBe("uncertain");
});

test("a strict suffix can include a later copy of the first line", () => {
  const literal = "Opening\nMissing\nSurviving\nOpening\nFinal line";
  expect(classifySubmission(history + claudeChrome, history + "❯ Surviving\n  Opening\n  Final line" + claudeChrome,
    literal, "claude")).toBe("truncated");
});

test("a clipped Codex card cannot provide two ordinary history rows", () => {
  const fragment = "│ model: generic  │\n│ directory: /tmp │\n╰─────────────────╯";
  expect(classifySubmission(fragment + codexChrome, fragment + "\n› Hello" + codexChrome, "Hello", "codex")).toBe("uncertain");
});

test("first-send evidence ends at assistant or working output", () => {
  const card = "  >_ OpenAI Codex (v0.179.0)\n     /tmp/sample";
  expect(classifySubmission(card + codexChrome, card + "\n› Hello\n• Done\nResume history" + codexChrome,
    "Hello", "codex")).toBe("uncertain");
});

test("Codex accepts a wrapped status title followed by the shortcuts footer", () => {
  const base = "› Old turn\n• Answer\n";
  const chrome = "\n\n› Ask Codex to do anything\n\n  GPT-5 low · /tmp/sample\n  · Prior title\n  ← for agents · ? for shortcuts";
  expect(classifySubmission(base + chrome, base + "› Hello" + chrome, "Hello", "codex")).toBe("submitted");
});

test("Codex can verify a mid-token wrap at the captured width", () => {
  const base = "› Old turn\n• Answer\n";
  const after = base + "› Long/token\n  /end" + codexChrome;
  expect(classifySubmission(base + codexChrome, after, "Long/token/end", "codex", 12)).toBe("submitted");
  expect(classifySubmission(base + codexChrome, after, "Long/token/end", "codex", 80)).toBe("uncertain");
});

test("an indented user line identical to a context footer needs the footer gap", () => {
  const base = "› Old turn\n• Answer\n";
  const after = base + "› Hello\n• Old reply\n› Newest user turn\n  75% context left";
  expect(classifySubmission(base + codexChrome, after, "Hello", "codex")).toBe("uncertain");
});

test("every row of a bordered welcome card must be visible (composed from real rows)", async () => {
  const rows = (await readFile(join(import.meta.dir, "fixtures/composer/codex-atrest-empty.txt"), "utf8")).split("\n");
  const top = rows.findIndex((r) => r.startsWith("╭"));
  const bottom = rows.findIndex((r) => r.startsWith("╰"));
  const card = rows.slice(top, bottom + 1);
  const composer = (await file("codex-welcome-before")).split("\n");
  const chrome = composer.slice(composer.findIndex((r) => r.startsWith("› ")));
  const echo = (await file("codex-welcome-after")).split("\n");
  const turn = echo.slice(echo.findIndex((r) => r.startsWith("› Reply")));
  const check = (header: string[]) => classifySubmission([...header, ...chrome].join("\n"),
    [...header, ...turn].join("\n"), "Reply only with CHECK-01.", "codex");
  expect(card.length).toBe(7);
  expect(check(card)).toBe("submitted");
  for (let i = 0; i < card.length; i++) expect(check(card.filter((_, n) => n !== i))).toBe("uncertain");
});

test("Claude grow repaints a welcome card below the old composer and replays the stale turn (composed from real rows)", async () => {
  const rows = (await file("claude-after-resize")).trimEnd().split("\n");
  const card = (await file("claude-welcome-card")).trimEnd().split("\n");
  const turn = rows.lastIndexOf("❯ " + ok);
  const status = rows.findIndex((row, i) => i > turn && row.includes(" · done "));
  const border = rows.findIndex((row, i) => i > status && row.startsWith("────"));
  expect(turn).toBeGreaterThan(0);
  expect(status).toBeGreaterThan(turn);
  expect(border).toBeGreaterThan(status);
  const oldScreen = rows.slice(turn);
  const history = rows.slice(turn, border);
  const stale = [...rows.slice(turn, status), ...rows.slice(status + 1)];
  const after = [...oldScreen, ...card, ...history, ...stale];
  expect(classifySubmission(pane(oldScreen.join("\n")), pane(after.join("\n")), ok, "claude")).toBe("uncertain");
});

test("Codex repaints a second welcome card above the matching history (composed from real rows)", async () => {
  const rows = (await file("codex-welcome-after")).trimEnd().split("\n");
  const turn = rows.findIndex((row) => row.startsWith("› Reply only"));
  const composer = rows.findIndex((row) => row.startsWith("› Ask Codex"));
  expect(turn).toBeGreaterThan(0);
  expect(composer).toBeGreaterThan(turn);
  const card = rows.slice(0, turn);
  const oldTurn = rows.slice(turn, composer);
  const repaint = [...card, ...card, ...oldTurn, ...rows.slice(turn, turn + 2), ...rows.slice(composer)];
  expect(classifySubmission(pane(rows.join("\n")), pane(repaint.join("\n")), "Reply only with CHECK-01.", "codex")).toBe("uncertain");
});
