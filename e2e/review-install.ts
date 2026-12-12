import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ConfigStore } from "../src/config/store.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";

const fixture = createGitFixture(), { root, git } = fixture;
const tools = join(root, "bin"), home = join(root, "home"), store = new ConfigStore(join(root, "fleet"));
const review = join(home, "review-fixture"), project = store.managedRepoPath("app"), personal = join(root, "personal");
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({}) });
try {
  mkdirSync(tools); mkdirSync(home); mkdirSync(personal);
  fixture.init(personal); git(personal, "commit", "--allow-empty", "-qm", "initial");
  fixture.clone(personal, project);
  git(project, "remote", "add", "no-mistakes", "ssh://other.invalid/old");
  for (const [id, path] of [["app", project], ["personal", personal]] as const) store.upsertRepo({ id, name: id, hostId: "", source: personal, path, baseBranch: "main", cowPaths: [], startupScript: "" });
  for (const bin of ["systemctl", "launchctl"]) writeFileSync(join(tools, bin), `#!/bin/sh\necho "$1" >> "$HOME/service"\n`, { mode: 0o755 });
  const env = { HOME: home, FLEET_HOME: store.fleetHome, PATH: `${tools}:/usr/bin:/bin`, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_EMAIL: "test@example.invalid" };
  const cli = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, resolve("src/cli.ts"), ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { output: out + err, code };
  };
  const install = () => cli("daemon", "install", "--port", String(server.port));
  const path = env.PATH;
  env.PATH = tools;
  const noBinary = await install();
  assert.notEqual(noBinary.code, 0); assert.match(noBinary.output, /Install no-mistakes/);
  env.PATH = path;
  installReviewFixture(tools);
  mkdirSync(review); writeFileSync(join(review, "missing-agent"), "");
  const missing = await install();
  assert.notEqual(missing.code, 0); assert.match(missing.output, /runnable review agent/);
  assert.equal(existsSync(join(home, "service")), false);
  rmSync(join(review, "missing-agent"));
  const settings = join(home, ".no-mistakes", "config.yaml");
  mkdirSync(join(home, ".no-mistakes")); writeFileSync(settings, "agent: pi\n");
  for (let i = 0; i < 2; i++) {
    const result = await install();
    assert.equal(result.code, 0, result.output);
    assert.equal(JSON.parse(result.output).healthy, true);
  }
  assert.ok(existsSync(join(home, "service")));
  const gate = git(project, "remote", "get-url", "no-mistakes");
  assert.ok(gate.startsWith(`${review}/`));
  assert.equal(readFileSync(join(gate, "registered"), "utf8"), "init\n");
  assert.equal(readFileSync(join(review, "running"), "utf8"), "start\n");
  assert.equal(readFileSync(settings, "utf8"), "agent: pi\n");
  assert.equal(git(personal, "remote"), "");
  assert.equal(git(project, "remote", "get-url", "prior-no-mistakes"), "ssh://other.invalid/old");
  rmSync(join(gate, "registered"));
  const id = store.getLocalHost().id;
  const probe = await cli("host", "probe", id);
  assert.notEqual(probe.code, 0); assert.match(probe.output, /gate registration/);
  const bootstrap = await cli("host", "bootstrap", id);
  assert.equal(bootstrap.code, 0, bootstrap.output);
  assert.equal(readFileSync(join(gate, "registered"), "utf8"), "init\n");
  writeFileSync(join(review, "axi-unavailable"), "");
  const unavailable = await install();
  assert.notEqual(unavailable.code, 0); assert.match(unavailable.output, /no-mistakes axi status/);
  console.log("PASS: Fleet install, rerun and bootstrap repair local review without changing personal repos or settings; missing CLI, missing agent and unreachable AXI fail visibly.");
} finally { server.stop(true); fixture.close(); }
