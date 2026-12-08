import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatMessage, ChatToolTrace } from "../types.ts";
import { ChatMessages, composerAction, LiveReply } from "./ChatView.tsx";
import { joinToolResults } from "./WorkerTrace.tsx";

test.each([
  { busy: false, input: "", button: "none", enter: "none", escape: "none" },
  { busy: false, input: "Hello", button: "send", enter: "send", escape: "none" },
  { busy: true, input: "", button: "stop", enter: "none", escape: "stop" },
  { busy: true, input: "Change course", button: "send", enter: "send", escape: "stop" },
  { busy: true, input: " \n ", button: "stop", enter: "none", escape: "stop" },
])("composer actions (busy=$busy, input=$input)", ({ busy, input, button, enter, escape }) => {
  expect(composerAction(busy, input)).toBe(button);
  expect(composerAction(busy, input, "enter")).toBe(enter);
  expect(composerAction(busy, input, "escape")).toBe(escape);
});

const close: ChatToolTrace = {
  id: "call-close", name: "bash", status: "done", startedAt: 1,
  summary: '$ fleet close c-15 --result "Passed"', input: 'fleet close c-15 --result "Passed"',
  output: "status: done\ncard: c-15\nresult: Passed",
};
const shell = { ...close, id: "call-git", summary: "$ git status", input: "git status", output: "Clean" };
const message: ChatMessage = { id: "msg", role: "assistant", mateId: "firstmate", text: "All done", ts: 10, tools: [close, shell] };
const openCard = (_id: string) => {};

test("steering status and Remove are only shown until placement", () => {
  const render = (delivery?: "steer") => renderToStaticMarkup(<ChatMessages messages={[
    { id: "user", role: "user", mateId: "firstmate", text: "Change course", ts: 10, delivery },
  ]} onOpenCard={openCard} />);
  const pending = render("steer");
  expect(pending).toContain("Steering · delivered at next step");
  expect(pending).toContain(">Remove</button>");
  const placed = render();
  expect(placed).toContain("Change course");
  expect(placed).not.toContain("Steering");
  expect(placed).not.toContain(">Remove</button>");
});

const cards: ChatToolTrace = { ...close, id: "call-cards", input: "fleet cards", summary: "$ fleet cards", output: "cards: 0 open cards" };

test("read-only Fleet calls stay in activity without chips in live and saved mate chat", () => {
  const blocks = [{ type: "tools" as const, callId: cards.id }];
  const history = renderToStaticMarkup(<ChatMessages messages={[{ ...message, tools: [cards], turnContent: blocks }]} />);
  const live = renderToStaticMarkup(<LiveReply busy streamingText="" streamingThinking="" streamingThinkingActive={false} streamingTools={[{ ...cards, status: "running" }]} streamingTurnContent={blocks} />);
  for (const html of [history, live]) {
    expect(html).toContain("$ fleet cards");
    expect(html).not.toContain('aria-label="Fleet command details"');
    expect(html).not.toContain("no result");
  }
});

test("history renders an inline card button with separate diagnostics, retaining non-Fleet steps", () => {
  const html = renderToStaticMarkup(<ChatMessages messages={[{ ...message, turnContent: [
    { type: "text", text: "Before action" }, { type: "tools", callId: close.id }, { type: "text", text: "After action" },
  ] }]} onOpenCard={openCard} />);
  expect(html).toContain("Closed c-15: Passed</span></button>");
  expect(html).toContain('aria-label="Fleet command details"');
  expect(html).not.toContain("$ fleet close");
  expect(html).toContain("$ git status");
  expect(html.indexOf("Before action")).toBeLessThan(html.indexOf("Closed c-15"));
  expect(html.indexOf("Closed c-15")).toBeLessThan(html.indexOf("After action"));
});

test("prepending a page does not animate old or previously visible rows", () => {
  const rows = ["older", "first", "tail", "new"].map(id => ({ ...message, id, role: "user" as const, text: id }));
  const html = renderToStaticMarkup(<ChatMessages messages={rows} animateAfterId="tail" onOpenCard={openCard} />);
  expect(html.match(/fleet-msg-enter/g)).toHaveLength(1);
  expect(html.indexOf("fleet-msg-enter")).toBeGreaterThan(html.indexOf(">tail<"));
});

test("only the unfinished reply tail skips Markdown parsing", () => {
  const text = "**answer**";
  const live = renderToStaticMarkup(<LiveReply busy streamingText={text} streamingThinking="" streamingTools={[]} onOpenCard={openCard} />);
  expect(live).toContain(text);
  const settled = renderToStaticMarkup(<ChatMessages messages={[{ ...message, text }]} onOpenCard={openCard} />);
  expect(settled).toContain("<strong>answer</strong>");
});

test("live merge chip stays visible while thinking is folded before any answer text", () => {
  const merge: ChatToolTrace = { ...close, id: "script/1", parentCallId: "script", status: "running", input: "fleet merge c-4", output: "" };
  const html = renderToStaticMarkup(<LiveReply busy streamingText="" streamingThinking="Planning" streamingThinkingActive streamingTools={[merge]} streamingTurnContent={[{ type: "tools", callId: "script" }]} onOpenCard={openCard} />);
  expect(html).toMatch(/aria-expanded="false"[^>]*>[\s\S]*?Thinking/i);
  expect(html).toContain("Merging c-4…</span></button>");
  expect(html).not.toContain("$ fleet merge");
});

test("legacy dispatch pill is not duplicated by its native AXI chip", () => {
  const dispatch: ChatToolTrace = { ...close, input: "fleet dispatch --body task", output: 'status: dispatched\nmessage: "Created card c-12 (running, holder=worker, title=\\"Task\\")."' };
  const html = renderToStaticMarkup(<ChatMessages messages={[{ ...message, tools: [dispatch], turnContent: [{ type: "card", cardId: "c-12", text: "Dispatched c-12: Task" }] }]} onOpenCard={openCard} />);
  expect(html.match(/Dispatched c-12: Task/gu)).toHaveLength(1);
});

test("worker trace keeps one nested shell chip from live call to persisted codemode result", () => {
  const parent = { ...close, id: "script", name: "codemode", summary: "Run codemode", input: "", output: "", status: "running" as const };
  const child = { ...close, id: "script/1", parentCallId: "script" };
  const callRow = { ...message, text: "", tools: [parent] };
  const read = { ...cards, id: "script/2", parentCallId: "script" };
  const resultRow = { ...callRow, id: "result", ts: 20, tools: [{ ...parent, status: "done" as const }, child, read] };
  for (const rows of [joinToolResults([callRow], [child, read]), joinToolResults([callRow, resultRow], [])]) {
    const html = renderToStaticMarkup(<ChatMessages messages={rows} onOpenCard={openCard} />);
    expect(rows).toHaveLength(1);
    expect(html.match(/Closed c-15: Passed/gu)).toHaveLength(1);
    expect(html).toContain("Closed c-15: Passed</span></button>");
    expect(html.match(/aria-label="Fleet command details"/gu)).toHaveLength(1);
    expect(html).toContain("$ fleet cards");
  }
});
