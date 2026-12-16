import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chromium } from "playwright";
import { findChromeBinary } from "./cdp.ts";
import { createFleetInstance } from "../src/cli.ts";
import { HostConfigSchema } from "../src/config/schema.ts";
import { ConfigStore } from "../src/config/store.ts";
import { createFleetBashTool, ShellJobManager } from "../src/harness/bashTool.ts";
import { runOnHost } from "../src/runner/hosts.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const executablePath = findChromeBinary();
mkdirSync("artifacts", { recursive: true });
const git = createGitFixture(resolve("artifacts")), home = join(git.root, "fleet"), bin = join(git.root, "bin");
installReviewFixture(bin);
const sshLog = join(git.root, "ssh-argv.log"), procLog = join(git.root, "remote-proc-argv.log"), wrap = join(git.root, "wrap");
mkdirSync(wrap);
for (const [name, real] of [["sh", "/bin/sh"], ["base64", "/usr/bin/base64"]] as const) {
  writeFileSync(join(wrap, name), `#!/bin/sh\nprintf '${name} %s\\n' "$@" >> ${JSON.stringify(procLog)}\nexec ${real} "$@"\n`);
  chmodSync(join(wrap, name), 0o755);
}
writeFileSync(join(bin, "ssh"), `#!/bin/sh
for a; do last="$a"; done
printf '%s\\n' "$@" >> ${JSON.stringify(sshLog)}
last=$(printf %s "$last" | sed -e 's#^/bin/sh -lc#${wrap}/sh -lc#' -e 's#base64 -d#${wrap}/base64 -d#g')
[ -z "$FAKE_SSH_BREAK_BASE64" ] || last=$(printf %s "$last" | sed 's#${wrap}/base64 -d#false#g')
exec /bin/sh -c "$last"
`);
chmodSync(join(bin, "ssh"), 0o755);
Object.assign(process.env, { HOME: git.root, REVIEW_HOME: git.root, PATH: `${bin}:${process.env.PATH}` });
new ConfigStore(home).update({ piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
const value = crypto.randomUUID() + "1234", notes = "Read my personal inbox with mailctl.\nAsk before sending a reply.";
const observations = new Map<string, { prompt: string; output: string }>();
const projectOnly = crypto.randomUUID().slice(0, 12);
const liveReady = join(git.root, "live-ready"), liveGo = join(git.root, "live-go"), gapGo = join(git.root, "gap-go");
const gapValue = crypto.randomUUID() + "5678";
let gapRedacted = "";
const runtime = await createFleetInstance({
  fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 600_000,
  beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
    scenario(text, round, { systemText, lastToolResult }) {
      const role = systemText.includes("Proactive Dreamer") ? "dreamer" : text.match(/SOURCE_CHECK_(\w+)/u)?.[1];
      if (!role || !systemText.includes("<role>")) return;
      if (role === "gap") {
        if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: `echo "$GAP_KEY start"; while [ ! -e ${gapGo} ]; do sleep 0.1; done; seq 1 3000; echo "$GAP_KEY Continue?"`, wait: 0 })], { stopReason: "toolUse" });
        if (round === 1) {
          runtime.secretStore.deleteSource("GAP_KEY"); runtime.configStore.deleteSource("gap");
          gapRedacted = runtime.scrubber.scrubText(gapValue);
          writeFileSync(gapGo, "");
          return fauxAssistantMessage([fauxToolCall("bash", { jobId: lastToolResult.match(/bg-\d+/u)![0], wait: 30 })], { stopReason: "toolUse" });
        }
        observations.set(role, { prompt: systemText, output: lastToolResult });
        return fauxAssistantMessage("Checked sources.");
      }
      const command = role === "live" ? `touch ${liveReady}; while [ ! -e ${liveGo} ]; do sleep 0.1; done; echo "$MAIL_KEY after"` : `${role === "chat" ? "" : "seq 1 3000; "}echo "lengths=\${#MAIL_KEY},\${#BOOK_KEY},\${#PROJ_ONLY},\${#ORPHAN_KEY}"; echo "$MAIL_KEY Continue?"`;
      if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
      if (round === 1) observations.set(role, { prompt: systemText, output: lastToolResult });
      if (role === "worker" && round === 1) return fauxAssistantMessage([fauxToolCall("bash", { command: 'fleet-worker report --status done --summary "Source check complete"' })], { stopReason: "toolUse" });
      return fauxAssistantMessage("Checked sources.");
    },
  }),
});
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const base = `http://127.0.0.1:${server.port}`;
async function request(path: string, body?: object, method = body ? "POST" : "GET") {
  const response = await fetch(`${base}/api/${path}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const text = await response.text();
  assert(!text.includes(value), `Secret leaked in ${path}`);
  assert(response.ok, `${path} returned ${response.status}`);
  return JSON.parse(text);
}
try {
  await runtime.sendChatMessage("firstmate", "SOURCE_CHECK_empty");
  assert(observations.has("empty") && !observations.get("empty")!.prompt.includes("<sources>"));
  const mail = { name: "Personal mail", notes, newSecret: { name: "MAIL_KEY", value } };
  const { source } = await request("sources", mail);
  assert.equal(source.id, "personal-mail");
  const second = await request("sources", { name: "Personal mail", secrets: ["MAIL_KEY"] });
  assert.equal(second.source.id, "personal-mail-2");
  assert.deepEqual(second.source.secrets, []);
  await request("sources/personal-mail-2", undefined, "DELETE");
  assert.equal((await request("bootstrap")).sourceSecrets[0].masked, "••••1234");
  assert.equal((await fetch(`${base}/api/sources`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Dup", newSecret: { name: "MAIL_KEY", value: crypto.randomUUID() } }) })).status, 409);
  assert(!readFileSync(runtime.configStore.configPath, "utf8").includes(value));
  await request("secrets", { scope: "sources", name: "PROJ_ONLY", value: projectOnly });
  assert.deepEqual((await request("bootstrap")).sourceSecrets.map((s: { name: string }) => s.name), ["MAIL_KEY"]);
  assert.deepEqual((await request("secrets?scope=sources")).secrets.map((s: { name: string }) => s.name), ["PROJ_ONLY"]);
  assert.equal(new ConfigStore(home).get().sources[0]?.notes, notes);
  await request("sources", { name: "Reading list", newSecret: { name: "BOOK_KEY", value: crypto.randomUUID() } });
  for (const name of ["MAIL_KEY", "BOOK_KEY"]) await request("secrets", { scope: "global", name, value: crypto.randomUUID().slice(0, 10) });
  await request("secrets", { scope: "demo", name: "BOOK_KEY", value: crypto.randomUUID().slice(0, 20) });
  await runtime.sendChatMessage("firstmate", "SOURCE_CHECK_firstmate");
  await runtime.runProactiveDreamer("daily");
  const repo = join(git.root, "demo");
  mkdirSync(repo); git.init(repo); git.git(repo, "commit", "--allow-empty", "-m", "init");
  await runtime.addOrCloneRepo({ id: "demo", name: "Demo", source: repo, useDirectPath: true });
  runtime.secretStore.setSource("ORPHAN_KEY", crypto.randomUUID());
  const card = runtime.cards.create({ title: "Source check", body: "SOURCE_CHECK_worker", mate: "firstmate", project: "demo", state: "queued" });
  await runtime.runWorkerCard(runtime.cards.claimCard(card.id)!);
  for (const role of ["firstmate", "dreamer", "worker"]) {
    const seen = observations.get(role);
    assert(seen, `Missing ${role} tool call`);
    const section = seen.prompt.split("<sources>")[1]?.split("</sources>")[0];
    assert(section?.includes("Personal mail") && section.includes("MAIL_KEY") && section.includes("Ask before sending a reply."));
    assert(!seen.prompt.includes(value) && !seen.output.includes(value));
    assert(seen.output.includes(role === "worker" ? "lengths=40,20,0,0" : "lengths=40,36,0,0"), `${role} bash precedence, project scope and unlinked credentials`);
    const spill = seen.output.match(/\/\S*fleet-bash-[0-9a-f-]+\.log/u)?.[0];
    assert(spill && existsSync(spill), `${role} output spill path`);
    assert.equal(statSync(spill).mode & 0o077, 0, `${role} spill is private`);
    const spilled = readFileSync(spill, "utf8");
    assert(!spilled.includes(value) && spilled.includes("[REDACTED:MAIL_KEY]"), `${role} spill is redacted once the job ends`);
    assert(seen.output.includes("[REDACTED:MAIL_KEY] Continue?"));
    assert(seen.output.includes("interactive prompt"));
    console.log(`PASS: ${role} sees current source notes and secret names, bash applies scope precedence, echoed value is masked.`);
  }
  await runtime.sendChatMessage("firstmate", "SOURCE_CHECK_chat");
  assert(JSON.stringify(await request("chats/firstmate")).includes("[REDACTED:MAIL_KEY]"));
  await request("bootstrap");
  for (const file of readdirSync(join(home, "harness"))) if (file.startsWith("durable.db")) assert(!readFileSync(join(home, "harness", file)).includes(value), `Unmasked tool output in ${file}`);
  runtime.secretStore.deleteSource("ORPHAN_KEY");
  const live = runtime.sendChatMessage("firstmate", "SOURCE_CHECK_live");
  for (let i = 0; !existsSync(liveReady); i++) { assert(i < 200, "live job never started"); await Bun.sleep(50); }
  await request("sources/personal-mail", undefined, "DELETE");
  assert.equal(runtime.scrubber.scrubText(value), "[REDACTED:MAIL_KEY]", "running job keeps its credential redacted after deletion");
  writeFileSync(liveGo, "");
  await live;
  assert(observations.get("live")!.output.includes("[REDACTED:MAIL_KEY] after") && !observations.get("live")!.output.includes(value));
  assert.equal(runtime.scrubber.scrubText(value), value, "redaction ends with the running job");
  assert(!readFileSync(join(runtime.secretStore.secretsDir, "sources.json"), "utf8").includes(value));
  assert(!readFileSync(runtime.secretStore.vaultPath, "utf8").includes(value));
  const lone = await fetch(`${base}/api/sources`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Broken", newSecret: { name: "BROKEN_KEY", value: "abc\uD800def" } }) });
  assert.equal(lone.status, 400);
  assert.deepEqual((await request("bootstrap")).config.sources.map((s: { name: string }) => s.name), ["Reading list"]);
  assert.equal(runtime.scrubber.scrubText("plain text"), "plain text");
  for (const name of ["FLEET_API_URL", "PATH"]) {
    const reserved = await fetch(`${base}/api/sources`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Reserved", newSecret: { name, value: crypto.randomUUID() } }) });
    assert.equal(reserved.status, 400, `${name} is reserved`);
  }
  await request("sources", { name: "Gap", newSecret: { name: "GAP_KEY", value: gapValue } });
  await runtime.sendChatMessage("firstmate", "SOURCE_CHECK_gap");
  assert.equal(gapRedacted, "[REDACTED:GAP_KEY]", "a yielded job keeps its credential redacted between polls");
  const gapSeen = observations.get("gap")!.output;
  assert(!gapSeen.includes(gapValue) && gapSeen.includes("[REDACTED:GAP_KEY] Continue?"));
  const gapSpill = gapSeen.match(/\/\S*fleet-bash-[0-9a-f-]+\.log/u)?.[0];
  assert(gapSpill && !readFileSync(gapSpill, "utf8").includes(gapValue) && readFileSync(gapSpill, "utf8").includes("[REDACTED:GAP_KEY] start"), "retired credential is not recoverable from the spill");
  assert.equal(runtime.scrubber.scrubText(gapValue), gapValue, "redaction ends with the job");
  const directValue = `${crypto.randomUUID()}-direct`, directEcho: string[] = [];
  const directTool = createFleetBashTool({
    jobs: new ShellJobManager(),
    resolveContext: () => ({ cwd: git.root, env: { ...process.env, DIRECT_KEY: directValue } as Record<string, string>, scrub: runtime.scrubber.scrubText, holdSecrets: () => runtime.secretStore.lease({ DIRECT_KEY: directValue }) }),
  });
  const direct = await directTool.execute({ command: 'echo "$DIRECT_KEY Continue?"' }, { conversationId: "direct", callId: "direct", agent: async () => undefined, output: (chunk: string | Uint8Array) => { directEcho.push(String(chunk)); }, retainedOutput: () => ({ text: directEcho.join(""), truncated: false }), diagnostic() {} } as never, {} as never) as { structuredOutput: { output: string; stdinHint?: string } };
  assert(!JSON.stringify(direct).includes(directValue), "structured output and prompt hint omit the credential");
  assert(direct.structuredOutput.output.includes("[REDACTED:DIRECT_KEY] Continue?") && direct.structuredOutput.stdinHint?.includes("[REDACTED:DIRECT_KEY]"));
  await request("sources/reading-list/secrets/BOOK_KEY", undefined, "DELETE");
  assert.deepEqual((await request("sources")).sources, [{ id: "reading-list", name: "Reading list", notes: "", secrets: [] }]);
  await request("sources/reading-list", undefined, "DELETE");
  assert.deepEqual((await request("bootstrap")).sourceSecrets, []);
  await runtime.sendChatMessage("firstmate", "SOURCE_CHECK_gone");
  assert(observations.get("gone")!.output.includes("lengths=0,0,0,0"), "deleted source secrets leave new shells");
  assert(!observations.get("gone")!.output.includes(value));
  if (process.getuid?.() !== 0) {
    const post = (body: object) => fetch(`${base}/api/sources`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const sourcesFile = join(runtime.secretStore.secretsDir, "sources.json");
    chmodSync(runtime.secretStore.secretsDir, 0o500);
    const failedWrite = await post({ name: "Failing", newSecret: { name: "FAIL_KEY", value: crypto.randomUUID() } });
    chmodSync(runtime.secretStore.secretsDir, 0o700);
    assert.equal(failedWrite.status, 500);
    assert.deepEqual((await request("bootstrap")).sourceSecrets, []);
    assert.deepEqual((await request("sources")).sources, []);
    assert.deepEqual(JSON.parse(readFileSync(sourcesFile, "utf8")), {});
    await request("sources", { name: "Retry", newSecret: { name: "RETRY_KEY", value: crypto.randomUUID() } });
    chmodSync(runtime.secretStore.secretsDir, 0o500);
    const failedDelete = await fetch(`${base}/api/sources/retry`, { method: "DELETE" });
    chmodSync(runtime.secretStore.secretsDir, 0o700);
    assert.equal(failedDelete.status, 500);
    assert.deepEqual((await request("sources")).sources.map((x: { secrets: string[] }) => x.secrets), [["RETRY_KEY"]]);
    assert.deepEqual((await request("bootstrap")).sourceSecrets.map((x: { name: string }) => x.name), ["RETRY_KEY"]);
    await request("sources/retry", undefined, "DELETE");
    assert.deepEqual((await request("bootstrap")).sourceSecrets, []);
    assert.deepEqual((await request("sources")).sources, []);
  }
  const remote = HostConfigSchema.parse({ id: "remote", label: "Remote", sshTarget: "fake-host" });
  const psFile = join(git.root, "remote-ps.log"), ranFile = join(git.root, "remote-ran");
  const probe = `printf %s "$MAIL_KEY|$_fleet_env|$FLEET_ENV_B64"; cat; ps -ww -eo args= > ${psFile}`;
  const sshVia = async (kind: "host" | "bash", secret: string, command = probe) => {
    writeFileSync(sshLog, ""); writeFileSync(procLog, ""); rmSync(psFile, { force: true });
    const env = { MAIL_KEY: secret, _fleet_env: "scratch-ok", FLEET_ENV_B64: "legacy-ok" };
    let out: string, ok: boolean;
    if (kind === "host") {
      const result = await runOnHost(remote, command, { cwd: git.root, env, stdin: new Blob(["piped input"]) });
      out = result.stdout; ok = result.ok;
    } else {
      const job = new ShellJobManager().start(`ssh-${secret}`, command, { cwd: git.root, env, sshHost: remote }, 20);
      await job.waitForSlice({ waitSliceSeconds: 20, waitSliceReason: "wait_slice", idleYieldSeconds: null } as never, { output() {} } as never);
      out = job.recentOutput; ok = job.exitCode === 0;
    }
    return { out, ok, argv: readFileSync(sshLog, "utf8"), procs: readFileSync(procLog, "utf8"), ps: existsSync(psFile) ? readFileSync(psFile, "utf8") : "" };
  };
  const secretA = `${crypto.randomUUID()}-alpha`, secretB = `${crypto.randomUUID()}-bravo`;
  for (const kind of ["host", "bash"] as const) {
    const [first, second] = [await sshVia(kind, secretA), await sshVia(kind, secretB)];
    const piped = kind === "host" ? "piped input" : "";
    assert.equal(first.out.split("\n")[0], `${secretA}|scratch-ok|legacy-ok${piped}`, `${kind} SSH env arrives intact`);
    assert.equal(second.out.split("\n")[0], `${secretB}|scratch-ok|legacy-ok${piped}`);
    assert.equal(first.argv, second.argv, `${kind} SSH client argv does not depend on the secret`);
    assert(first.procs.includes("sh -lc") && first.procs.includes("base64 -d"), `${kind} loader processes captured`);
    assert.equal(first.procs, second.procs, `${kind} loader process argv does not depend on the secret`);
    for (const [secret, seen] of [[secretA, first], [secretB, second]] as const) {
      for (const needle of [secret, Buffer.from(secret).toString("base64"), Buffer.from(`export MAIL_KEY='${secret}'`).toString("base64").slice(0, 24)]) {
        assert(!seen.argv.includes(needle) && !seen.procs.includes(needle) && !seen.ps.includes(needle), `${kind} SSH argv and remote process list omit secret-derived bytes`);
      }
    }
    assert(first.ps.length > 0, `${kind} remote process list captured`);
  }
  process.env.FAKE_SSH_BREAK_BASE64 = "1";
  for (const kind of ["host", "bash"] as const) {
    const failed = await sshVia(kind, secretA, `touch ${ranFile}`);
    assert(!failed.ok && !existsSync(ranFile), `${kind} SSH command does not run when credential setup fails`);
  }
  delete process.env.FAKE_SSH_BREAK_BASE64;
  console.log("PASS: slug collision, persisted config, per-source secrets, project scope isolation, private spill, SSH env off argv, running-job redaction, unlinked credentials, write-only API and transcript.");
  const browser = await chromium.launch({ executablePath });
  try {
    const desktop = { width: 1440, height: 900 }, phone = { width: 390, height: 844 };
    const page = await browser.newPage({ viewport: desktop, reducedMotion: "reduce" });
    page.setDefaultTimeout(10_000);
    page.on("dialog", (dialog) => dialog.accept());
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const open = async () => { await page.goto(base); await button("Settings").click(); await button("Sources").click(); };
    const capture = async (state: string) => {
      await page.mouse.move(1, 1);
      for (const viewport of [phone, desktop]) {
        await page.setViewportSize(viewport);
        assert(await page.locator("section").evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
        if (!process.argv.includes("--shots")) continue;
        for (const theme of ["light", "dark"]) {
          if (viewport === phone) await button("Open navigation").click();
          await page.getByTitle(`Switch to ${theme} mode`).filter({ visible: true }).click();
          if (viewport === phone) await button("Close navigation").click();
          await page.mouse.move(1, 1);
          await page.screenshot({ path: `artifacts/sources/${state}-${viewport.width}-${theme}.png`, animations: "disabled" });
        }
      }
    };
    await open();
    await page.getByText("No sources yet").waitFor();
    await capture("empty");
    await button("Add source").click();
    await page.getByLabel("Name", { exact: true }).fill("Mail");
    await page.getByLabel("Notes").fill("Check my inbox.");
    await button("Save").click();
    await button("Edit Mail").click();
    await page.getByLabel("Name", { exact: true }).fill("Personal mail");
    await page.getByLabel("Notes").fill(notes);
    await button("Add secret").click();
    await page.getByLabel("Secret name").fill("MAIL_KEY");
    await capture("new-secret");
    await page.locator('input[type="password"]').fill(value);
    const response = page.waitForResponse((r) => r.url().endsWith("/api/sources") && r.request().method() === "POST");
    await button("Save").click();
    assert(!(await (await response).text()).includes(value));
    await page.getByText("••••1234").waitFor();
    await button("Add source").click();
    await page.getByLabel("Name", { exact: true }).fill("Household calendar");
    await page.getByLabel("Notes").fill("Open the calendar in the browser. Check for conflicts before booking anything.");
    await button("Save").click();
    await button("Edit Household calendar").waitFor();
    await open();
    await page.getByText("••••1234").waitFor();
    assert(!(await page.content()).includes(value));
    await capture("populated");
    await button("Edit Personal mail").click();
    assert.equal(await page.getByLabel("Notes").inputValue(), notes);
    await capture("editing");
    await button("Delete secret MAIL_KEY").click();
    await page.getByText("••••1234").waitFor({ state: "detached" });
    assert.deepEqual((await request("bootstrap")).sourceSecrets, []);
    await button("Delete source").click();
    await button("Edit Household calendar").click();
    await button("Delete source").click();
    await page.getByText("No sources yet").waitFor();
    console.log("PASS: Settings > Sources create, edit, masked secret, reload, delete secret and sources on an ephemeral Fleet server.");
  } finally { await browser.close(); }
} finally {
  await server.stop(true);
  await runtime.stop(); runtime.cards.close(); git.close();
}
