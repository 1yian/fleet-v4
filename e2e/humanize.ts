import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFleetInstance } from "../src/cli.ts";
import { startFleetHttpServer } from "../src/server/http.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-humanize-"));
const runtime = await createFleetInstance({ fleetHome: home });
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
try {
  const card = runtime.cards.create({ mate: "firstmate", title: "External drafts", body: "Draft only", state: "running", holder: "worker" });
  const worker = runtime.mintAxiToken({ role: "worker", cardId: card.id, mateId: card.mate, convId: "humanize", epoch: card.epoch });
  const fork = runtime.mintAxiToken({ role: "fork", forkId: "fork-humanize", convId: "humanize-fork" });
  const run = async (role: "mate" | "fork" | "worker" | "cli", args: string[], stdin = "") => {
    const cmd = role === "cli" ? [process.execPath, "src/cli.ts"] : [join(runtime.configStore.shimsDir, role === "fork" ? "mate" : role, "fleet")];
    const token = role === "worker" ? worker : role === "fork" ? fork : runtime.getOperatorToken();
    const proc = Bun.spawn([...cmd, ...args], {
      env: { PATH: process.env.PATH, FLEET_HOME: home, FLEET_API_URL: `http://127.0.0.1:${server.port}`, FLEET_AXI_TOKEN: token },
      stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout: stdout.trim(), stderr, code };
  };
  for (const role of ["worker", "fork"] as const) {
    const blank = await run(role, ["humanize"], "  \n");
    assert.equal(blank.code, 2);
    assert.equal(blank.stdout, "");
    assert.match(blank.stderr, /nonempty draft/);
  }
  assert.equal((await run("worker", ["models"])).code, 2);
  assert.equal((await run("fork", ["models"])).code, 1);
  for (const role of ["cli", "mate", "fork", "worker"] as const) {
    const result = await run(role, ["humanize", "--help"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /usage: fleet humanize/);
  }
  console.log("PASS: Fleet CLI, First Mate, interactive fork and worker support humanize. Invalid drafts produce no stdout.");
  if (process.argv.includes("--live")) {
    const oversize = await run("cli", ["humanize"], "draft ".repeat(10_000));
    assert.equal(oversize.code, 1);
    assert.equal(oversize.stdout, "");
    assert.match(oversize.stderr, /Split at paragraph breaks/);
    const en = "Hi Maya,\n\nI am writing to provide you with an update regarding the shipment. We shipped 42 boxes to Austin on May 12. Please do not hesitate to reach out if you have any questions.";
    const zh = "小林，你好！我想借此机会向你同步一下发货方面的最新进展。我们已于8月15日向上海发出36箱样品。如有任何疑问，请随时与我联系。";
    for (const [role, draft, facts] of [
      ["mate", en, [/Maya/, /\b42 boxes\b/i, /to Austin/, /May 12(?:th)?\b|12 May\b/]],
      ["worker", zh, [/小林/, /8月15[日号]/, /[至到向往给]上海/, /36箱/, /样品/]],
    ] as const) {
      console.log(`${role}: ${draft}`);
      for (let attempt = 1; attempt <= 3; attempt++) {
        const result = role === "mate" ? await run(role, ["humanize"], draft) : await run(role, ["humanize", draft]);
        assert.equal(result.code, 0, result.stderr);
        console.log(`Rewrite ${attempt}: ${result.stdout}`);
        assert.notEqual(result.stdout, draft);
        const missing = facts.filter(fact => !fact.test(result.stdout));
        if (!missing.length) break;
        console.warn(`Review ${missing.join(", ")}`);
        assert(attempt < 3, "No rewrite preserved all checked details");
      }
    }
  }
} finally {
  server.stop(true);
  await runtime.stop();
  runtime.cards.close();
  rmSync(home, { recursive: true, force: true });
}
