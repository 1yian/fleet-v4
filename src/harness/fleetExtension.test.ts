import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolTask, type ToolHooks } from "@earendil-works/pi-durable";
import { SecretScrubber } from "../security/secretScrubber.ts";
import { SecretStore } from "../security/secretStore.ts";
import { createPiBaseExtension } from "./fleetExtension.ts";

test("the shell hook allows push and merge commands, including mentions in a heredoc", async () => {
  const fleetHome = mkdtempSync(join(tmpdir(), "fleet-hooks-"));
  try {
    const ext = createPiBaseExtension({
      fleetHome,
      scrubber: new SecretScrubber(new SecretStore(fleetHome)),
      callbacks: {
        getMeta: () => ({ role: "worker", mateId: "mate", parentId: "mate", charter: "", memorySummary: "" }),
        getEcosystemSnapshot: () => "",
      },
      matePrompt: "",
      workerPrompt: "",
      dreamerPrompt: "",
    });
    const { beforeTool } = ext.hooks!.find(({ task }) => task === ToolTask.definition.name)!.handlers as ToolHooks;
    const commands = ["git push origin main", "gh pr merge 42 --squash", "gh api repos/example/demo/pulls/42/merge"];
    const api = { conversationId: "worker" } as unknown as Parameters<ToolHooks["beforeTool"]>[1];
    for (const command of [...commands, `cat <<'CARD'\n${commands.join("\n")}\nCARD`]) {
      // Exercise only the hook, never the commands.
      expect(await beforeTool({ type: "toolCall", id: "call", name: "bash", arguments: { command } }, api, {} as Parameters<ToolHooks["beforeTool"]>[2])).toBeUndefined();
    }
  } finally {
    rmSync(fleetHome, { recursive: true, force: true });
  }
});
