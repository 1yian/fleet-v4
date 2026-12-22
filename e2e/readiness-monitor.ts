import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireInstanceLock } from "../src/daemon.ts";
import { createFleetInstance } from "../src/lifecycle.ts";
import { monitorDaemon } from "../src/system/watchdog.ts";
import { installServiceManagerShims } from "../test-support/reviewFixture.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const [mode, folder] = process.argv.slice(2);
if (mode === "watch") {
  await monitorDaemon(folder!, { interval: 50, timeout: 200, unhealthyFor: 100, bootGrace: 0, cooldown: 30 * 60_000 });
} else if (mode) {
  let attempts = 0;
  const host = "127.0.0.1", server = Bun.serve({ hostname: host, port: 0, fetch(req) {
    if (new URL(req.url).pathname === "/api/health") return Response.json({ ok: true });
    attempts++;
    if (attempts === 8 && mode === "cooldown") process.exit(0);
    if (attempts === 1 && mode === "freeze") process.kill(process.pid, "SIGSTOP");
    return Response.json({ pid: process.pid, phase: "stalled", storage: { level: "normal" } }, { status: 503 });
  } });
  acquireInstanceLock(folder!, { host, port: server.port! });
  writeFileSync(join(folder!, "service.pid"), String(process.pid));
  Bun.spawn([process.execPath, import.meta.path, "watch", folder!], { env: process.env, stdout: "ignore", stderr: "inherit" });
} else {
  const root = mkdtempSync(join(tmpdir(), "fleet-monitor-")), bin = join(root, "bin"), marker = join(root, "watchdog.json");
  const units = process.platform === "darwin" ? join(root, "Library", "LaunchAgents") : join(root, ".config", "systemd", "user");
  installServiceManagerShims(bin); mkdirSync(units, { recursive: true });
  writeFileSync(join(units, process.platform === "darwin" ? "dev.fleet.v4.plist" : "fleet-v4.service"), "");
  const run = async (scenario: string) => {
    const child = Bun.spawn([process.execPath, import.meta.path, scenario, root], { env: { HOME: root, PATH: `${bin}:/usr/bin:/bin` }, stdout: "inherit", stderr: "inherit" });
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try { return await child.exited; } finally { clearTimeout(timer); }
  };
  try {
    assert.notEqual(await run("freeze"), 0);
    assert(existsSync(marker));
    const restart = readFileSync(marker, "utf8");
    for (const pass of [1, 2]) {
      const runtime = await createFleetInstance({ fleetHome: root, pollIntervalMs: 60_000, peerDiscovery: () => [], beforeStart: rt => installFauxE2eProviders(rt.router.models) });
      try {
        const wake = runtime.cards.dequeueWakes("firstmate");
        if (pass === 1) {
          assert(wake?.terminal); assert.match(wake.notes[0]!, /Fleet is ready again.*readiness endpoint unreachable/u);
          runtime.cards.ackWakes("firstmate", wake.batchId);
          writeFileSync(marker, restart);
        } else assert.equal(wake, null);
      } finally { await runtime.stop(); runtime.cards.close(); }
    }
    assert.equal(await run("cooldown"), 0);
    console.log("PASS: external monitor recovered a frozen supervised fixture, wake survived marker replay exactly once, cooldown prevented a second restart.");
  } finally { rmSync(root, { recursive: true, force: true }); }
}
