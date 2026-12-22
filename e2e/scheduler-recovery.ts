import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/lifecycle.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

async function start(home: string, gate: string) {
  const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, pollIntervalMs: 100, peerDiscovery: () => [] });
  installFauxE2eProviders(runtime.router.models, {
    scenario(user, tools) {
      if (user.startsWith("Fleet inbox") || !user.includes("recovery demo")) return fauxAssistantMessage("Ready.");
      const command = !tools && !user.includes("sibling") ? `curl -fsS ${gate}$(basename "$PWD")` : 'case "$(command -v fleet-worker)" in */shims/worker/fleet-worker) fleet-worker report --status done --summary "Recovered as worker" ;; *) exit 1 ;; esac';
      return tools > 1 ? fauxAssistantMessage("Finished.") : fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
    },
  });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  assert((await fetch(new URL("/api/health", server.url))).ok);
  assert.equal((await fetch(new URL("/api/ready", server.url))).status, 503);
  await runtime.start();
  assert((await fetch(new URL("/api/ready", server.url))).ok);
  return { runtime, server };
}

if (process.argv[2]) {
  const home = process.argv[2], path = join(home, "demo");
  const { runtime } = await start(home, process.argv[3]!);
  const local = runtime.configStore.getLocalHost();
  runtime.configStore.upsertHost({ ...local, maxConcurrentWorkers: 3 });
  runtime.configStore.upsertRepo({ id: "demo", name: "Demo", source: path, path, hostId: local.id, cloneHostId: local.id, baseBranch: "main", cowPaths: [], startupScript: "" });
  await runtime.sendChatMessage("firstmate", "Start a demonstration.");
  for (const title of ["normal recovery demo", "fork recovery demo"]) {
    const result = await runtime.executeAxi(runtime.getOperatorToken(), ["card", "create", "--title", title, "--project", "demo", "--body", title, "--dispatch", ...(title.startsWith("fork") ? ["--fork"] : [])]);
    assert.equal(result.exitCode, 0, result.stdout);
  }
} else {
  const fixture = createGitFixture(), home = fixture.root, path = join(home, "demo");
  mkdirSync(path); fixture.init(path);
  writeFileSync(join(path, "README"), "demo\n"); fixture.git(path, "add", "."); fixture.git(path, "commit", "-m", "demo");
  const seen: string[] = [], entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, async fetch(req) {
    seen.push(new URL(req.url).pathname);
    if (seen.length === 2) entered.resolve();
    await release.promise;
    return new Response("ok");
  } });
  const child = Bun.spawn([process.execPath, import.meta.path, home, gate.url.href], { stdout: "inherit", stderr: "inherit", env: process.env });
  const timeout = setTimeout(() => { throw Error("Recovery scenario did not settle"); }, 60_000);
  try {
    await Promise.race([entered.promise, child.exited.then(code => { throw Error(`Early exit: ${code}`); })]);
    child.kill("SIGKILL"); await child.exited;
    release.resolve();
    const { runtime, server } = await start(home, gate.url.href);
    try {
      const original = runtime.cards.list({ mate: "firstmate" });
      assert.equal(original.filter(c => c.forkMeta).length, 1);
      const sibling = await runtime.dispatchCard({ body: "sibling recovery demo", project: "demo" });
      const finished = Promise.withResolvers<void>();
      const reported = () => [...original, sibling].every(c => runtime.cards.listEntries(c.id).some(e => e.text === "Recovered as worker"));
      const unsubscribe = runtime.bus.subscribe(() => { if (reported()) finished.resolve(); });
      if (!reported()) await finished.promise;
      unsubscribe();
      assert.equal(seen.length, 2, "Interrupted tools must not be executed twice");
      for (const card of original) assert.equal(runtime.cards.get(card.id)?.attempts, 1);
      console.log("PASS: SIGKILL during two worker tools including a fork, no replay, worker shims retained, sibling claimed, liveness distinct from readiness.");
    } finally { server.stop(true); await runtime.stop(); runtime.cards.close(); }
  } finally { clearTimeout(timeout); child.kill(); release.resolve(); gate.stop(true); fixture.close(); }
}
