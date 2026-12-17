import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { HostConfigSchema } from "../src/config/schema.ts";
import { createRemoteWorkerExecutionEnv, probeHost, runOnHost, shellQuote } from "../src/runner/hosts.ts";
import { transferBranch } from "../src/runner/worktree.ts";

const sshTarget = process.env.FLEET_BENCH_SSH;
assert(sshTarget, "Set FLEET_BENCH_SSH to the remote SSH alias");
const local = HostConfigSchema.parse({ id: "local", label: "Local" });
const host = { ...local, id: "remote", label: "Remote", sshTarget };
const ssh = Bun.which("ssh")!;
const root = mkdtempSync(join(tmpdir(), "fleet-remote-"));
const log = join(root, "calls");
writeFileSync(join(root, "ssh"), `#!/bin/sh
printf x >> ${shellQuote(log)}
exec ${shellQuote(ssh)} "$@"
`, { mode: 0o700 });
process.env.PATH = `${root}:${process.env.PATH}`;
const remote = async (cmd: string) => {
  const result = await runOnHost(host, cmd);
  assert(result.ok, result.stderr);
  return result.stdout.trim();
};
const git = (...args: string[]) => {
  const p = Bun.spawnSync(["git", "-C", root, ...args]);
  assert.equal(p.exitCode, 0, p.stderr.toString());
  return p.stdout.toString().trim();
};
const measure = async (name: string, count: number, run: (i: number) => Promise<void>) => {
  const samples: number[] = [];
  writeFileSync(log, "");
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    await run(i);
    samples.push(Math.round((performance.now() - start) * 10) / 10);
  }
  const sorted = samples.toSorted((a, b) => a - b);
  console.log(JSON.stringify({ name, count, p50: sorted[Math.ceil(count / 2) - 1], p95: sorted[Math.ceil(count * .95) - 1], sshClients: readFileSync(log).length, samples }));
};
const dir = await remote("mktemp -d /tmp/fleet-bench.XXXXXXXX");
assert.match(dir, /^\/tmp\/fleet-bench\.\w+$/u);
try {
  const peer = await remote("hostname");
  console.log(JSON.stringify({ from: hostname(), to: peer, ms: "wall" }));
  await measure("command", 11, async i => { assert.equal(await remote(`echo ${i}`), String(i)); });
  await measure("concurrent probes x4", 5, async () => {
    const probes = await Promise.all(Array.from({ length: 4 }, () => probeHost(host)));
    for (const p of probes) assert.equal(p.hostname, peer);
  });
  git("init", "-b", "main");
  git("config", "user.name", "Fleet Bench");
  git("config", "user.email", "bench@example.invalid");
  writeFileSync(join(root, "base"), randomBytes(4 * 1024 * 1024));
  const file = join(root, "sample");
  const commit = (i: number) => {
    writeFileSync(file, randomBytes(4096));
    git("add", "sample", "base");
    git("commit", "-qm", `sample ${i}`);
  };
  const sync = () => transferBranch({ host: local, path: root }, { host, path: dir }, "main");
  const verify = async () => { assert.equal(await remote(`git -C ${dir} rev-parse refs/heads/main`), git("rev-parse", "HEAD")); };
  commit(0);
  await remote(`git init -q -b fleet-cache ${dir}`);
  await measure("initial 4MiB", 1, sync);
  await verify();
  await measure("unchanged", 5, sync);
  const deltas: number[] = [];
  for (let i = 1; i <= 5; i++) {
    commit(i);
    const start = performance.now();
    await sync();
    deltas.push(Math.round(performance.now() - start));
    await verify();
  }
  console.log(JSON.stringify({ name: "incremental 4KiB", p50: deltas.toSorted((a, b) => a - b)[2], samples: deltas }));
  await remote(`git -C ${dir} checkout -q main`);
  const env = createRemoteWorkerExecutionEnv({ host, worktreePath: dir });
  const expected = readFileSync(file);
  await measure("openBinaryReader 4KiB", 15, async () => {
    const reader = getOrThrow(await env.openBinaryReader("sample", undefined, ctx));
    assert.equal(getOrThrow(await reader.info(ctx)).size, expected.length);
    assert(expected.equals(getOrThrow(await reader.read(0, expected.length, ctx))));
    await reader.close(ctx);
  });
  await measure("stat", 11, async () => { assert.equal(getOrThrow(await env.fileInfo("sample", ctx)).size, expected.length); });
  const replacement = randomBytes(100).toString("hex");
  await remote(`printf %s ${replacement} > ${dir}/sample`);
  assert.equal(getOrThrow(await env.readTextFile("sample", ctx)), replacement);
} finally {
  await remote(`rm -rf ${dir}`);
  rmSync(root, { recursive: true, force: true });
}
