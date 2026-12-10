import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";

if (process.platform !== "darwin") process.exit(0);
const artifacts = join(import.meta.dir, "../artifacts"); mkdirSync(artifacts, { recursive: true });
const home = mkdtempSync(join(artifacts, "fleet-deploy-")), managed = join(home, "repos/fleet-v4"), deploy = join(home, "deploy"), source = join(home, "source");
const label = `fleet.e2e.deploy.${process.pid}`, domain = `gui/${process.getuid!()}`, plist = join(home, "agent.plist"), log = join(home, "logs/deploy.log");
const run = (...cmd: string[]) => { const r = Bun.spawnSync(cmd, { env: { ...process.env, FLEET_HOME: home } }); assert.equal(r.exitCode, 0, r.stderr.toString()); return r.stdout.toString().trim(); };
const git = (cwd: string, ...args: string[]) => run("git", "-C", cwd, ...args);
const until = async (check: () => boolean) => { const end = Date.now() + 30000; while (!check()) { if (Date.now() >= end) assert.fail( existsSync(log) ? readFileSync(log, "utf8") : `no deploy log, queued=${existsSync(join(home, "deploy-queue/update"))}, agent=${label}`); await Bun.sleep(50); } };
const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 60, async fetch() { entered.resolve(); await release.promise; return new Response("Verified"); } });
const freePort = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const port = freePort.port!; freePort.stop(true);
const base = `http://127.0.0.1:${port}`;
const start = () => Bun.spawn([process.execPath, join(import.meta.dir, "mate-restart.ts")], { env: { ...process.env, HOME: home, FLEET_HOME: home, PROOF_PORT: String(port), PROOF_GATE: gate.url.href, PROOF_GRACE: "50" }, stderr: "inherit" });
let daemon: ReturnType<typeof start> | undefined;
try {
  for (const dir of [source, managed, join(home, "logs"), join(home, "deploy-queue")]) mkdirSync(dir, { recursive: true });
  git(source, "init", "-b", "main"); git(source, "config", "user.name", "Deploy proof"); git(source, "config", "user.email", "proof@localhost");
  writeFileSync(join(source, "package.json"), JSON.stringify({ scripts: { typecheck: `${join(import.meta.dir, "../node_modules/.bin/tsc")} --skipLibCheck --noEmit index.ts` } }));
  const commit = (content: string) => { writeFileSync(join(source, "index.ts"), content); git(source, "add", "."); git(source, "commit", "-m", "fixture"); return git(source, "rev-parse", "HEAD"); };
  commit("const version = 1;"); run("git", "clone", source, managed); git(managed, "worktree", "add", "--detach", deploy);
  const target = commit("const version = 2;"); writeFileSync(join(managed, "index.ts"), "dirty");
  writeFileSync(plist, readFileSync(join(import.meta.dir, "../deploy/dev.fleet.v4.deploy.plist"), "utf8").replace("dev.fleet.v4.deploy", label).replace("/Users/yian/.bun/bin/bun", process.execPath).replace("/Users/yian/.fleet-v4/bin/watch.ts", join(import.meta.dir, "../deploy/watch.ts")).replace("<key>ThrottleInterval", `<key>EnvironmentVariables</key><dict><key>FLEET_HOME</key><string>${home}</string><key>PATH</key><string>${process.env.PATH}</string></dict><key>ThrottleInterval`));
  run("launchctl", "bootstrap", domain, plist);
  const inst = await createFleetInstance({ fleetHome: home, startScheduler: false });
  daemon = start(); await until(() => existsSync(join(home, "fleet.pid")));
  const reader = daemon.stdout.getReader(); await reader.read(); reader.releaseLock();
  const reply = fetch(`${base}/api/chats/firstmate/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "Check the host before deploy" }) }).then(r => r.json());
  await Promise.race([entered.promise, Bun.sleep(15000).then(() => { throw Error("reply did not reach gate"); })]);
  const card = inst.cards.create({ mate: "firstmate", project: "fleet-v4", title: "deploy proof", body: "", state: "running" });
  assert(inst.cards.recordWorkerReport(card.id, card.epoch, { status: "merged", summary: "merged fixture" })); inst.cards.close();
  const logs = () => existsSync(log) ? readFileSync(log, "utf8") : "";
  await until(() => logs().includes("requesting restart")); await Bun.sleep(200);
  assert.equal(daemon.exitCode, null); assert.equal(git(managed, "status", "--porcelain"), ""); assert.equal(git(managed, "rev-parse", "main"), target);
  release.resolve(); assert.equal((await reply).message.text, "Host verification finished."); assert.equal(await daemon.exited, 0);
  console.log("Held reply survived the restart request and returned its verified result before the daemon exited.");
  daemon = start(); await until(() => logs().includes(`restarted on ${target}`));
  const invalid = commit('const version: number = "bad";'); run(process.execPath, join(import.meta.dir, "../src/cli.ts"), "deploy");
  await until(() => logs().includes("typecheck failed") && !existsSync(join(home, "deploy-baseline")));
  assert.equal(git(deploy, "rev-parse", "HEAD"), target); assert.equal(git(managed, "rev-parse", "main"), invalid); assert.equal(daemon.exitCode, null); console.log(logs());
} finally {
  release.resolve(); daemon?.kill("SIGKILL"); await daemon?.exited; gate.stop(true); Bun.spawnSync(["launchctl", "bootout", `${domain}/${label}`]); rmSync(home, { recursive: true, force: true });
}
