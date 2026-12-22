import { createInterface } from "node:readline";
import { Agent, type AgentOptions, type ModelSelection, type Run } from "@cursor/sdk";

export interface GrokRequest {
  apiKey: string;
  agentId?: string;
  cwd: string;
  model: ModelSelection;
  instructions: string;
  prompt: string;
}

const input = createInterface({ input: process.stdin });
const controller = new AbortController();
let run: Run | undefined;
function cancel() {
  if (controller.signal.aborted) return;
  controller.abort();
  void run?.cancel().catch(() => {});
  setTimeout(() => process.exit(1), 5000).unref();
}
input.on("close", cancel);
process.once("SIGHUP", cancel);
process.once("SIGTERM", cancel);
const emit = (event: object) => console.log(`fleet:${JSON.stringify(event)}`);
async function execute({ apiKey, agentId, cwd, model, instructions, prompt }: GrokRequest) {
  if (!apiKey) throw Error("Grok Build requires a scoped account");
  process.chdir(cwd);
  const options: AgentOptions = { apiKey, model, local: { cwd }, systemPrompt: { append: instructions } };
  const agent = agentId ? await Agent.resume(agentId, options) : await Agent.create(options);
  try {
    controller.signal.throwIfAborted();
    emit({ type: "agent", id: agent.agentId });
    run = await agent.send(prompt, { model, signal: controller.signal });
    for await (const event of run.stream()) {
      if (event.type === "tool_call") emit({ type: "tool", id: event.call_id, name: event.name, status: event.status });
      if (event.type === "assistant") {
        const text = event.message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("");
        if (text) emit({ type: "text", text });
      }
    }
    const { status, result, usage } = await run.wait();
    emit({ type: "result", status, text: result, usage });
  } finally {
    agent.close();
    await Agent.disposeLocalStores();
  }
}
input.once("line", line => {
  void execute(JSON.parse(line)).then(() => process.exit(0), () => process.exit(1));
});
emit({ type: "ready" });
