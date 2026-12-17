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
const ssh = Bun.which("ssh"), python = Bun.which("python3");
assert(ssh && python, "ssh and python3 are required to measure transmitted bytes");
const root = mkdtempSync(join(tmpdir(), "fleet-remote-"));
const log = join(root, "calls"), byteLog = join(root, "bytes");
const countBytes = `
import os, subprocess, sys

with subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE) as ssh:
    count = 0
    try:
        while True:
            chunk = os.read(0, 65536)
            if not chunk: break
            count += ssh.stdin.write(chunk)
        ssh.stdin.close()
    except BrokenPipeError:
        pass
    code = ssh.wait()
    with open(os.environ['FLEET_BENCH_BYTE_LOG'], 'a') as log:
        print(count, file=log)
    sys.exit(code)
`;
writeFileSync(join(root, "ssh"), `#!/bin/sh
printf x >> ${shellQuote(log)}
if [ -n "$FLEET_BENCH_BYTE_LOG" ]; then exec ${shellQuote(python)} -c ${shellQuote(countBytes)} ${shellQuote(ssh)} "$@"; fi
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
const dir = await remote('mktemp -d "${TMPDIR:-/tmp}/fleet-bench.XXXXXXXX"');
assert.match(dir, /^\/.*\/fleet-bench\.\w+$/u);
try {
  const peer = await remote("hostname");
  console.log(JSON.stringify({ from: hostname(), to: peer, ms: "wall" }));
  await measure("command", 11, async i => { assert.equal(await remote(`echo ${i}`), String(i)); });
  await measure("concurrent probes x4", 5, async () => {
    const probes = await Promise.all(Array.from({ length: 4 }, () => probeHost(host)));
    for (const p of probes) {
      assert(p.reachable, p.error);
      assert.equal(p.hostname, peer);
    }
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
  const sync = (path = dir) => transferBranch({ host: local, path: root }, { host, path }, "main");
  const verify = async (path = dir) => { assert.equal(await remote(`git -C ${shellQuote(path)} rev-parse refs/heads/main`), git("rev-parse", "HEAD")); };
  const measuredSync = async (path: string) => {
    writeFileSync(byteLog, "");
    const start = performance.now();
    process.env.FLEET_BENCH_BYTE_LOG = byteLog;
    try { await sync(path); } finally { delete process.env.FLEET_BENCH_BYTE_LOG; }
    const ms = Math.round(performance.now() - start);
    const bytes = readFileSync(byteLog, "utf8").trim().split("\n").reduce((sum, line) => sum + Number(line), 0);
    assert(bytes > 0, "Expected a nonempty transfer");
    await verify(path);
    return { ms, bytes };
  };
  commit(0);
  await remote(`git init -q -b fleet-cache ${shellQuote(dir)}`);
  await measure("initial 4MiB", 1, () => sync());
  await verify();
  await measure("unchanged", 5, () => sync());
  const pairs = [];
  for (let i = 1; i <= 5; i++) {
    commit(i);
    const fullPath = `${dir}/full-${i}`;
    await remote(`git init -q -b fleet-cache ${shellQuote(fullPath)}`);
    const delta = await measuredSync(dir), full = await measuredSync(fullPath);
    pairs.push({ delta, full });
    assert(full.bytes >= 4 * 1024 * 1024, "Full transfer must include the incompressible base fixture");
    if (process.env.FLEET_BENCH_BASELINE !== "1") assert(delta.bytes < full.bytes / 10, `Expected a delta, sent ${delta.bytes} of ${full.bytes} bytes`);
  }
  const median = (samples: number[]) => samples.toSorted((a, b) => a - b)[2];
  console.log(JSON.stringify({ name: "incremental 4KiB", p50: median(pairs.map(p => p.delta.ms)), deltaBytesP50: median(pairs.map(p => p.delta.bytes)), fullBytesP50: median(pairs.map(p => p.full.bytes)), pairs }));
  await remote(`git -C ${shellQuote(dir)} checkout -q main`);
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
  await remote(`printf %s ${replacement} > ${shellQuote(`${dir}/sample`)}`);
  assert.equal(getOrThrow(await env.readTextFile("sample", ctx)), replacement);
} finally {
  await remote(`rm -rf ${shellQuote(dir)}`);
  rmSync(root, { recursive: true, force: true });
}
