import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const root = mkdtempSync(join(tmpdir(), "fleet-vault-")), home = join(root, "fleet"), bin = join(root, "bin"), dir = join(home, "secrets/bw");
installReviewFixture(bin);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "server"), "https://vault.example");
new ConfigStore(home).update({ piAuthPath: join(root, "no-auth"), piTiersPath: join(root, "no-tiers") });
const credentials = { BW_CLIENTID: "user.fixture-id", BW_CLIENTSECRET: "fake-client-secret", BW_PASSWORD: 'fake\\unlock"password' };
const reserved = [...Object.values(credentials), "fake-session-value"];
const token = `ghp_${"a1B2c3D4e5".repeat(4)}`, otherSecret = "other-fleet-secret-value";
const privateData = ["item-password", "personal-note", "custom-secret", "seed-not-code", "012345", "shadow-pass", "custom-note", "pin-one", "pin-two", token, otherSecret];
const fake = join(bin, "bw");
writeFileSync(fake, `#!/usr/bin/env bun
import { existsSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";
const { BITWARDENCLI_APPDATA_DIR: dir, BW_CLIENTID, BW_CLIENTSECRET, BW_PASSWORD, BW_SESSION } = process.env;
if (dir !== ${JSON.stringify(dir)}) process.exit(1);
process.chdir(dir);
const [cmd, kind, id] = process.argv.slice(2);
const stored = ${JSON.stringify(credentials)}, session = "fake-session-value";
if (existsSync("new-password")) stored.BW_PASSWORD = "name";
if (existsSync("new-key")) stored.BW_CLIENTSECRET = "rotated-key";
const fail = () => { console.error(session, ...Object.values(stored)); console.log(session, ...Object.values(stored)); process.exit(1) };
if ((BW_CLIENTID || BW_CLIENTSECRET) && cmd !== "login" || BW_PASSWORD && cmd !== "unlock") fail();
const loggedIn = existsSync("logged-in"), unlocked = loggedIn && BW_SESSION === session && !existsSync("locked");
const main = { id: "one", name: "Site Account", type: 1, login: { username: "captain", password: "item-password", totp: "seed-not-code", uris: [{ uri: "https://site.example/login" }] }, notes: "personal-note", fields: [{ name: "PIN", type: 1, value: "custom-secret" }] };
const other = { id: "two", name: "Personal", type: 2, notes: "another note" };
const shadow = { id: "three", name: "Shadow", type: 1, login: { username: "shade", password: "shadow-pass" }, fields: [{ name: "notes", type: 0, value: "custom-note" }] };
const tokens = { id: "four", name: "Tokens", type: 1, login: { username: "tok", password: ${JSON.stringify(token)} }, fields: [{ name: "Other", type: 1, value: ${JSON.stringify(otherSecret)} }] };
const dup = { id: "five", name: "Dup", type: 1, login: { username: "dup", password: "dup-pass" }, fields: [{ name: "PIN", type: 1, value: "pin-one" }, { name: "PIN", type: 1, value: "pin-two" }] };
const escaped = { id: "six", name: "Escaped", type: 1, login: { username: "esc", password: "esc-pass", uris: [{ uri: "https://e.example/#" + stored.BW_PASSWORD }] }, fields: [{ name: "leak", type: 0, value: stored.BW_PASSWORD }] };
const items = [main, other, shadow, tokens, dup, escaped];
if (cmd === "status") console.log(JSON.stringify({status: !loggedIn ? "unauthenticated" : unlocked ? "unlocked" : "locked", lastSync: existsSync("synced") ? "2026-01-01T00:00:00Z" : null, serverUrl: existsSync("server") ? readFileSync("server", "utf8") : null, userId: loggedIn ? "fixture-id" : null}));
else if (cmd === "config" && kind === "server" && !loggedIn) writeFileSync("server", id);
else if (cmd === "logout" && loggedIn) unlinkSync("logged-in");
else if (cmd === "login" && kind === "--apikey" && !loggedIn && BW_CLIENTID === stored.BW_CLIENTID && BW_CLIENTSECRET === stored.BW_CLIENTSECRET) { writeFileSync("logged-in", "", { flag: "wx" }); writeFileSync("login-server", existsSync("server") ? readFileSync("server", "utf8") : "default"); }
else if (cmd === "unlock" && loggedIn && kind === "--passwordenv" && id === "BW_PASSWORD" && BW_PASSWORD === stored.BW_PASSWORD && process.argv.includes("--raw")) {
  if (existsSync("locked")) unlinkSync("locked");
  if (existsSync("new-password")) writeFileSync("unlocked-new", "ok");
  console.log(session);
} else if (!unlocked) fail();
else if (existsSync("expire")) { unlinkSync("expire"); writeFileSync("locked", ""); fail(); }
else if (cmd === "list" && kind === "items") console.log(JSON.stringify(items));
else if (cmd === "get" && kind === "item" && items.some(i => [i.id, i.name].includes(id))) console.log(JSON.stringify(items.find(i => [i.id, i.name].includes(id))));
else if (cmd === "get" && kind === "item" && id === "unsafe") console.log(JSON.stringify({...main, id, name: session, notes: stored.BW_PASSWORD}));
else if (cmd === "get" && kind === "totp" && id === main.id) console.log("012345");
else if (cmd === "sync") writeFileSync("synced", "");
else fail();
`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;
assert.equal(Bun.which("bw", { PATH: process.env.PATH }), fake);
const observed = { vaultToolResult: "" };
const start = async () => {
  const runtime = await createFleetInstance({
    fleetHome: home, startScheduler: false, peerDiscovery: () => [], pollIntervalMs: 600_000, minWakeGapMs: 5, wakeCoalesceMs: 5,
    beforeStart: inst => installFauxE2eProviders(inst.router.models, {
      scenario(userText, round, ctx) {
        if (!userText.includes("VAULT_TRACE")) return undefined;
        if (round === 0) {
          if (userText.includes("nested")) return fauxAssistantMessage([fauxToolCall("codemode", { code: 'return (await tools.bash({command: "fleet vault get one --field password"})).output;' })], { stopReason: "toolUse" });
          const command = userText.includes("python") ? `python3 -c 'import subprocess; print(subprocess.check_output(["fleet", "vault", "get", "three", "--field", "password"]).decode().strip())'`
            : userText.includes("mixed") ? `printf 'loaded:'; fleet vault get four --field password; echo '${otherSecret}'`
            : userText.includes("token") ? "fleet vault get four --field password" : "fleet vault get one --field password";
          return fauxAssistantMessage([fauxToolCall("bash", { command, ...(userText.includes("resume") && { wait: 0 }) })], { stopReason: "toolUse" });
        }
        if (round === 1 && userText.includes("resume")) {
          const jobId = /jobId=(bg-\d+)/u.exec(ctx.lastToolResult)?.[1];
          if (!jobId) return fauxAssistantMessage("NO_YIELD");
          return fauxAssistantMessage([fauxToolCall("bash", { jobId })], { stopReason: "toolUse" });
        }
        observed.vaultToolResult = ctx.lastToolResult;
        return fauxAssistantMessage("VAULT_TRACE_OK");
      },
    }),
  });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  await runtime.start();
  const run = (token: string, role: "mate" | "worker" | "dreamer" = "mate") => async (args: string[], code = 0) => {
    const cmd = join(runtime.configStore.shimsDir, role, role === "mate" ? "fleet" : `fleet-${role}`);
    const proc = Bun.spawn([cmd, ...args], { env: { ...process.env, FLEET_API_URL: server.url.origin, FLEET_AXI_TOKEN: token, FLEET_HOME: home }, stdout: "pipe", stderr: "pipe" });
    const [exit, output, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    assert(!reserved.some(s => (output + err).includes(s)), "Reserved credential in response");
    assert.equal(exit, code, `Unexpected exit: ${args.join(" ")}`);
    assert.equal(err, "");
    return output.trimEnd();
  };
  const mate = run(runtime.mintAxiToken({ role: "mate", mateId: "firstmate" }));
  const lane = run(runtime.mintAxiToken({ role: "mate", mateId: "engineering" }));
  return { runtime, run, mate, lane, url: server.url.origin, stop: async () => { await runtime.stop(); server.stop(true); runtime.cards.close(); } };
};
let app = await start();
try {
  const { mate, lane, run, runtime } = app;
  const card = runtime.cards.create({ mate: "firstmate", title: "Worker permissions", body: "Verify role isolation", state: "running", holder: "worker" });
  const worker = run(runtime.mintAxiToken({ role: "worker", mateId: "firstmate", cardId: card.id, convId: "w", epoch: card.epoch }), "worker");
  const dreamer = run(runtime.mintAxiToken({ role: "dreamer", convId: "d" }), "dreamer");
  for (const denied of [worker, dreamer]) {
    assert.match(await denied(["vault", "get", "one"], 2), /unknown command/);
    assert.doesNotMatch(await denied(["skill"], denied === worker ? 0 : 2), /browser-use|bitwarden-vault/);
  }
  for (const skill of ["bitwarden-vault", "browser-use"]) {
    assert.match(await worker(["skill", skill], 1), /not available/);
    for (const read of [mate, lane]) assert.match(await read(["skill", skill]), /fleet vault list/);
  }
  runtime.cards.cancelCard(card.id, "Cleanup", "captain");
  const initial = await mate(["vault", "status"]);
  for (const value of ["available: true", "server: vault.bitwarden.com", "status: unauthenticated", "BW_PASSWORD: false"]) assert(initial.includes(value));
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const missing = await mate(["vault", "list"], 1);
  for (const [name, value] of Object.entries(credentials)) {
    assert(missing.includes(`bitwarden:${name}`));
    runtime.secretStore.set("bitwarden", name, value);
  }
  assert.equal(runtime.secretStore.set("bitwarden", "PROJECT", "project-value").masked, "••••alue");
  assert.deepEqual(runtime.secretStore.getEnvForRepo("bitwarden"), { PROJECT: "project-value" });
  assert(runtime.secretStore.listMeta("bitwarden").filter(s => s.name.startsWith("BW_")).every(s => s.masked === "••••"));
  runtime.secretStore.set("global", "OTHER_FLEET_SECRET", otherSecret);
  const [all, filtered] = await Promise.all([mate(["vault", "list"]), lane(["vault", "list", "--search", "CAPTAIN"])]);
  for (const value of ["one", "Site Account", "Personal", "captain", "site.example", "hasTotp", "hasNotes", "fieldCount"]) assert(all.includes(value));
  assert(!privateData.some(s => all.includes(s)));
  assert.match(filtered, /Site Account/);
  assert.doesNotMatch(filtered, /Personal/);
  assert.doesNotMatch(await lane(["vault", "list", "--search", "absent"]), /Site Account/);
  const full = await mate(["vault", "get", "Site Account"]);
  for (const value of ["one", "captain", "site.example", "item-password", "personal-note", "PIN", "custom-secret", "012345"]) assert(full.includes(value));
  assert(!full.includes("seed-not-code"));
  writeFileSync(join(dir, "expire"), "");
  assert.equal(await lane(["vault", "totp", "one"]), "012345");
  assert.equal(await mate(["vault", "get", "one", "--field", "PIN"]), "custom-secret");
  assert.match(await mate(["vault", "sync"]), /itemCount: 6\nsyncedAt:/);
  assert.equal(readFileSync(join(dir, "login-server"), "utf8"), "https://bitwarden.com");
  assert.equal(await mate(["vault", "get", "four", "--field", "password"]), token);
  assert.equal(await mate(["vault", "get", "Tokens", "--field", "Other"]), otherSecret);
  const tokenItem = await mate(["vault", "get", "four"]);
  assert(tokenItem.includes(token) && tokenItem.includes(otherSecret));
  assert.equal(await mate(["vault", "get", "three", "--field", "password"]), "shadow-pass");
  assert.match(await mate(["vault", "get", "three", "--field", "notes"], 1), /matches more than one value/);
  assert.match(await mate(["vault", "get", "three"]), /custom-note/);
  assert.match(await mate(["vault", "get", "five", "--field", "PIN"], 1), /matches more than one value/);
  const dupFull = await mate(["vault", "get", "five"]);
  assert(dupFull.includes("pin-one") && dupFull.includes("pin-two"));
  assert.equal(await mate(["vault", "get", "five", "--field", "password"]), "dup-pass");
  for (const args of [["six"], ["six", "--field", "fields"], ["six", "--field", "uris"], ["six", "--field", "leak"]]) assert.match(await mate(["vault", "get", ...args], 1), /reserved credentials/);
  assert.equal(await mate(["vault", "get", "six", "--field", "password"]), "esc-pass");
  assert.match(await mate(["vault", "list", "--search", "escaped"]), /Escaped/);
  const status = await lane(["vault", "status"]);
  for (const value of ["status: unlocked", "BW_CLIENTSECRET: true", "2026-01-01"]) assert(status.includes(value));
  await mate(["vault", "get", "missing"], 1);
  await mate(["vault", "get", "unsafe"], 1);
  await mate(["vault", "delete", "one"], 2);
  const published: string[] = [];
  runtime.bus.subscribe(event => { published.push(JSON.stringify(event)); });
  const sse = await fetch(`${app.url}/api/events`, { signal: AbortSignal.timeout(30_000) });
  const reader = sse.body!.pipeThrough(new TextDecoderStream()).getReader();
  for (const [mode, expected] of Object.entries({ direct: "item-password", resume: "item-password", python: "shadow-pass", token, mixed: `loaded:${token}`, nested: "item-password" })) {
    observed.vaultToolResult = "";
    const reply = await runtime.sendChatMessage("firstmate", `VAULT_TRACE ${mode}`);
    assert.equal(reply.text, "VAULT_TRACE_OK");
    assert(observed.vaultToolResult.includes(expected), `Missing exact mate tool result for ${mode}`);
    if (mode === "mixed") assert(!observed.vaultToolResult.includes(otherSecret) && observed.vaultToolResult.includes("[REDACTED:OTHER_FLEET_SECRET]"));
    assert(reply.tools?.some(t => t.output.includes("Private vault output withheld")), `No private trace for ${mode}`);
  }
  runtime.bus.publish("fixture.finished", {});
  let stream = "";
  while (!stream.includes("fixture.finished")) {
    const chunk = await reader.read();
    assert(!chunk.done);
    stream += chunk.value;
  }
  await reader.cancel();
  const responses = await Promise.all(["bootstrap", "chats/firstmate"].map(async path => {
    const res = await fetch(`${app.url}/api/${path}`);
    assert.equal(res.status, 200);
    return res.text();
  }));
  for (const exposed of [stream, ...responses, JSON.stringify(published), readFileSync(join(home, "harness/chats/firstmate.json"), "utf8")]) {
    assert(![...privateData, ...reserved].some(s => exposed.includes(s)), "Vault output reached a public trace or chat history");
    assert(exposed.includes("Private vault output withheld"));
  }
  runtime.secretStore.set("bitwarden", "BW_CLIENTSECRET", "wrong-key");
  assert.match(await mate(["vault", "list"], 1), /login failed/);
  writeFileSync(join(dir, "new-key"), "");
  runtime.secretStore.set("bitwarden", "BW_CLIENTSECRET", "rotated-key");
  assert.match(await mate(["vault", "list"]), /Site Account/);
  runtime.secretStore.set("bitwarden", "BW_PASSWORD", "name");
  assert.match(await mate(["vault", "status"]), /status: locked/);
  assert.match(await mate(["vault", "list"], 1), /unlock failed/);
  writeFileSync(join(dir, "new-password"), "");
  assert.match(await mate(["vault", "list"]), /Site Account/);
  assert.equal(await mate(["vault", "get", "one", "--field", "password"]), "item-password");
  assert.equal(readFileSync(join(dir, "unlocked-new"), "utf8"), "ok");
  assert(!readFileSync(runtime.secretStore.vaultPath, "utf8").includes("fake-session-value"));
  await app.stop();
  app = await start();
  assert.match(await app.mate(["vault", "status"]), /status: locked/);
  assert.equal(await app.mate(["vault", "get", "one", "--field", "password"]), "item-password");
  console.log("Bitwarden vault passed: role shims and skills, status, metadata, concurrent access, fields, TOTP, sync, re-unlock, restart, US-only login, exact credentials, field ambiguity, reserved-value guard, credential rotation and private direct, resumed, Python and nested tool results across SSE, bootstrap and chat history");
} finally {
  await app.stop();
  rmSync(root, { recursive: true, force: true });
}
