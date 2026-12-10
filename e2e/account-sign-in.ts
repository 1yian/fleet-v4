import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { findChromeBinary } from "./cdp.ts";

const home = mkdtempSync(join(tmpdir(), "fleet-account-login-")), shots = process.argv[2];
try {
  new ConfigStore(home).update({ piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });
  writeFileSync(join(home, "multi-pass.json"), JSON.stringify({ subscriptions: [{ provider: "anthropic", index: 2, label: "Design team" }] }));
  const adc = join(home, "adc.json");
  writeFileSync(adc, "{}");
  writeFileSync(join(home, ".env"), `GOOGLE_APPLICATION_CREDENTIALS='${adc}'\nGOOGLE_CLOUD_PROJECT=fixture-project\nGOOGLE_CLOUD_LOCATION=global\n`);
  for (const key of ["GOOGLE_CLOUD_API_KEY", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GCLOUD_PROJECT"]) delete process.env[key];
  process.env.GOOGLE_APPLICATION_CREDENTIALS = join(home, "missing-adc.json");
  const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false, peerDiscovery: () => [] });
  const provider = runtime.router.models.getProvider("anthropic")!, oauth = provider.auth.oauth!;
  let promptFirst = true, releasePrompt!: () => void;
  runtime.router.models.setProvider({ ...provider, auth: { ...provider.auth, oauth: { ...oauth, login: async (interaction) => {
    assert.equal(await interaction.prompt({ type: "select", message: "Method", options: [{ id: "copy_code", label: "Copy code" }] }), "copy_code");
    const prompt = () => interaction.prompt({ type: "manual_code", message: "Code" });
    const pending = promptFirst ? prompt() : undefined;
    interaction.notify({ type: "auth_url", url: "https://provider.invalid/authorize?state=fixture-state" });
    if (!pending) await new Promise<void>((resolve) => { releasePrompt = resolve; });
    const code = await (pending ?? prompt());
    if (code !== "fixture-code#fixture-state") throw new Error("OAuth state mismatch; body=private fixture details");
    return { type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: Date.now() + 3600000 };
  } } } });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const browser = await chromium.launch({ executablePath: findChromeBinary(), args: ["--no-sandbox"] });
  try {
    const base = `http://127.0.0.1:${server.port}`, context = await browser.newContext({ reducedMotion: "reduce" });
    await context.route("**/*", (route) => route.request().url().startsWith(base) ? route.continue() : route.request().url() === "https://provider.invalid/authorize?state=fixture-state" ? route.fulfill({ body: "fixture-code#fixture-state", contentType: "text/plain" }) : route.abort());
    const open = async () => {
      const page = await context.newPage(); await page.goto(base);
      await page.getByRole("button", { name: "configure in Settings" }).click();
      await page.getByRole("button", { name: "Accounts", exact: true }).click();
      return page;
    };
    const page = await open(), other = await open();
    const vertex = page.locator("section").filter({ has: page.getByText("Google Vertex AI", { exact: true }) });
    await vertex.getByText("Not connected", { exact: true }).waitFor();
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    await page.getByRole("button", { name: "Models", exact: true }).click();
    await page.getByRole("button", { name: "Accounts", exact: true }).click();
    await vertex.getByText("Connected", { exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByLabel("Authorization code").waitFor();
    await other.getByRole("button", { name: "Sign in", exact: true }).click();
    await other.getByText(/Another sign-in is in progress/).waitFor();
    const input = page.getByLabel("Authorization code"), link = page.getByRole("link", { name: "Open provider sign-in" });
    const [providerPage] = await Promise.all([page.waitForEvent("popup"), link.click()]);
    const code = await providerPage.locator("body").innerText(); await providerPage.close();
    await input.fill(code);
    if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: join(shots, "paste-mobile.png") }); }
    await page.getByRole("button", { name: "Submit code" }).click();
    await page.getByText("Account connected.", { exact: true }).waitFor();
    await page.locator("section").filter({ has: page.getByRole("heading", { name: "Claude", exact: true }) }).getByText("Connected", { exact: true }).waitFor();
    if (shots) await page.screenshot({ path: join(shots, "connected-mobile.png") });
    promptFirst = false;
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole("button", { name: "Sign in again" }).click();
    await input.fill("wrong-code#wrong-state"); await page.getByRole("button", { name: "Submit code" }).click();
    await page.getByText("Verifying code…").waitFor(); releasePrompt();
    await page.getByText("Sign-in failed: OAuth state mismatch", { exact: true }).waitFor();
    if (shots) await page.screenshot({ path: join(shots, "provider-error.png") });
    console.log("PASS: mobile provider link, both callback orders, competing login, pasted code, connected account, scrubbed failure, and Vertex ADC environment precedence.");
  } finally { await browser.close(); server.stop(true); await runtime.stop(); runtime.cards.close(); }
} finally { rmSync(home, { recursive: true, force: true }); }
