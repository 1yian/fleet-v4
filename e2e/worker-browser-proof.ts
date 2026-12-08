import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { checkSandboxReadiness, createWorkerExecutionEnv } from "../src/runner/sandbox.ts";
import { screenshot } from "./screenshot.ts";

if (process.argv[2] === "--inside") {
  assert.equal(process.env["FLEET_WORKER_SANDBOX"], "1");
  const canary = process.argv[3]!;
  assert.throws(() => readFileSync(canary), (error: NodeJS.ErrnoException) =>
    process.platform === "linux" ? error.code === "ENOENT" : error.code === "EPERM" || error.code === "EACCES");
  console.info("PASS: credential canary inaccessible");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response('<h1 id="fleet-proof">Fleet worker</h1>', { headers: { "Content-Type": "text/html" } }) });
  try {
    const png = `artifacts/worker-browser-${process.platform}.png`;
    await screenshot(server.url.href, png, "#fleet-proof");
    assert.equal(readFileSync(png).subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    console.info("PASS: loopback page, CDP and PNG; non-loopback access unrestricted by SPEC.md (not tested)");
  } finally { server.stop(true); }
} else {
  assert.notEqual(process.env["FLEET_WORKER_SANDBOX"], "1", "Run from host, not inside a worker");
  const readiness = checkSandboxReadiness();
  assert(readiness.available, `${readiness.tool} unavailable`);
  const worktreePath = realpathSync(process.cwd());
  const fleetHome = mkdtempSync(join(worktreePath, ".browser-proof-"));
  try {
    const secrets = join(fleetHome, "secrets");
    mkdirSync(secrets);
    const canary = join(secrets, "canary");
    writeFileSync(canary, "not a credential");
    const env = createWorkerExecutionEnv({ enabled: true, fleetHome, worktreePath, workspacesRoot: worktreePath, gitCommonDir: null, mainRepoPath: null, shimsDir: join(fleetHome, "shims") });
    console.info(`Launching proof under ${readiness.tool}`);
    const result = await env.exec([process.execPath, import.meta.path, "--inside", canary], { timeout: 60000, onOutput: (data) => { process.stdout.write(data); } }, BACKGROUND_CONTEXT);
    if (!result.ok) throw result.error;
    assert.equal(result.value.exitCode, 0, "worker proof failed");
  } finally { rmSync(fleetHome, { recursive: true, force: true }); }
}
