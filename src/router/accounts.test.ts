import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FleetConfigSchema } from "../config/schema.ts";
import { runAxi, type AxiBackend } from "../axi/engine.ts";
import { accountSetupIssues } from '../system/diagnostics.ts';
import { AccountSignIn } from "./signIn.ts";
import { ModelRouter } from "./modelRouter.ts";
import { startFleetHttpServer } from "../server/http.ts";
import type { FleetRuntime } from "../harness/runtime.ts";

let home: string, shared: string, router: ModelRouter;
const fixture = JSON.stringify({
  anthropic: { type: "api_key", key: "fixture-private-key" },
  "anthropic-2": {
    type: "oauth",
    refresh: "fixture-refresh",
    access: "fixture-access",
    expires: 100,
  },
});
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "fleet-accounts-"));
  shared = join(home, "pi-auth.json");
  writeFileSync(shared, fixture);
  router = new ModelRouter(
    FleetConfigSchema.parse({
      dataDir: home,
      piAuthPath: shared,
      piTiersPath: join(home, "tiers.json"),
    }),
  );
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test("linked credentials stay in Pi; owned credentials, preferences and disconnect persist", async () => {
  const store = router.accounts;
  store.put("anthropic-team", { type: "api_key", key: "fixture-owned-key" });
  store.patch("anthropic-team", { name: "Team", preferred: true });
  expect(statSync(join(home, "secrets/accounts/store.json")).mode & 0o777).toBe(
    0o600,
  );
  const model = router.models.getModels("anthropic")[0]!;
  const r = new ModelRouter(
    FleetConfigSchema.parse({
      dataDir: home,
      piAuthPath: shared,
      piTiersPath: join(home, "unused"),
      tiers: { default: { chain: [`anthropic/${model.id}`] } },
    }),
  );
  expect((await r.resolve("default", { stickyKey: "sticky" }))?.provider).toBe(
    "anthropic-team",
  );
  r.markCooldown("anthropic-team");
  expect((await r.resolve("default", { stickyKey: "sticky" }))?.provider).toBe(
    "anthropic",
  );
  r.markCooldown("anthropic-team", 0);
  r.accounts.patch("anthropic-team", { paused: true });
  expect((await r.resolve("default"))?.provider).toBe("anthropic");
  expect(
    (await r.getAccountStatuses()).find((a) => a.id === "anthropic-2")?.status,
  ).toBe("Expired");
  await r.accounts.delete("anthropic");
  await r.accounts.delete("anthropic-team");
  expect(await r.accounts.read("anthropic")).toBeUndefined();
  expect(JSON.stringify(await r.getAccountStatuses())).not.toContain(
    "fixture-",
  );
  expect(readFileSync(shared, "utf8")).toBe(fixture);
});

test('expired account produces actionable diagnostics even with a healthy sibling', async () => {
  const issues = accountSetupIssues(await router.getAccountStatuses());
  expect(issues.map(i => i.id)).toEqual(['auth-signin-anthropic-2']);
  expect(issues[0]?.fixHint).toContain('Settings → Accounts');
});

test("mate accounts status is read-only and never encodes credentials", async () => {
  const principal = { role: "mate", mateId: "demo" } as const;
  const backend = {
    getAccounts: () => router.getAccountStatuses(),
  } as unknown as AxiBackend;
  const result = await runAxi(principal, backend, ["accounts", "status"]);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("anthropic-2");
  expect(result.stdout).not.toContain("fixture-");
  expect(
    (await runAxi(principal, backend, ["accounts", "delete", "anthropic"]))
      .exitCode,
  ).toBe(2);
});

test("discovers named /subs add slots before /login without using ambient auth", async () => {
  writeFileSync(
    join(home, "multi-pass.json"),
    JSON.stringify({
      subscriptions: [{ provider: "anthropic", index: 4, label: "Design" }],
    }),
  );
  const row = (await router.getAccountStatuses()).find(
    (a) => a.id === "anthropic-4",
  );
  expect(row?.name).toBe("Design");
  expect(row?.status).toBe("Needs sign-in");
  expect(row?.healthy).toBe(false);
});

