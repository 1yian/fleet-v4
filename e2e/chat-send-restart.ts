import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chromium, webkit } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import type { ChatMessage } from "../src/harness/runtime.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";
import { screenshot } from "./screenshot.ts";

const text = "Check the release status before deployment.";
const reply = "Release status confirmed.";
const previousAlert = "Chat request failed. Check the conversation before resending.";
const failureAlert = "Message not sent. Your draft is ready to resend.";

if (process.argv[2] === "--server") {
  const [home, port, gateUrl] = process.argv.slice(3) as [string, string, string];
  new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
  const runtime = await createFleetInstance({
    fleetHome: home,
    peerDiscovery: () => [],
    beforeStart: (instance) => installFauxE2eProviders(instance.router.models, {
      scenario(input) {
        if (input.includes(text)) return gateUrl
          ? fauxAssistantMessage([fauxToolCall("bash", { command: `curl -fsS ${gateUrl}` })], { stopReason: "toolUse" })
          : fauxAssistantMessage(reply);
      },
    }),
  });
  const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: Number(port), webDistDir: process.env.CHAT_SEND_WEB_DIST });
  console.log(`LISTENING ${server.port}`);
} else {
  const home = mkdtempSync(join(tmpdir(), "fleet-chat-send-restart-"));
  const shots = process.argv[2];
  const baseline = Boolean(process.env.CHAT_SEND_WEB_DIST);
  if (shots) mkdirSync(shots, { recursive: true });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const gate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { entered.resolve(); await release.promise; return new Response("ok"); } });
  const spawn = (port: number, gateUrl: string) => Bun.spawn([process.execPath, import.meta.path, "--server", home, String(port), gateUrl], { stdout: "pipe", stderr: "inherit" });
  let fleet = spawn(0, gate.url.href);
  const ready = async () => {
    const reader = fleet.stdout.getReader();
    let output = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error("Fleet exited before listening");
        output += new TextDecoder().decode(value);
        const port = output.match(/LISTENING (\d+)/u)?.[1];
        if (port) return Number(port);
      }
    } finally { reader.releaseLock(); }
  };
  try {
    const port = await ready(), url = `http://127.0.0.1:${port}`, chatUrl = `${url}/api/chats/firstmate`, postUrl = `${chatUrl}/messages`;
    const history = async () => ((await (await fetch(chatUrl)).json()) as { messages: ChatMessage[] }).messages.filter((msg) => msg.role === "user" && msg.text === text);
    const launchChrome = () => chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" });
    const browser = await launchChrome();
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(url);
      let posts = 0;
      page.on("request", (request) => { if (request.method() === "POST" && request.url() === postUrl) posts++; });
      await page.getByRole("textbox", { name: "Message First Mate" }).fill(text);
      await page.getByRole("button", { name: "Send message" }).click();
      await entered.promise;
      assert.equal((await history()).length, 1, "Fleet stored the message while the POST is still open");
      const cut = page.waitForEvent("requestfailed", { predicate: (request) => request.method() === "POST" && request.url() === postUrl });
      const offline = baseline ? undefined : page.waitForEvent("requestfailed", { predicate: (request) => request.url().startsWith(`${postUrl}/receipt/`) });
      fleet.kill("SIGKILL");
      await Promise.all([fleet.exited, cut, offline]);
      const receipt = baseline ? undefined : page.waitForResponse((response) => response.ok() && response.url().startsWith(`${postUrl}/receipt/`));
      fleet = spawn(port, "");
      assert.equal(await ready(), port);
      if (receipt) assert.deepEqual(await (await receipt).json(), { stored: true });
      await page.getByText(reply, { exact: true }).waitFor();
      assert.equal(await page.locator("main .fleet-user-message").filter({ hasText: text }).count(), 1);
      if (baseline) await page.getByRole("alert").filter({ hasText: previousAlert }).waitFor();
      else assert.equal(await page.locator("main form [role=alert]").count(), 0);
      assert.equal(posts, 1, "Recovery never resends the POST");
      assert.equal((await history()).length, 1, "Fleet retained exactly one message after restart");
      if (shots) await page.screenshot({ path: join(shots, "restart-chrome-desktop.png") });
    } finally { await browser.close(); }

    if (shots) await screenshot(url, join(shots, "chat-ready.png"), 'textarea[aria-label="Message First Mate"]');
    for (const [engine, launch] of [["chrome", launchChrome], ...(shots ? [["webkit", () => webkit.launch({ executablePath: process.env["FLEET_E2E_WEBKIT"] })]] as const : [])] as const) {
      const browser = await launch();
      try {
        for (const [layout, width, height] of [["desktop", 1440, 900], ["phone", 390, 844]] as const) {
          const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: shots ? 2 : 1 });
          try {
            await page.goto(url);
            await page.route(postUrl, (route) => route.abort());
            const draft = page.getByRole("textbox", { name: "Message First Mate" });
            await draft.fill(text);
            await page.getByRole("button", { name: "Send message" }).click();
            await page.getByRole("alert").filter({ hasText: baseline ? previousAlert : failureAlert }).waitFor();
            assert.equal(await draft.inputValue(), baseline ? "" : text, `${engine} ${layout}: failed draft`);
            assert.equal((await history()).length, 1, "The identical earlier message did not count as delivery");
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `${engine} ${layout}: no horizontal overflow`);
            if (shots) await page.screenshot({ path: join(shots, `true-failure-${engine}-${layout}.png`) });
          } finally { await page.close(); }
        }
      } finally { await browser.close(); }
    }
    console.log(`PASS: ${baseline ? "baseline shows false failure and loses unsent draft" : "restart recovered without a false alert or duplicate; a dropped POST surfaced an error and kept the draft"}`);
  } finally {
    fleet.kill();
    await fleet.exited;
    release.resolve();
    gate.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}
