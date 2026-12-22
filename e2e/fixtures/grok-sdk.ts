import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { Agent as SDK, type AgentOptions, type SendOptions } from "@cursor/sdk";

async function agent(options: AgentOptions, prior?: string) {
  assert.equal(options.apiKey, "fixture-scoped-key");
  assert.deepEqual(options.model, { id: "team-code", params: [{ id: "effort", value: "high" }], maxMode: true });
  assert.match(process.env.FLEET_API_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(options.local?.cwd, process.env.FLEET_WORKTREE);
  assert.equal(process.cwd(), process.env.FLEET_WORKTREE);
  assert.equal(JSON.stringify([process.env, process.argv]).includes("fixture-scoped-key"), false);
  const handle = prior ? await SDK.resume(prior, options) : await SDK.create(options);
  const resumed = !!prior, agentId = `agent-${process.env.FLEET_CARD}`;
  if (prior) assert.equal(handle.agentId, prior);
  const log = (s: string) => appendFileSync(`${process.env.HOME}/activity`, `${s}\n`);
  return {
    agentId: handle.agentId, close() { handle.close(); },
    async send(prompt: string, opts: SendOptions) {
      assert.ok(opts.signal);
      assert.match(prompt, resumed ? /Resume|Resuming/i : /Build scoped feature/);
      log(`${resumed ? "resume" : "start"} ${agentId}`);
      const canceled = Promise.withResolvers<void>();
      return {
        async cancel() { log(`cancel ${agentId}`); canceled.resolve(); },
        async *stream() {
          const call = { type: "tool_call", call_id: "action", name: "shell" };
          yield { ...call, status: "running" };
          const command = resumed ? 'test -e proof && fleet-worker report --status done --summary "Resumed from SDK checkpoint"' : 'touch proof && fleet-worker report --status working --summary "Created proof in worktree"';
          const child = Bun.spawn(["sh", "-c", command], { stdout: "ignore", stderr: "ignore" });
          assert.equal(await child.exited, 0);
          yield { ...call, status: "completed" };
          yield { type: "assistant", message: { content: [{ type: "text", text: "Finished fixture-scoped-key" }] } };
          if (!resumed) await canceled.promise;
        },
        async wait() { return { status: resumed ? "finished" : "cancelled" }; },
      };
    },
  };
}
export const Agent = {
  async create(options: AgentOptions) { return agent(options); },
  async resume(id: string, options: AgentOptions) { return agent(options, id); },
  async disposeLocalStores() { await SDK.disposeLocalStores(); },
};
