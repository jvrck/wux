import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ambientTmuxConnection, capturePane } from "../src/runtime/tmux";

export async function submissionFrames(backend: string, name: string) {
  const dir = join(import.meta.dir, "fixtures", "submission", backend, name);
  const read = (file: string) => readFile(join(dir, file + ".txt"), "utf8");
  const capture = (file: string) => capturePane("fixture", 50, ambientTmuxConnection({
    runner: async () => ({ code: 0, stdout: await read(file), stderr: "" }),
  }));
  const [before, after, text] = await Promise.all([capture("before"), capture("after"), read("input")]);
  return { before, after, text, dir };
}
