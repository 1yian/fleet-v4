#!/usr/bin/env bun
import { mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { EventBus } from "./board/bus.ts";
import { CardStore } from "./board/store.ts";
import { ConfigStore, resolveFleetHome } from "./config/store.ts";
import { DecisionLayer } from "./decisions/decide.ts";
import { FleetRuntime } from "./harness/runtime.ts";
import { DreamingService } from "./memory/dreaming.ts";
import { ModelRouter } from "./router/modelRouter.ts";
import { checkSandboxReadiness } from "./runner/sandbox.ts";
import { HostSemaphore } from "./runner/semaphore.ts";
import { SecretScrubber } from "./security/secretScrubber.ts";
import { SecretStore } from "./security/secretStore.ts";
import { startFleetHttpServer } from "./server/http.ts";

export async function createFleetInstance(opts?: { readonly fleetHome?: string }): Promise<FleetRuntime> {
  const fleetHome = resolveFleetHome(opts?.fleetHome);
  const configStore = new ConfigStore(fleetHome);
  const cfg = configStore.get();
  const secretStore = new SecretStore(fleetHome);
  const bus = new EventBus();
  const scrubber = new SecretScrubber(secretStore, (evt) => {
    bus.publish("security.redacted", { count: evt.count, names: evt.names });
  });
  const cards = new CardStore(fleetHome, bus);
  const router = new ModelRouter(cfg);
  const decisions = new DecisionLayer(router, {
    jevModelId: cfg.jevModel,
    jevThreshold: cfg.jevThreshold,
  });
  const semaphore = new HostSemaphore(cfg.hosts[0]?.heavyCommandSlots ?? 2);
  const dreaming = new DreamingService({
    memoryDir: configStore.memoryDir,
    router,
    cards,
    scrubber,
    bus,
  });

  const runtime = new FleetRuntime({
    configStore,
    secretStore,
    scrubber,
    bus,
    cards,
    router,
    decisions,
    semaphore,
    dreaming,
  });
  await runtime.start();
  return runtime;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "up";

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        "Fleet - Local & Multi-Machine Parallel Agent Factory & First Mate",
        "",
        "Commands:",
        "  fleet up [--port 4100] [--host 127.0.0.1]  Start Fleet Server, Harness, and Web App",
        "  fleet doctor                               Verify accounts, machines, repos, sandbox, and health",
        "  fleet status                               Print live card pulse summary",
        "  fleet host list | discover | add <ssh> | probe <id> | bootstrap <id>",
        "  fleet lock --slots N -- <cmd...>           Run a heavy command under the host semaphore",
      ].join("\n"),
    );
    return;
  }

  if (cmd === "lock") {
    const slotsIdx = args.indexOf("--slots");
    const maxSlots = Math.max(1, slotsIdx >= 0 ? Number(args[slotsIdx + 1] ?? 2) || 2 : 2);
    const dashIdx = args.indexOf("--");
    const cmdParts = dashIdx >= 0 ? args.slice(dashIdx + 1) : args.slice(1);
    if (cmdParts.length === 0) {
      console.error("Usage: fleet lock --slots N -- <command>");
      process.exit(1);
    }
    const lockRoot = join(resolveFleetHome(), "locks");
    mkdirSync(lockRoot, { recursive: true });
    let acquiredDir: string | null = null;
    while (!acquiredDir) {
      for (let i = 0; i < maxSlots; i++) {
        const slotDir = join(lockRoot, `slot-${i}`);
        try {
          mkdirSync(slotDir);
          acquiredDir = slotDir;
          break;
        } catch {}
      }
      if (!acquiredDir) {
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    try {
      const proc = Bun.spawn(cmdParts, { stdout: "inherit", stderr: "inherit", stdin: "inherit" });
      const code = await proc.exited;
      process.exit(code);
    } finally {
      try {
        rmdirSync(acquiredDir);
      } catch {}
    }
  }

  const runtime = await createFleetInstance();

  if (cmd === "host") {
    const sub = args[1] ?? "list";
    if (sub === "list") {
      console.log(JSON.stringify({ hosts: runtime.configStore.get().hosts }, null, 2));
    } else if (sub === "discover") {
      console.log(JSON.stringify({ peers: runtime.discoverPeers() }, null, 2));
    } else if (sub === "add" && args[2]) {
      const res = await runtime.addAndBootstrapHost({ sshTarget: args[2] });
      console.log(JSON.stringify(res, null, 2));
    } else if (sub === "probe" && args[2]) {
      const probe = await runtime.probeHostById(args[2]);
      console.log(JSON.stringify(probe, null, 2));
    } else if (sub === "bootstrap" && args[2]) {
      const probe = await runtime.bootstrapHostById(args[2]);
      console.log(JSON.stringify(probe, null, 2));
    } else {
      console.error("Usage: fleet host list | discover | add <ssh-target> | probe <id> | bootstrap <id>");
      process.exitCode = 1;
    }
    await runtime.stop();
    runtime.cards.close();
    return;
  }

  if (cmd === "doctor") {
    const [accounts, diagnostics] = await Promise.all([
      runtime.router.getAccountStatuses(),
      runtime.runDiagnostics({ probeRemoteHosts: true }),
    ]);
    console.log(
      JSON.stringify(
        {
          fleetHome: runtime.configStore.fleetHome,
          sandbox: checkSandboxReadiness(),
          accounts: accounts.map((a) => ({ id: a.id, family: a.family, authType: a.authType, healthy: a.healthy })),
          jev: runtime.decisions.getStats(),
          scrubber: runtime.scrubber.getStats(),
          pulse: runtime.cards.getPulse(),
          diagnostics,
        },
        null,
        2,
      ),
    );
    await runtime.stop();
    runtime.cards.close();
    return;
  }

  if (cmd === "status") {
    console.log(JSON.stringify({ pulse: runtime.cards.getPulse(), cards: runtime.cards.list().slice(0, 20) }, null, 2));
    await runtime.stop();
    runtime.cards.close();
    return;
  }

  if (cmd === "up") {
    const portIdx = args.indexOf("--port");
    const hostIdx = args.indexOf("--host");
    const port = portIdx >= 0 ? Number(args[portIdx + 1]) : undefined;
    const host = hostIdx >= 0 ? args[hostIdx + 1] : undefined;
    const server = startFleetHttpServer(runtime, { host, port });
    await runtime.runDiagnostics();
    console.log(`Fleet running at http://${server.hostname}:${server.port} (home: ${runtime.configStore.fleetHome})`);

    const shutdown = async () => {
      server.stop();
      await runtime.stop();
      runtime.cards.close();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  process.exit(1);
}

if (import.meta.main) {
  void main();
}
