import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAxi, type AxiBackend } from "../axi/engine.ts";
import { ConfigStore } from "./store.ts";
import { RepoConfigSchema } from "./schema.ts";

test("merge's repo lookup observes an external increase from four to six", () => {
  const home = mkdtempSync(join(tmpdir(), "fleet-review-config-"));
  try {
    const store = new ConfigStore(home);
    const repo = store.upsertRepo(RepoConfigSchema.parse({ id: "app", name: "App", path: home, maxReviewRounds: 4 }));
    new ConfigStore(home).upsertRepo({ ...repo, maxReviewRounds: 6 });
    const later = new Date(Date.now() + 2000);
    utimesSync(store.configPath, later, later);
    expect(store.getRepo("app")?.maxReviewRounds).toBe(6);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("delivery defaults to direct and setup forwards PR settings", async () => {
  expect(RepoConfigSchema.parse({ id: "app", name: "App", path: "/app" })).toMatchObject({ delivery: "direct", mergeMethod: "squash" });
  let settings: unknown;
  const backend = { runSetup: async (_, args) => { settings = args; return { status: "ok", message: "updated" }; } } as AxiBackend;
  const result = await runAxi({ role: "mate", mateId: "firstmate" }, backend, ["setup", "update-repo", "--id", "app", "--delivery", "pr", "--merge-method", "rebase"]);
  expect(result.exitCode).toBe(0);
  expect(settings).toMatchObject({ delivery: "pr", mergeMethod: "rebase" });
});

test("setup update-repo passes a numeric review cap", async () => {
  let cap: number | undefined;
  const backend = { runSetup: async (_, args) => { cap = args.maxReviewRounds; return { status: "ok", message: "updated" }; } } as AxiBackend;
  const result = await runAxi({ role: "mate", mateId: "firstmate" }, backend, ["setup", "update-repo", "--id", "app", "--max-review-rounds", "6"]);
  expect(result.exitCode).toBe(0);
  expect(cap).toBe(6);
});
