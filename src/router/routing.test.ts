import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAxi, type AxiBackend } from "../axi/engine.ts";
import { ConfigStore } from "../config/store.ts";
import type { FleetRuntime } from "../harness/runtime.ts";
import { startFleetHttpServer } from "../server/http.ts";
import { ModelRouter } from "./modelRouter.ts";

test("captain routing updates persist only in Fleet, invalidate sticky selection, and reset to Pi", async () => {
  const home = mkdtempSync(join(tmpdir(), "fleet-routing-"));
  let server: ReturnType<typeof startFleetHttpServer> | undefined;
  try {
    const configStore = new ConfigStore(home);
    const piTiersPath = join(home, "tiers.json"),
      piAuthPath = join(home, "auth.json");
    const pi = JSON.stringify({ tiers: { quick: { chain: ["missing/offline:low"] } } });
    writeFileSync(piTiersPath, pi);
    writeFileSync(
      piAuthPath,
      JSON.stringify({
        anthropic: { type: "api_key", key: "fixture" },
        "anthropic-2": { type: "api_key", key: "fixture2" },
      }),
    );
    const router = new ModelRouter(configStore.update({ piTiersPath, piAuthPath }));
    const token: string = crypto.randomUUID();
    server = startFleetHttpServer(
      {
        router,
        configStore,
        diagnostics: { setServerAddress() {} },
        getOperatorToken: () => token,
      } as unknown as FleetRuntime,
      { host: "127.0.0.1", port: 0 },
    );
    const origin = server.url.origin;
    const put = (tier: string, data: unknown, auth = token, site = origin) =>
      fetch(`${origin}/api/models/${tier}`, {
        method: "PUT",
        headers: { Origin: site, Authorization: `Bearer ${auth}`, "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
    const row = async (tier: string) => (await router.routingStatus()).rows.find((r) => r.tier === tier)!;
    expect(await row("titles")).toMatchObject({ source: "Pi tiers.json · quick", connected: false, failover: true });
    await router.resolve("quick", { stickyKey: "card" });
    const id = router.models.getModels("anthropic")[0]!.id;
    const chain = [`anthropic@anthropic-2/${id}:high`];
    expect((await put("quick", { chain }, "not-captain")).status).toBe(403);
    expect((await put("quick", { chain }, token, "http://foreign.invalid")).status).toBe(403);
    for (const invalid of [[], ["invalid"], ["a/b:bogus"]])
      expect((await put("quick", { chain: invalid })).status).toBe(400);
    expect((await put("quick", { chain })).status).toBe(200);
    expect(await router.resolve("quick", { stickyKey: "card" })).toMatchObject({
      provider: "anthropic-2",
      modelId: id,
      thinkingLevel: "high",
    });
    expect(new ConfigStore(home).get().tiers.quick?.chain).toEqual(chain);
    expect(await row("quick")).toMatchObject({ source: "fleet.yaml", connected: true, failover: false });
    router.markCooldown("anthropic-2");
    expect(await router.resolve("quick")).toBeNull();
    expect((await row("quick")).connected).toBe(true);
    expect(await router.resolveReviewer("anthropic")).toBeNull();
    expect((await put("reviewer", { chain: [`anthropic/${id}:low`], differentFamily: false })).status).toBe(200);
    expect((await router.resolveReviewer("anthropic"))?.provider).toBe("anthropic");
    expect((await put("quick", null)).status).toBe(200);
    expect(await row("quick")).toMatchObject({
      source: "Pi tiers.json",
      overridden: false,
      chain: ["missing/offline:low"],
    });
    expect(readFileSync(piTiersPath, "utf8")).toBe(pi);
    const mate = { role: "mate", mateId: "lane" } as const;
    const backend = { getModels: () => router.routingStatus() } as unknown as AxiBackend;
    const status = await runAxi(mate, backend, ["models"]);
    expect(status.exitCode).toBe(0);
    expect(status.stdout).toContain("Pi tiers.json");
    expect((await runAxi(mate, backend, ["models", "set", "quick"])).exitCode).toBe(2);
  } finally {
    await server?.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});
