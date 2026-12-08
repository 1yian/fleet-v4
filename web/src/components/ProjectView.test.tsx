import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HostConfigSchema, RepoConfigSchema } from "../../../src/config/schema.ts";
import type { Card } from "../types.ts";
import { ProjectView } from "./ProjectView.tsx";

test("project detail shows scoped names, collapsed script, and project-wide active/recent cards", () => {
  const repo = RepoConfigSchema.parse({ id: "fleet", name: "Fleet", path: "/fixture", startupScript: "bun install --frozen-lockfile" });
  const host = HostConfigSchema.parse({ id: "maverick", label: "Maverick" });
  const card = (title: string, state: Card["state"], updatedAt: number, project = repo.id) => ({
    id: title, title, state, updatedAt, project, mate: "shipping", holder: "shipping", snoozeUntil: null,
  } as Card);
  const secrets = [
    { scope: "global", name: "SHARED_SETTING", masked: "MASK_PLACEHOLDER_A" },
    { scope: repo.id, name: "SHARED_SETTING", masked: "MASK_PLACEHOLDER_B" },
    { scope: repo.id, name: "BUILD_SETTING", masked: "MASK_PLACEHOLDER_C" },
    { scope: "cleo", name: "UNRELATED_SETTING", masked: "MASK_PLACEHOLDER_D" },
  ];
  const markup = renderToStaticMarkup(<ProjectView id={repo.id} config={{ repos: [repo], hosts: [host] }} localHostId={host.id} secrets={secrets}
    cards={[card("Active in another lane", "running", 10), card("Old archive", "done", 0), card("Other project", "queued", 100, "cleo"),
      ...Array.from({ length: 10 }, (_, i) => card(`Recent ${i}`, "canceled", i + 1))]} onSelect={() => {}} />);
  expect(markup).toContain("Maverick");
  expect(markup).toContain("BUILD_SETTING");
  expect(markup.match(/SHARED_SETTING/g)).toHaveLength(1);
  expect(markup).not.toMatch(/MASK_PLACEHOLDER|UNRELATED_SETTING|Other project|Old archive/);
  expect(markup).toMatch(/<details class=/);
  expect(markup).not.toMatch(/<details[^>]*\bopen\b/);
  expect(markup).toContain("bun install --frozen-lockfile");
  expect(markup).toContain("Active in another lane");
  expect(markup).toContain("Recently closed · 10");
  expect(markup.indexOf("Recent 9")).toBeLessThan(markup.indexOf("Recent 0"));
});
