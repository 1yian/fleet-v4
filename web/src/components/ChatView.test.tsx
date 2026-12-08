import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Card, ChatMessage, ChatToolTrace } from "../types.ts";
import { transcript } from "../workerTranscript.ts";
import { ChatMessages, composerAction, LiveReply } from "./ChatView.tsx";
import { DecisionCardSurface } from "./DecisionCardSurface.tsx";
import { TraceStep } from "./TraceStep.tsx";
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

test("attachment transcript renders an image chip without exposing the reference block", () => {
  const attachment = {id:"uuid", path:"/temp/uuid/cat.png",name:"cat.png",type:"image/png",size:42};
  const html = renderToStaticMarkup(<ChatMessages onOpenCard={openCard} messages={[{...message,role:"user", attachments:[attachment], text:"Look\n\nAttached files:\n- /temp/uuid/cat.png (image/png, 42 B)"}]}/>);
  expect(html).toContain('src="/api/attachments/uuid"');
  expect(html).toContain("cat.png · 42 B");
  expect(html).not.toContain("Attached files:");
});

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

test.each([cards, close])("$input is drawer-only in live and saved mate chat", (tool) => {
  const blocks = [{ type: "tools" as const, callId: tool.id }];
  const history = renderToStaticMarkup(<ChatMessages messages={[{ ...message, tools: [tool], turnContent: blocks }]} onOpenCard={openCard} />);
  const live = renderToStaticMarkup(<LiveReply busy streamingText="" streamingThinking="" streamingTools={[{ ...tool, status: "running" }]} streamingTurnContent={blocks} onOpenCard={openCard} />);
  expect(history).toMatch(/>1 step<.*?aria-hidden="true".*?\$ fleet /s);
  expect(live).toContain(">Working<");
  expect(live).not.toContain(tool.input);
  for (const html of [history, live]) {
    expect(html).not.toContain('aria-label="Fleet command details"');
    expect(html).not.toContain("Closed c-15");
    expect(html).not.toContain("Running Fleet ");
  }
});

test("only setup gets an inline chip in mixed commands, with full activity preserved", () => {
  const setup = {
    ...close, id: "script/1", parentCallId: "script", input: `${close.input}; fleet setup update-repo --id cleo`,
    output: `${close.output}\nstatus: ok\naction: update_repo\nid: cleo`,
  };
  const tools = [setup, shell];
  const blocks = [
    { type: "text", text: "Before action" }, { type: "tools", callId: "script" }, { type: "text", text: "After action" },
  ] as const;
  const openSetup = () => {};
  const history = renderToStaticMarkup(<ChatMessages messages={[{ ...message, tools, turnContent: [...blocks] }]} onOpenFleetSetup={openSetup} />);
  const live = renderToStaticMarkup(<LiveReply busy streamingText="" streamingThinking="" streamingTools={tools} streamingTurnContent={[...blocks]} onOpenFleetSetup={openSetup} />);
  for (const html of [history, live]) {
    expect(html).toContain("Updated project cleo</span></button>");
    expect(html.match(/aria-label="Fleet command details"/gu)).toHaveLength(1);
    expect(html).not.toContain("Closed c-15");
    expect(html.indexOf("Before action")).toBeLessThan(html.indexOf("Updated project cleo"));
    expect(html.indexOf("Updated project cleo")).toBeLessThan(html.indexOf("After action"));
  }
  expect(history).toMatch(/>2 steps<.*?aria-hidden="true".*?\$ fleet close.*?\$ git status/s);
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

test("hides both legacy forms of dispatch pill in saved mate chat", () => {
  const legacy: ChatMessage = { ...message, id: "old-card", role: "system", cardId: "c-11", text: "Dispatched c-11: Legacy" };
  const html = renderToStaticMarkup(<ChatMessages messages={[legacy, { ...message, tools: [], turnContent: [
    { type: "card", cardId: "c-12", text: "Dispatched c-12: Task" }, { type: "text", text: "The worker is starting" },
  ] }]} onOpenCard={openCard} />);
  expect(html).not.toContain("Dispatched");
  expect(html).toContain("The worker is starting");
});

test("the captain decision card renders independently of the suppressed emit chip", () => {
  const card: Card = {
    id: "c-16", mate: "firstmate", title: "Choose a release date", body: "Which date works?", state: "held", holder: "captain",
    initiativeId: null, initiativeSource: "auto", branchFrom: null, searchDescription: "", project: null, host: null, needs: [],
    conversationId: null, worktreePath: null, branchName: null, prUrl: null, directResume: false, cardUi: null,
    attachments: [], verify: null, wait: null, snoozeUntil: null, epoch: 0, attempts: 0, leaseUntil: null,
    runningSince: null, result: "", createdBy: "firstmate", kindSource: "mate:emit", createdAt: 1, updatedAt: 1, entryCount: 0,
  };
  const emit = { ...close, input: "fleet emit --title 'Choose a release date'", output: `status: surfaced\ncard: ${card.id}` };
  const noop = async () => {};
  const html = renderToStaticMarkup(<>
    <ChatMessages messages={[{ ...message, tools: [emit] }]} />
    <DecisionCardSurface card={card} onResolve={noop} onSnooze={noop} onUiStateChange={noop} onOpenCard={openCard} />
  </>);
  expect(html).toMatch(/<h3[^>]*>Choose a release date<\/h3>/);
  expect(html).toContain("Which date works?");
  expect(html).not.toContain("Asked captain:");
  expect(html).not.toContain('aria-label="Fleet command details"');
});

test("worker trace keeps one nested shell chip from live call to persisted codemode result", () => {
  const parent = { ...close, id: "script", name: "codemode", summary: "Run codemode", input: "", output: "", status: "running" as const };
  const child = { ...close, id: "script/1", parentCallId: "script" };
  const callRow = { ...message, text: "", tools: [parent] };
  const read = { ...cards, id: "script/2", parentCallId: "script" };
  const resultRow = { ...callRow, id: "result", ts: 20, tools: [{ ...parent, status: "done" as const }, child, read] };
  for (const rows of [joinToolResults([callRow], [child, read]), joinToolResults([callRow, resultRow], [])]) {
    const steps = transcript(rows).flatMap((b) => b.type === "tools" ? b.steps : []);
    const html = renderToStaticMarkup(<>{steps.map((step) => <TraceStep key={step.tool.id} step={step} onOpenCard={openCard} />)}</>);
    expect(rows).toHaveLength(1);
    expect(steps.map((step) => step.tool.id)).toEqual([parent.id, child.id, read.id]);
    expect(html.match(/Closed c-15: Passed/gu)).toHaveLength(1);
    expect(html).toContain("Closed c-15: Passed</span></button>");
    expect(html.match(/aria-label="Fleet command details"/gu)).toHaveLength(1);
    expect(html).toContain("<code class=\"text-[12px]\">fleet cards</code>");
  }
});
