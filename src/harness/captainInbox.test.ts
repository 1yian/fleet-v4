import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { FleetRuntime, type ChatMessage } from "./runtime.ts";

// Exercise Fleet's actual admission, observer, and settlement paths. Only the model
// and tool are scripted: hold the first tool (or text generation) during admission.
for (const scenario of ["steer", "followUp", "late steer", "withdraw", "wake steer"] as const) {
  test(`captain input at a busy boundary: ${scenario}`, async () => {
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const registry = createRegistry();
    let steps = 0;
    registry.install(defineExtension({ name: "steps", tools: [defineTool({
      name: "step", description: "Perform a step", parameters: { type: "object", properties: {} },
      execute: async () => {
        started.resolve();
        await release.promise;
        return { output: [{ type: "text", text: `completed step ${++steps}` }] };
      },
    })] }));
    const harness = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
    const { provider, id: modelId } = faux.getModel();
    const conv = await harness.root(ctx, { agent: { model: { provider, modelId } } });
    const fleetHome = mkdtempSync(join(tmpdir(), "captain-inbox-"));
    const events: ChatMessage[] = [];
    const runtime = new FleetRuntime({
      configStore: { fleetHome, getLocalHost: () => ({ id: "test" }) }, router: { recordUsage() {} },
      scrubber: { scrubText: (s: string) => s }, bus: { publish(type: string, data: { message: ChatMessage }) { if (type === "chat.message") events.push(data.message); } },
    } as never);
    Object.assign(runtime, { harness, ensureMateConversation: async () => ({ conv, selectionLabel: `${provider}/${modelId}` }) });
    const requests: string[] = [];
    const toolRound = scenario === "steer" || scenario === "wake steer" || scenario === "followUp";
    const toolCall = () => fauxAssistantMessage(fauxToolCall("step", {}), { stopReason: "toolUse" });
    faux.setResponses([async () => {
      if (toolRound) return toolCall();
      started.resolve();
      await release.promise;
      return fauxAssistantMessage("first answer");
    }, (context) => {
      requests.push(JSON.stringify(context.messages));
      if (scenario === "steer") return toolCall();
      return fauxAssistantMessage(scenario === "followUp" ? "first answer" : "second answer");
    }, (context) => {
      requests.push(JSON.stringify(context.messages));
      return fauxAssistantMessage("second answer");
    }]);
    try {
      const first = scenario === "wake steer"
        ? runtime["mateTurns"].run("firstmate", () => runtime["runMateTurn"]("firstmate", "wake notification", 17))
        : runtime.sendChatMessage("firstmate", "start");
      await Promise.race([started.promise, first.then(() => { throw new Error("No generation"); })]);
      const mode = scenario === "followUp" ? "followUp" : "steer";
      const file = {id:"fixture", name:"snap.png", path:"/tmp/fleet-attachments/fixture/snap.png", size:42, type:"image/png"};
      const queued = await runtime.sendChatMessage("firstmate", "new instructions", scenario === "followUp" ? mode : undefined, [file]);
      expect(queued.attachments).toEqual([file]);
      expect(queued.text).toEndWith(`Attached files:\n- ${file.path} (image/png, 42 B)`);
      expect(queued.delivery).toBe(mode);
      if (scenario === "withdraw") expect(await runtime.withdrawChat("firstmate", queued.id)).toBe(true);
      release.resolve();
      await first;
      const history = runtime.getChatHistory("firstmate");
      expect(history.filter(m => m.id === queued.id)).toHaveLength(1);
      expect(events.filter(m => m.id === queued.id).map(m => m.delivery)).toEqual([mode, scenario === "withdraw" ? "withdrawn" : undefined]);
      expect(requests.length).toBe(scenario === "withdraw" ? 0 : scenario === "followUp" || scenario === "steer" ? 2 : 1);
      if (scenario === "steer") {
        expect(requests[0]).toContain("completed step 1");
        expect(requests[0]).toContain("new instructions");
        expect(requests[1]).toContain("completed step 2");
      }
      if (requests.length) expect(requests.at(-1)).toContain(file.path);
      if (scenario === "followUp") expect(requests[0]).not.toContain("new instructions");
      if (scenario === "wake steer") expect(history.find(m => m.id === "fleet-wake-17-a")?.text).toBe("second answer");
      expect(history.filter(m => m.role === "assistant").map(m => m.text)).toEqual(scenario === "steer" || scenario === "wake steer" ? ["second answer"] : scenario === "withdraw" ? ["first answer"] : ["first answer", "second answer"]);
      expect(runtime.getLiveStream("firstmate").busy).toBe(false);
    } finally {
      release.resolve();
      await harness.close(ctx);
      rmSync(fleetHome, { recursive: true, force: true });
    }
  });
}
