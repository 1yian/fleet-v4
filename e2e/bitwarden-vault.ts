import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";

const root = mkdtempSync(join(tmpdir(), "fleet-vault-")), home = join(root, "fleet"), bin = join(root, "bin"), dir = join(home, "secrets/bw");
installReviewFixture(bin);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "server"), "https://vault.example");
new ConfigStore(home).update({ piAuthPath: join(root, "no-auth"), piTiersPath: join(root, "no-tiers") });
const credentials = { BW_CLIENTID: "user.fixture-id", BW_CLIENTSECRET: "fake-client-secret", BW_PASSWORD: "fake-unlock-password" };
const reserved = [...Object.values(credentials), "fake-session-value"];
const token = `ghp_${"a1B2c3D4e5".repeat(4)}`, otherSecret = "other-fleet-secret-value";
const privateData = ["item-password", "personal-note", "custom-secret", "seed-not-code", "012345", "shadow-pass", "custom-note", token, otherSecret];
const fake = join(bin, "bw");
writeFileSync(fake, `#!/usr/bin/env bun
import { existsSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";
const { BITWARDENCLI_APPDATA_DIR: dir, BW_CLIENTID, BW_CLIENTSECRET, BW_PASSWORD, BW_SESSION } = process.env;
if (dir !== ${JSON.stringify(dir)}) process.exit(1);
process.chdir(dir);
const [cmd, kind, id] = process.argv.slice(2);
const stored = ${JSON.stringify(credentials)}, session = "fake-session-value";
const fail = () => { console.error(session, ...Object.values(stored)); console.log(session, ...Object.values(stored)); process.exit(1) };
if ((BW_CLIENTID || BW_CLIENTSECRET) && cmd !== "login" || BW_PASSWORD && cmd !== "unlock") fail();
const loggedIn = existsSync("logged-in"), unlocked = loggedIn && BW_SESSION === session && !existsSync("locked");
const main = { id: "one", name: "Site Account", type: 1, login: { username: "captain", password: "item-password", totp: "seed-not-code", uris: [{ uri: "https://site.example/login" }] }, notes: "personal-note", fields: [{ name: "PIN", type: 1, value: "custom-secret" }] };
const other = { id: "two", name: "Personal", type: 2, notes: "another note" };
const shadow = { id: "three", name: "Shadow", type: 1, login: { username: "shade", password: "shadow-pass" }, fields: [{ name: "notes", type: 0, value: "custom-note" }] };
const tokens = { id: "four", name: "Tokens", type: 1, login: { username: "tok", password: ${JSON.stringify(token)} }, fields: [{ name: "Other", type: 1, value: ${JSON.stringify(otherSecret)} }] };
const items = [main, other, shadow, tokens];
if (cmd === "status") console.log(JSON.stringify({status: !loggedIn ? "unauthenticated" : unlocked ? "unlocked" : "locked", lastSync: existsSync("synced") ? "2026-01-01T00:00:00Z" : null, serverUrl: existsSync("server") ? readFileSync("server", "utf8") : null, userId: loggedIn ? "fixture-id" : null}));
else if (cmd === "config" && kind === "server" && !loggedIn) writeFileSync("server", id);
else if (cmd === "logout" && loggedIn) unlinkSync("logged-in");
else if (cmd === "login" && kind === "--apikey" && !loggedIn && BW_CLIENTID === stored.BW_CLIENTID && BW_CLIENTSECRET === stored.BW_CLIENTSECRET) { writeFileSync("logged-in", "", { flag: "wx" }); writeFileSync("login-server", existsSync("server") ? readFileSync("server", "utf8") : "default"); }
else if (cmd === "unlock" && loggedIn && kind === "--passwordenv" && id === "BW_PASSWORD" && BW_PASSWORD === stored.BW_PASSWORD && process.argv.includes("--raw")) {
  if (existsSync("locked")) unlinkSync("locked");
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
const start = async () => {
  const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [], pollIntervalMs: 600_000 });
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
  return { runtime, run, mate, lane, stop: async () => { await runtime.stop(); server.stop(true); runtime.cards.close(); } };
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
  assert.deepEqual(runtime.secretStore.getEnvForRepo("bitwarden"), {});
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
  assert.match(await mate(["vault", "sync"]), /itemCount: 4\nsyncedAt:/);
  assert.equal(readFileSync(join(dir, "login-server"), "utf8"), "https://bitwarden.com");
  assert.equal(await mate(["vault", "get", "four", "--field", "password"]), token);
  assert.equal(await mate(["vault", "get", "Tokens", "--field", "Other"]), otherSecret);
  const tokenItem = await mate(["vault", "get", "four"]);
  assert(tokenItem.includes(token) && tokenItem.includes(otherSecret));
  assert.equal(await mate(["vault", "get", "three", "--field", "password"]), "shadow-pass");
  assert.match(await mate(["vault", "get", "three", "--field", "notes"], 1), /both a built-in item property and a custom field/);
  assert.match(await mate(["vault", "get", "three"]), /custom-note/);
  const status = await lane(["vault", "status"]);
  for (const value of ["status: unlocked", "BW_CLIENTSECRET: true", "2026-01-01"]) assert(status.includes(value));
  await mate(["vault", "get", "missing"], 1);
  await mate(["vault", "get", "unsafe"], 1);
  await mate(["vault", "delete", "one"], 2);
  const events = runtime.bus.recent();
  assert(![...privateData, ...reserved].some(s => JSON.stringify(events).includes(s)));
  assert(!readFileSync(runtime.secretStore.vaultPath, "utf8").includes("fake-session-value"));
  await app.stop();
  app = await start();
  assert.match(await app.mate(["vault", "status"]), /status: locked/);
  assert.equal(await app.mate(["vault", "get", "one", "--field", "password"]), "item-password");
  console.log("Bitwarden vault passed: role shims and skills, status, metadata, concurrent access, fields, TOTP, sync, re-unlock, restart, US-only login, exact credentials, field ambiguity and redaction");
} finally {
  await app.stop();
  rmSync(root, { recursive: true, force: true });
}
