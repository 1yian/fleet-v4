import { describe, expect, test } from "bun:test";
import type { ChatMessage, ChatToolTrace } from "./types.ts";
import { groupTitle, liveLabel, summarize, transcript } from "./workerTranscript.ts";
let seq = 0;
const tool = (name: string, input: unknown, props: Partial<ChatToolTrace> = {}): ChatToolTrace => ({
  id: `tool-${seq++}`,
  name,
  summary: name,
  startedAt: 0,
  status: "done",
  output: "",
  input: typeof input === "string" ? input : JSON.stringify(input),
  ...props,
});
const msg = (text: string, ...tools: ChatToolTrace[]): ChatMessage => ({
  id: `msg-${seq++}`,
  mateId: "worker",
  role: "assistant",
  text,
  ts: 0,
  tools,
});
describe("worker transcript", () => {
  test("reads, writes and edit patch stats", () => {
    expect(summarize(tool("read", { path: "a.ts", offset: 2, limit: 10 }))).toMatchObject({ verb: "Read", target: "a.ts", note: "L2–11" });
    expect(summarize(tool("write", { path: "a.ts" }))).toMatchObject({ verb: "Wrote", target: "a.ts" });
    expect(summarize(tool("edit", { path: "a.ts" }, { patch: "--- a.ts\n+++ a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+next\n" }))).toMatchObject({
      verb: "Edited",
      note: "+2 −1",
    });
  });
  test("bash shows one command without breaking quoted words, exit and test results", () => {
    expect(summarize(tool("bash", `printf 'a;b' && echo next`))).toMatchObject({ target: `printf 'a;b' …`, note: "exit 0" });
    expect(summarize(tool("bash", "bun test", { output: " 212 pass\n 0 fail" })).test).toBe("bun test — 212 passed · exit 0");
    expect(summarize(tool("bash", "bun test", { exitCode: 3, status: "error" })).note).toBe("exit 3");
    expect(summarize(tool("bash", "bun test", { status: "error" })).note).toBe("failed");
  });
  test("describes active work and doesn't attribute compound exit codes to tests", () => {
    expect(liveLabel(summarize(tool("read", { path: "src/main.ts" })))).toBe("Reading src/main.ts");
    expect(summarize(tool("write", { path: "notes", content: "a\nb\n" })).note).toBe("2 lines");
    expect(summarize(tool("web_fetch", { url: "https://example.com" })).target).toBe("https://example.com");
    expect(summarize(tool("bash", "bun test && false", { status: "error", exitCode: 1 })).test).toBe("bun test");
    expect(summarize(tool("bash", "bun run test-data")).test).toBeUndefined();
  });
  test("search patterns preserve alternation, count plain hits only", () => {
    const cmd = `rg -n 'foo|bar' src/harness`;
    expect(summarize(tool("bash", cmd, { output: "a:1:foo\nb:2:bar\n" }))).toMatchObject({
      kind: "search",
      target: `'foo|bar' in src/harness`,
      note: "2 hits · exit 0",
    });
    expect(summarize(tool("bash", cmd + " | head")).note).not.toContain("hits");
    expect(summarize(tool("bash", "rg --count foo .")).note).not.toContain("hits");
  });
  test("native fleet steps and directory listings", () => {
    expect(summarize(tool("bash", `fleet-worker handoff --summary 'Done'`))).toMatchObject({
      kind: "fleet",
      target: "fleet-worker handoff",
    });
    expect(summarize(tool("bash", "ls -la src"))).toMatchObject({ kind: "list", target: "src" });
  });
  test("groups only adjacent completed exploration or changes, with unique file counts", () => {
    const read = () => tool("read", { path: "a" });
    const blocks = transcript([
      msg("", read()),
      msg("", read(), tool("bash", "rg foo .")),
      msg("Found it."),
      msg("", tool("edit", { path: "a" }), tool("write", { path: "b" })),
      msg("", tool("edit", { path: "c" }, { status: "error" })),
      msg("", read()),
    ]);
    expect(blocks.map((b) => (b.type === "tools" ? b.group : b.type))).toEqual(["explore", "text", "edit", "single", "explore"]);
    const titles = blocks.flatMap((b) => (b.type === "tools" && b.steps.length > 1 ? [groupTitle(b.steps, b.group === "edit")] : []));
    expect(titles).toEqual(["Explored 1 file, 1 search", "Edited 2 files"]);
  });
});
