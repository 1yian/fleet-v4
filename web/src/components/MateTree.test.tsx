import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { Card } from "../types.ts";
import { MateTree } from "./MateTree.tsx";

const card = (id: string, project: string, state: Card["state"], updatedAt: number, needs: string[] = []): Card => ({
  id, title: id, project, state, updatedAt, needs, mate: "firstmate", holder: "firstmate", createdAt: 0,
  initiativeId: null, initiativeSource: "auto", host: null, runningSince: null, snoozeUntil: null, verify: null,
  branchFrom: null, searchDescription: "", body: "", conversationId: null, worktreePath: null, branchName: null,
  prUrl: null, directResume: false, cardUi: null, attachments: [], epoch: 0, attempts: 0, leaseUntil: null,
  result: "", createdBy: "firstmate", kindSource: null, entryCount: 0, wait: null,
});

function render(showClosed: boolean) {
  const history = ["one", "two"].flatMap((project) => Array.from({ length: 11 }, (_, i) =>
    card(`${project}-${i}`, project, i % 2 ? "canceled" : "done", i)));
  const cards = [card("open", "one", "queued", 0, ["one-0"]), ...history];
  return renderToStaticMarkup(<MateTree cards={cards} lanes={[]} repos={[]} hosts={[]} localHostId="" initiatives={[]} triggers={[]}
    prefs={{}} save={() => {}} view={{ kind: "inbox" }} onSelect={() => {}} showClosed={showClosed} />);
}

test("turning closed cards off removes history rows but keeps prerequisite links", () => {
  const markup = render(false);
  expect(markup.match(/data-card-id="[^"]+"/g)).toEqual(['data-card-id="open"']);
  expect(markup).not.toContain("Show older…");
  expect(markup).toContain('aria-label="Open prerequisite one-0: one-0"');
});

test("turning closed cards on shows ten dimmed history rows per project, newest first", () => {
  const markup = render(true);
  const ids = [...markup.matchAll(/data-card-id="([^"]+)"/g)].map((match) => match[1]);
  expect(ids).toEqual(["open", ...["one", "two"].flatMap((project) => Array.from({ length: 10 }, (_, i) => `${project}-${10 - i}`))]);
  expect(markup.match(/Show older…/g)).toHaveLength(2);
  expect(markup.match(/opacity-65/g)).toHaveLength(20);
  expect(markup).toContain('aria-label="Open prerequisite one-0: one-0"');
});
