import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chromium } from "playwright";
import { findChromeBinary } from "./cdp.ts";
import { createFleetInstance } from "../src/cli.ts";
import { HostConfigSchema } from "../src/config/schema.ts";
import { ConfigStore } from "../src/config/store.ts";
import { runOnHost } from "../src/runner/hosts.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const executablePath = findChromeBinary();
mkdirSync("artifacts", { recursive: true });
const git = createGitFixture(resolve("artifacts")), home = join(git.root, "fleet"), bin = join(git.root, "bin");
installReviewFixture(bin);
const sshLog = join(git.root, "ssh-argv.log");
writeFileSync(join(bin, "ssh"), `#!/bin/sh\nfor a; do last="$a"; done\nprintf '%s\\n' "$@" >> ${JSON.stringify(sshLog)}\nexec /bin/sh -c "$last"\n`);
chmodSync(join(bin, "ssh"), 0o755);
Object.assign(process.env, { HOME: git.root, REVIEW_HOME: git.root, PATH: `${bin}:${process.env.PATH}` });
new ConfigStore(home).update({ piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
const value = crypto.randomUUID() + "1234", notes = "Read my personal inbox with mailctl.\nAsk before sending a reply.";
const observations = new Map<string, { prompt: string; output: string }>();
const projectOnly = crypto.randomUUID().slice(0, 12);
const runtime = await createFleetInstance({
  fleetHome: home, peerDiscovery: () => [], pollIntervalMs: 600_000,
  beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
    scenario(text, round, { systemText, lastToolResult }) {
      const role = systemText.includes("Proactive Dreamer") ? "dreamer" : text.match(/SOURCE_CHECK_(\w+)/u)?.[1];
      if (!role || !systemText.includes("<role>")) return;
      if (round === 0) return fauxAssistantMessage([fauxToolCall("bash", { command: `${role === "chat" ? "" : "seq 1 3000; "}echo "lengths=\${#MAIL_KEY},\${#BOOK_KEY},\${#PROJ_ONLY}"; echo "$MAIL_KEY Continue?"` })], { stopReason: "toolUse" });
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
  const card = runtime.cards.create({ title: "Source check", body: "SOURCE_CHECK_worker", mate: "firstmate", project: "demo", state: "queued" });
  await runtime.runWorkerCard(runtime.cards.claimCard(card.id)!);
  for (const role of ["firstmate", "dreamer", "worker"]) {
    const seen = observations.get(role);
    assert(seen, `Missing ${role} tool call`);
    const section = seen.prompt.split("<sources>")[1]?.split("</sources>")[0];
    assert(section?.includes("Personal mail") && section.includes("MAIL_KEY") && section.includes("Ask before sending a reply."));
    assert(!seen.prompt.includes(value) && !seen.output.includes(value));
    assert(seen.output.includes(role === "worker" ? "lengths=40,20,0" : "lengths=40,36,0"), `${role} bash precedence and project scope`);
    const spill = seen.output.match(/\/\S*fleet-bash-[0-9a-f-]+\.log/u)?.[0];
    assert(spill && existsSync(spill), `${role} output spill path`);
    assert.equal(statSync(spill).mode & 0o077, 0, `${role} spill is private`);
    assert(readFileSync(spill, "utf8").includes(value), `${role} spill holds the raw output`);
    assert(seen.output.includes("[REDACTED:MAIL_KEY] Continue?"));
    assert(seen.output.includes("interactive prompt"));
    console.log(`PASS: ${role} sees current source notes and secret names, bash applies scope precedence, echoed value is masked.`);
  }
  await runtime.sendChatMessage("firstmate", "SOURCE_CHECK_chat");
  assert(JSON.stringify(await request("chats/firstmate")).includes("[REDACTED:MAIL_KEY]"));
  await request("bootstrap");
  for (const file of readdirSync(join(home, "harness"))) if (file.startsWith("durable.db")) assert(!readFileSync(join(home, "harness", file)).includes(value), `Unmasked tool output in ${file}`);
  await request("sources/personal-mail", undefined, "DELETE");
  assert(!readFileSync(join(runtime.secretStore.secretsDir, "sources.json"), "utf8").includes(value));
  assert(!readFileSync(runtime.secretStore.vaultPath, "utf8").includes(value));
  assert.equal(runtime.scrubber.scrubText(`${value} Continue?`), "[REDACTED:MAIL_KEY] Continue?");
  await request("sources/reading-list/secrets/BOOK_KEY", undefined, "DELETE");
  assert.deepEqual((await request("sources")).sources, [{ id: "reading-list", name: "Reading list", notes: "", secrets: [] }]);
  await request("sources/reading-list", undefined, "DELETE");
  assert.deepEqual((await request("bootstrap")).sourceSecrets, []);
  await runtime.sendChatMessage("firstmate", "SOURCE_CHECK_gone");
  assert(observations.get("gone")!.output.includes("lengths=0,0,0"), "deleted source secrets leave new shells");
  assert(!observations.get("gone")!.output.includes(value));
  const remote = HostConfigSchema.parse({ id: "remote", label: "Remote", sshTarget: "fake-host" });
  const awkward = `${value} with 'quote' and $dollar\nsecond line`;
  const viaSsh = await runOnHost(remote, 'printf %s "$MAIL_KEY"; cat', { cwd: git.root, env: { MAIL_KEY: awkward }, stdin: new Blob(["piped input"]) });
  assert.equal(viaSsh.stdout, `${awkward}piped input`);
  assert(!readFileSync(sshLog, "utf8").includes(value), "SSH argv carries no secret values");
  console.log("PASS: slug collision, persisted config, per-source secrets, project scope isolation, private spill, SSH env off argv, redaction after removal, write-only API and transcript.");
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
