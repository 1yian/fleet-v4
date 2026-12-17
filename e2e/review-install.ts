import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runHostCheck } from "../src/runner/hosts.ts";
import { ConfigStore } from "../src/config/store.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installReviewFixture, installServiceManagerShims } from "../test-support/reviewFixture.ts";

const fixture = createGitFixture(), { root, git } = fixture;
const tools = join(root, "bin"), home = join(root, "home"), store = new ConfigStore(join(root, "fleet"));
const review = join(home, "review-fixture"), project = store.managedRepoPath("app"), personal = join(root, "personal");
const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), servicePort = probe.port;
probe.stop(true);
const servicePid = join(home, "service.pid");
try {
  mkdirSync(tools); mkdirSync(home); mkdirSync(personal);
  fixture.init(personal); git(personal, "commit", "--allow-empty", "-qm", "initial");
  fixture.clone(personal, project);
  git(project, "remote", "add", "no-mistakes", "ssh://other.invalid/old");
  git(project, "update-ref", "refs/remotes/no-mistakes/inherited", "HEAD"); git(project, "config", "remote.no-mistakes.tagOpt", "--no-tags");
  for (const [id, path] of [["app", project], ["personal", personal]] as const) store.upsertRepo({ id, name: id, hostId: "", source: personal, path, baseBranch: "main", cowPaths: [], startupScript: "" });
  installServiceManagerShims(tools);
  const identity = "[user]\n\tname = Test\n\temail = test@example.invalid\n", installerConfig = join(root, "installer.gitconfig");
  writeFileSync(installerConfig, identity);
  const env: Record<string, string> = { HOME: home, FLEET_HOME: store.fleetHome, PATH: `${tools}:/usr/bin:/bin`, GIT_CONFIG_GLOBAL: installerConfig, GIT_CONFIG_NOSYSTEM: "1" };
  const cli = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, resolve("src/cli.ts"), ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { output: out + err, code };
  };
  const install = () => cli("daemon", "install", "--port", String(servicePort));
  const path = env.PATH!;
  env.PATH = tools;
  const noBinary = await install();
  assert.notEqual(noBinary.code, 0); assert.match(noBinary.output, /Install no-mistakes/);
  env.PATH = path;
  installReviewFixture(tools);
  mkdirSync(review); writeFileSync(join(review, "missing-agent"), "");
  const missing = await install();
  assert.notEqual(missing.code, 0); assert.match(missing.output, /runnable review agent/);
  assert.equal(existsSync(servicePid), false);
  rmSync(join(review, "missing-agent"));
  const noIdentity = await install();
  assert.notEqual(noIdentity.code, 0); assert.match(noIdentity.output, /service cannot run local review.*Git author/s);
  writeFileSync(join(home, ".gitconfig"), identity);
  const settings = join(home, ".no-mistakes", "config.yaml");
  mkdirSync(join(home, ".no-mistakes")); writeFileSync(settings, "agent: pi\n");
  for (let i = 0; i < 2; i++) {
    const result = await install();
    assert.equal(result.code, 0, result.output);
    assert.equal(JSON.parse(result.output).healthy, true);
    const report = await (await fetch(`http://127.0.0.1:${servicePort}/api/diagnostics`)).json() as { diagnostics: { hosts: { hostId: string; reachable: boolean; error?: string }[] } };
    const local = report.diagnostics.hosts.find((h) => h.hostId === store.getLocalHost().id);
    assert.ok(local?.reachable && !local.error, `Installed Fleet service reports local review as unavailable: ${local?.error}`);
  }
  assert.ok(existsSync(servicePid));
  const localId = store.getLocalHost().id, localProbe = async (query = "") => ((await (await fetch(`http://127.0.0.1:${servicePort}/api/diagnostics${query}`)).json()) as { diagnostics: { hosts: { hostId: string; error?: string }[] } }).diagnostics.hosts.find((h) => h.hostId === localId);
  rmSync(join(review, "running"));
  await Bun.sleep(31_000);
  writeFileSync(join(review, "slow"), "");
  const expired = Promise.all([localProbe(), localProbe()]);
  await Bun.sleep(500);
  const watch = runHostCheck(store.getLocalHost(), `curl --fail --silent --show-error -o /dev/null http://127.0.0.1:${servicePort}/api/bootstrap`, 15_000);
  assert.equal(await Promise.race([watch.then((check) => check.ok), expired.then(() => false)]), true, "The board watch must pass before the slow review finishes");
  const liveness = await cli("daemon", "status");
  assert.equal(JSON.parse(liveness.output).healthy, true, "A slow review check made the running service look down");
  for (const host of await expired) assert.match(host?.error ?? "", /daemon/, "Settings data kept reporting stale review readiness after the reviewer stopped");
  assert.equal(readFileSync(join(review, "slow"), "utf8"), "check\n", "Concurrent readers share the expired check");
  rmSync(join(review, "slow"));
  writeFileSync(join(review, "running"), "start\n");
  const fresh = await localProbe("?probe=true");
  assert(fresh && !fresh.error, "Re-check must bypass the cached warning after recovery");
  const spare = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), otherPort = spare.port;
  spare.stop(true);
  writeFileSync(join(home, "shim-fail"), "restart bootstrap");
  const rejected = await cli("daemon", "install", "--port", String(otherPort));
  rmSync(join(home, "shim-fail"));
  assert.notEqual(rejected.code, 0); assert.match(rejected.output, /(systemctl restart|launchctl bootstrap) failed/);
  const stopService = () => { try { process.kill(Number(readFileSync(servicePid, "utf8")), "SIGTERM"); } catch {} };
  stopService();
  await Bun.sleep(1000);
  for (const reported of ["1", "0"]) {
    writeFileSync(join(home, "shim-main-pid"), reported);
    const unconfirmed = await install();
    rmSync(join(home, "shim-main-pid"));
    assert.notEqual(unconfirmed.code, 0, `manager reporting ${reported}`); assert.match(unconfirmed.output, /did not start at/);
  }
  try { process.kill(Number(readFileSync(servicePid, "utf8")), "SIGKILL"); } catch {}
  await Bun.sleep(1000);
  const impostor = Bun.serve({ hostname: "127.0.0.1", port: servicePort, fetch: (req) => new URL(req.url).pathname === "/api/service-check" ? Response.json({ pid: process.pid, hostId: localId, error: null }) : Response.json({ ok: true }) });
  const hijacked = await install();
  impostor.stop(true);
  try { process.kill(Number(readFileSync(servicePid, "utf8")), "SIGKILL"); } catch {}
  await Bun.sleep(1000);
  assert.notEqual(hijacked.code, 0); assert.match(hijacked.output, /did not start at|answered by another process/);
  const gate = git(project, "remote", "get-url", "no-mistakes");
  assert.ok(gate.startsWith(`${review}/`));
  assert.equal(readFileSync(join(gate, "registered"), "utf8"), "init\n");
  assert.equal(readFileSync(join(review, "running"), "utf8"), "start\n");
  assert.equal(readFileSync(settings, "utf8"), "agent: pi\n");
  assert.equal(git(personal, "remote"), "");
  assert.equal(git(project, "remote"), "no-mistakes\norigin");
  assert.equal(git(project, "rev-parse", "refs/remotes/no-mistakes/inherited"), git(project, "rev-parse", "HEAD"));
  assert.equal(git(project, "config", "remote.no-mistakes.tagOpt"), "--no-tags");
  git(project, "update-ref", "refs/remotes/no-mistakes/keep", "HEAD"); git(project, "config", "remote.no-mistakes.tagOpt", "--no-tags");
  rmSync(join(gate, "registered"));
  const id = store.getLocalHost().id;
  const probe = await cli("host", "probe", id);
  assert.notEqual(probe.code, 0, probe.output); assert.match(probe.output, /gate registration/);
  const bootstrap = await cli("host", "bootstrap", id);
  assert.equal(bootstrap.code, 0, bootstrap.output);
  assert.equal(readFileSync(join(gate, "registered"), "utf8"), "init\n");
  assert.equal(git(project, "remote"), "no-mistakes\norigin");
  assert.equal(git(project, "remote", "get-url", "no-mistakes"), gate);
  assert.equal(git(project, "rev-parse", "refs/remotes/no-mistakes/keep"), git(project, "rev-parse", "HEAD"));
  assert.equal(git(project, "config", "remote.no-mistakes.tagOpt"), "--no-tags");
  const remotesBefore = git(project, "remote", "-v");
  const ghost = await cli("host", "bootstrap", "ghost");
  assert.notEqual(ghost.code, 0); assert.match(ghost.output, /Unknown machine 'ghost'/);
  assert.equal(git(project, "remote", "-v"), remotesBefore);
  writeFileSync(join(review, "axi-unavailable"), "");
  const unavailable = await install();
  assert.notEqual(unavailable.code, 0); assert.match(unavailable.output, /no-mistakes axi status/);
  console.log("PASS: Fleet install, rerun and bootstrap repair local review without changing personal repos or settings; missing CLI, missing agent, an identity only the installer sees and unreachable AXI fail visibly.");
} finally {
  try { process.kill(Number(readFileSync(servicePid, "utf8")), "SIGKILL"); } catch {}
  fixture.close();
}