for (const provider of ["openai-codex", "xai", "anthropic"])
  test(`native ${provider} login with a scripted upstream`, async () => {
    const orig = globalThis.fetch,
      session = new AccountSignIn(router);
    const payload = Buffer.from(
      JSON.stringify({
        "https://api.openai.com/auth": { chatgpt_account_id: "test-account" },
      }),
    ).toString("base64url");
    const privateToken = `fixture-private.${payload}.test`;
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/usercode"))
          return Response.json({
            device_auth_id: "private-device",
            user_code: "DISPLAY",
            interval: 0,
          });
        if (url.pathname.endsWith("/device/code"))
          return Response.json({
            device_code: "private-device",
            user_code: "DISPLAY",
            verification_uri: "https://accounts.x.ai/device",
            interval: 0.01,
            expires_in: 30,
          });
        if (url.pathname.endsWith("/deviceauth/token"))
          return Response.json({
            authorization_code: "private-auth-code",
            code_verifier: "private-verifier",
          });
        if (url.pathname.endsWith("/token"))
          return Response.json({
            access_token: privateToken,
            refresh_token: "private-refresh",
            expires_in: 3600,
          });
        if (url.pathname.endsWith("/wham/usage"))
          return Response.json({
            rate_limit: { primary_window: { used_percent: 30 } },
            plan_type: "plus",
            unused: privateToken,
          });
        throw new Error("Unexpected fixture request");
      },
      { preconnect: orig.preconnect },
    ) as typeof fetch;
    try {
      const { id } = session.start(provider);
      for (let i = 0; i < 150; i++) {
        const view = session.view(id);
        expect(JSON.stringify(view)).not.toContain(privateToken);
        if (view?.state === "code") session.submit(id, "fixture-manual");
        if (view?.state === "done" || view?.state === "failed") break;
        await Bun.sleep(10);
      }
      expect(session.view(id)?.state).toBe("done");
      const account = `${provider}-${id}`;
      expect((await router.accounts.read(account))?.type).toBe("oauth");
      if (provider === "openai-codex") {
        await router.refreshAllowance(account);
        const row = (await router.getAccountStatuses()).find(
          (a) => a.id === account,
        );
        expect(row?.remainingPercent).toBe(70);
        expect(row?.allowance?.plan).toBe("plus");
      }
      expect(JSON.stringify(await router.getAccountStatuses())).not.toContain(
        privateToken,
      );
    } finally {
      globalThis.fetch = orig;
    }
  });

test("API presents only the public challenge; copy-code submission persists privately and failures are opaque", async () => {
  const p = router.models.getProvider("anthropic")!;
  let fail = false;
  router.models.setProvider({
    ...p,
    auth: {
      ...p.auth,
      oauth: {
        ...p.auth.oauth!,
        login: async (i) => {
          if (fail) throw new Error("fixture-private-error");
          expect(
            await i.prompt({
              type: "select",
              message: "",
              options: [{ id: "copy_code", label: "code" }],
            }),
          ).toBe("copy_code");
          i.notify({
            type: "auth_url",
            url: "https://claude.ai/oauth/authorize?client_id=test",
          });
          expect(
            await i.prompt({ type: "manual_code", message: "paste" }),
          ).toBe("fixture-pasted-code");
          return {
            type: "oauth",
            expires: Date.now() + 60000,
            refresh: "fixture-refresh",
            access: "fixture-access",
          };
        },
      },
    },
  });
  const server = startFleetHttpServer(
    {
      router,
      configStore: { get: () => ({}) },
      diagnostics: { setServerAddress() {} },
      scrubber: { scrubText: () => "" },
    } as unknown as FleetRuntime,
    { port: 0 },
  );
  const req = async (path: string, method = "GET", body?: unknown) => {
    const res = await fetch(new URL("/api/accounts" + path, server.url), {
      method,
      body: body ? JSON.stringify(body) : undefined,
    });
    const raw = await res.text();
    expect(raw).not.toContain("fixture-");
    return JSON.parse(raw);
  };
  try {
    const { id } = await req("/login", "POST", { provider: "anthropic" });
    expect((await req("/login/" + id)).state).toBe("code");
    await req("/login/" + id, "POST", { code: "fixture-pasted-code" });
    expect((await req("/login/" + id)).state).toBe("done");
    expect((await req("")).accounts).toHaveLength(
      (await router.getAccountStatuses()).length,
    );
    fail = true;
    const bad = await req("/login", "POST", { provider: "anthropic" });
    expect((await req("/login/" + bad.id)).state).toBe("failed");
    expect(
      (await req("/login", "POST", { provider: "antigravity" })).id,
    ).toBeUndefined();
    expect(readFileSync(shared, "utf8")).toBe(fixture);
  } finally {
    await server.stop(true);
  }
});
