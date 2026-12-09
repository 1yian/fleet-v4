import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { findChromeBinary } from "./cdp.ts";

if (process.argv[2] !== "--fixture") {
  const home = mkdtempSync(join(tmpdir(), "fleet-inline-decisions-"));
  try {
    const child = Bun.spawn([process.execPath, import.meta.filename, "--fixture", ...process.argv.slice(2)], {
      env: { ...process.env, HOME: home, FLEET_HOME: home, CHROME_PATH: findChromeBinary() },
      stdout: "inherit", stderr: "inherit",
    });
    process.exitCode = await child.exited;
  } finally { rmSync(home, { recursive: true, force: true }); }
  process.exit(process.exitCode ?? 0);
}

const before = process.argv.includes("--before");
const output = resolve(process.env.FLEET_SHOTS_DIR ?? "artifacts/c-232");
mkdirSync(output, { recursive: true });
const home = process.env.FLEET_HOME!;
assert(home === process.env.HOME && home.startsWith(join(tmpdir(), "fleet-inline-decisions-")));
const { createFleetInstance } = await import("../src/cli.ts");
const { startFleetHttpServer } = await import("../src/server/http.ts");
const runtime = await createFleetInstance({ fleetHome: home, startScheduler: false });
const mateId = "firstmate";
const mate = runtime.mintAxiToken({ role: "mate", mateId });
const addMessage = (text: string, role: "user" | "assistant", ts: number) => {
  const message = { id: crypto.randomUUID(), mateId, role, text, ts };
  runtime.getChatHistory(mateId).push(message);
  runtime.bus.publish("chat.message", { message });
};
const emit = async (title: string, summary: string, flags: string[] = []) => {
  const emitted = await runtime.executeAxi(mate, ["emit", "--title", title, "--summary", summary, "--force-ask", "--actions", JSON.stringify([
    { id: "choose", label: "Use this plan", isDefault: true, effect: "approve" },
    { id: "decline", label: "Decline", effect: "decline" },
  ]), ...flags]);
  assert.equal(emitted.exitCode, 0, emitted.stdout);
  assert.match(emitted.stdout, /status: surfaced/u);
};
const earlier = "Compare the dealer options and ask me before choosing one.";
const later = "I’ve gathered the opening hours for both dealers while you decide.";
const title = "Dealer details needed for seller changes and the next round of regional onboarding";
const secondTitle = "How should the Cleo database rebuild handle account records from the previous migration?";
addMessage(earlier, "user", Date.now() - 1000);
const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const url = `http://127.0.0.1:${server.port}`;
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, chromiumSandbox: process.env.FLEET_WORKER_SANDBOX !== "1" });
try {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  await context.route("**/*", route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
  const chat = await context.newPage();
  const connected = chat.waitForResponse(r => r.url() === `${url}/api/events` && r.ok());
  await chat.goto(url);
  await connected;
  const firstMessage = chat.getByText(earlier, { exact: true });
  await firstMessage.waitFor();
  await emit(title, "Both dealers can handle the change. Choose whether to start onboarding with the regional dealer.");
  addMessage(later, "assistant", Date.now() + 1);
  const nextMessage = chat.getByText(later, { exact: true });
  const heading = chat.getByRole("heading", { name: before ? title.slice(0, 36) : title, exact: true });
  await nextMessage.waitFor();
  await heading.waitFor();
  const y = async (locator: typeof heading) => (await locator.boundingBox())!.y;
  assert(await y(firstMessage) < await y(heading));
  assert(before ? await y(nextMessage) < await y(heading) : await y(heading) < await y(nextMessage), "Decision must appear between the messages, not after both");
  await chat.screenshot({ path: join(output, before ? "before.png" : "after.png") });

  if (!before) {
    const first = chat.getByRole("article", { name: title, exact: true });
    await first.getByRole("button", { name: "Use this plan" }).click();
    await first.getByText("Resolved", { exact: true }).waitFor();
    assert.equal(await first.getByRole("button", { name: "Use this plan" }).count(), 0);
    assert(await y(heading) < await y(nextMessage), "Answered decision must stay at its original position");

    const task = runtime.cards.create({ mate: mateId, title: "Cleo rebuild", body: "Rebuild the database." });
    await emit(secondTitle, "Choose which records to migrate.", ["--card", task.id]);
    const second = chat.getByRole("article", { name: secondTitle, exact: true });
    await second.getByRole("button", { name: "Use this plan" }).waitFor();
    const inbox = await context.newPage();
    await inbox.goto(url);
    await inbox.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: /^Inbox\b/u }).click();
    await inbox.getByRole("tab", { name: "Needs you (1)" }).waitFor();
    await inbox.getByRole("article", { name: secondTitle, exact: true }).getByRole("button", { name: "Use this plan" }).click();
    await inbox.getByText("Nothing waiting on you").waitFor();
    await second.getByText("Resolved", { exact: true }).waitFor();
    await inbox.close();
    await chat.reload();
    await first.getByText("Resolved", { exact: true }).waitFor();
    await second.getByText("Resolved", { exact: true }).waitFor();
    assert(await y(heading) < await y(nextMessage));
    await chat.screenshot({ path: join(output, "resolved.png") });

    const now = Date.now();
    for (let i = 0; i < 18; i++) addMessage(`Later follow-up ${i}. ${"The rollout is ready to continue. ".repeat(12)}`, "assistant", now + i);
    await chat.getByText(/^Later follow-up 17\./u).waitFor();
    await chat.reload();
    await chat.getByText(/^Later follow-up 17\./u).waitFor();
    assert.equal(await first.count(), 0, "The old decision must not be appended to the latest chat page");
    const viewport = chat.locator(".fleet-chat .overscroll-y-contain");
    await viewport.evaluate(el => { el.scrollTop = 0; });
    await first.getByText("Resolved", { exact: true }).waitFor();
    assert(await y(firstMessage) < await y(heading) && await y(heading) < await y(nextMessage));
  }
  console.log(before ? "Captured the pinned, truncated baseline" : "Inline decisions, full titles, and chat and Inbox resolution verified");
} finally {
  await browser.close();
  server.stop(true);
  await runtime.stop();
}
