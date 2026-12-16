import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { CdpPage } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
const home = mkdtempSync(join(tmpdir(), "fleet-chat-steer-"));

const makeGate = () => ({ entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() });
const gates = new Map<string, ReturnType<typeof makeGate>>();
const resetGates = (names: string[]) => {
  gates.clear();
  for (const name of names) gates.set(name, makeGate());
};

const gateServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 120,
  async fetch(req) {
    const name = new URL(req.url).pathname.slice(1);
    const gate = gates.get(name);
    if (!gate) return new Response("ok");
    gate.entered.resolve();
    await gate.release.promise;
    return new Response(`released:${name}`);
  },
});

const gateUrl = (name: string) => `${gateServer.url.href}${name}`;

let server: ReturnType<typeof startFleetHttpServer> | undefined;
let runtime: Awaited<ReturnType<typeof createFleetInstance>> | undefined;
let page: CdpPage | undefined;

const rectOf = (p: CdpPage, expr: string) =>
  p.eval<{ top: number; bottom: number; left: number; right: number }>(`(() => { const el = ${expr}; if (!el) return null; const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; })()`);

try {
  new ConfigStore(home).update({ piAuthPath: join(home, "no-auth"), piTiersPath: join(home, "no-tiers") });
  runtime = await createFleetInstance({
    fleetHome: home,
    peerDiscovery: () => [],
    beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
      scenario(text, round) {
        if (text.includes("Audit the release pipeline")) {
          if (round === 0) return fauxAssistantMessage([fauxThinking("Reading the release version."), fauxToolCall("bash", { command: "printf 'v4'" })], { stopReason: "toolUse" });
          if (round === 1) {
            return fauxAssistantMessage([
              fauxThinking("Checking configured models and running pre-release checks."),
              fauxToolCall("codemode", {
                code: `await tools.bash({ command: "fleet models" }); await tools.bash({ command: "curl -fsS ${gateUrl("d1")}" }); await tools.bash({ command: "curl -fsS ${gateUrl("d2")}" }); return "pre-checks-done";`,
              }),
            ], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage("Release audit finished without steer.");
        }
        if (text.includes("Also include the mobile build numbers")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxThinking("Collecting mobile build numbers as requested by captain steer."),
              fauxToolCall("bash", { command: `printf 'mobile-builds-v4' && curl -fsS ${gateUrl("d3")}` }),
            ], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage("Release audit complete, including mobile build numbers (v4).");
        }
        if (text.includes("Verify phone release status")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxThinking("Running phone verification steps."),
              fauxToolCall("codemode", {
                code: `await tools.bash({ command: "fleet models" }); await tools.bash({ command: "curl -fsS ${gateUrl("p1")}" }); await tools.bash({ command: "curl -fsS ${gateUrl("p2")}" }); return "phone-pre-done";`,
              }),
            ], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage("Phone release check done.");
        }
        if (text.includes("Add iOS build checksum")) {
          if (round === 0) {
            return fauxAssistantMessage([
              fauxThinking("Checking iOS build checksum after steer delivery."),
              fauxToolCall("bash", { command: `printf 'ios-sha256-ok' && curl -fsS ${gateUrl("p3")}` }),
            ], { stopReason: "toolUse" });
          }
          return fauxAssistantMessage("Phone release check complete with iOS build checksum.");
        }
        if (text.includes("Then draft the release notes")) {
          return fauxAssistantMessage("Drafted the release notes after the audit.");
        }
      },
    }),
  });
  server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
  const baseUrl = `http://127.0.0.1:${server.port}`;

  page = await CdpPage.launch({ userDataDir: join(home, "chrome"), captureShots: Boolean(shots) });

  const runSteerCheck = async (opts: {
    prefix: string;
    width: number;
    height: number;
    firstPrompt: string;
    steerPrompt: string;
    withdrawnPrompt?: string;
    gate1: string;
    gate2: string;
    gate3: string;
    postToolMarker: string;
    finalReply: string;
  }) => {
    resetGates([opts.gate1, opts.gate2, opts.gate3]);
    await page!.setViewport(opts.width, opts.height, shots ? 2 : 1);
    await page!.goto(baseUrl);
    const composer = 'textarea[placeholder*="Message First Mate"]';
    await page!.waitForSelector(composer);

    await page!.fill(composer, opts.firstPrompt);
    await page!.clickSelector('button[aria-label="Send message"]:not(:disabled)');
    await gates.get(opts.gate1)!.entered.promise;

    await page!.waitFor(`(() => {
      const prompt = [...document.querySelectorAll('main .fleet-user-message')].findLast(el => el.textContent?.includes(${JSON.stringify(opts.firstPrompt)}));
      const btn = [...document.querySelectorAll('[data-activity-drawer] > button')].at(-1);
      return Boolean(prompt && btn && btn.getBoundingClientRect().top > prompt.getBoundingClientRect().bottom && btn.getAttribute("aria-expanded") === "false" && / \u00b7 \\d/u.test(btn.textContent ?? ""));
    })()`, `${opts.prefix}: collapsed running drawer with elapsed time below prompt`);
    assert(!await page!.eval("document.querySelector('main').innerText.includes('$ fleet models')"), "Live command is hidden until expansion");

    const openLiveDrawer = async () => {
      await page!.eval(`(() => {
        const btn = [...document.querySelectorAll('[data-activity-drawer] > button')].at(-1);
        if (btn && btn.getAttribute('aria-expanded') === 'false') btn.click();
      })()`);
      await Bun.sleep(350);
    };
    await openLiveDrawer();
    await page!.waitForText(opts.gate1);
    await page!.waitForText("$ fleet models");
    assert(!await page!.eval("document.querySelector('main').innerText.includes('Checked models')"));
    if (opts.prefix === "desktop") {
      const content = await page!.eval<string>("document.querySelector('[data-activity-drawer]').innerText");
      assert.match(content, /Reading the release version\.[\s\S]+\$ printf 'v4'[\s\S]+Checking configured models[\s\S]+Run codemode script[\s\S]+\$ fleet models/u);
    }

    await page!.fill(composer, opts.steerPrompt);
    await page!.clickSelector('button[aria-label="Send message"]:not(:disabled)');
    await page!.waitForText("Steering · delivered at next step");
    await page!.waitForText("Remove");

    const assertPendingBelowWorking = async (expectedToolText: string) => {
      await page!.waitFor(`(() => {
        const command = [...document.querySelectorAll('main button, main span')].filter(el => el.textContent?.trim() === '$ fleet models').at(-1);
        const tool = [...document.querySelectorAll('main span')].filter(el => el.textContent?.includes(${JSON.stringify(expectedToolText)})).at(-1);
        const steer = [...document.querySelectorAll('main .fleet-user-message')].findLast(el => el.textContent?.includes(${JSON.stringify(opts.steerPrompt)}));
        const form = document.querySelector('main form');
        return Boolean(command && tool && steer && form && steer.getBoundingClientRect().bottom <= form.getBoundingClientRect().top + 1);
      })()`, `${opts.prefix}: live tool ${expectedToolText} and pending steer visible above composer`);
      const positions = await page!.eval<{
        commandBottom: number;
        toolBottom: number;
        steerTop: number;
        steerBottom: number;
        composerTop: number;
      }>(`(() => {
        const command = [...document.querySelectorAll('main button, main span')].filter(el => el.textContent?.trim() === '$ fleet models').at(-1);
        const tool = [...document.querySelectorAll('main span')].filter(el => el.textContent?.includes(${JSON.stringify(expectedToolText)})).at(-1);
        const steer = [...document.querySelectorAll('main .fleet-user-message')].findLast(el => el.textContent?.includes(${JSON.stringify(opts.steerPrompt)}));
        const form = document.querySelector('main form');
        return {
          commandBottom: command.getBoundingClientRect().bottom,
          toolBottom: tool.getBoundingClientRect().bottom,
          steerTop: steer.getBoundingClientRect().top,
          steerBottom: steer.getBoundingClientRect().bottom,
          composerTop: form.getBoundingClientRect().top,
        };
      })()`);
      assert(positions.commandBottom <= positions.steerTop + 1, `${opts.prefix}: command (${positions.commandBottom}) must sit above pending steer (${positions.steerTop})`);
      assert(positions.toolBottom <= positions.steerTop + 1, `${opts.prefix}: live tool row ${expectedToolText} (${positions.toolBottom}) must sit above pending steer (${positions.steerTop})`);
      assert(positions.steerBottom <= positions.composerTop + 1, `${opts.prefix}: pending steer (${positions.steerBottom}) must sit above composer (${positions.composerTop})`);
    };

    await assertPendingBelowWorking(opts.gate1);

    gates.get(opts.gate1)!.release.resolve();
    await gates.get(opts.gate2)!.entered.promise;
    await assertPendingBelowWorking(opts.gate2);

    if (opts.withdrawnPrompt) {
      await page!.fill(composer, opts.withdrawnPrompt);
      await page!.clickSelector('button[aria-label="Send message"]:not(:disabled)');
      const removeNote = `([...document.querySelectorAll('main .fleet-user-message')].findLast(el => el.textContent?.includes(${JSON.stringify(opts.withdrawnPrompt)}))?.parentElement?.querySelector('small button'))`;
      await page!.waitFor(`Boolean(${removeNote})`, "Remove control on the confirmed second steer");
      await page!.eval(`${removeNote}.click()`);
      await page!.waitForText("Withdrawn");
      await assertPendingBelowWorking(opts.gate2);
      const withdrawnTop = await page!.eval<number>(`(() => {
        const command = [...document.querySelectorAll('main button, main span')].filter(el => el.textContent?.trim() === '$ fleet models').at(-1);
        const bubble = [...document.querySelectorAll('main .fleet-user-message')].findLast(el => el.textContent?.includes(${JSON.stringify(opts.withdrawnPrompt)}));
        return bubble.getBoundingClientRect().top - command.getBoundingClientRect().bottom;
      })()`);
      assert(withdrawnTop >= -1, `${opts.prefix}: withdrawn steer must stay below live Working block`);
    }

    if (opts.width <= 400) {
      assert.equal(await page!.eval(`innerWidth === ${opts.width} && document.documentElement.scrollWidth === innerWidth`), true, `${opts.prefix}: phone viewport must not overflow horizontally`);
      const rows = await page!.eval<{
        done: { chevronRight: number; rowH: number };
        running: { textOverflow: string; overflowX: string; whiteSpace: string; children: number; scrollW: number; clientW: number; chevronRight: number; rowH: number };
      }>(`(() => {
        const btns = [...document.querySelectorAll('[data-activity-drawer] button:not([aria-expanded])')];
        const find = (needle) => btns.findLast((b) => b.textContent?.includes(needle));
        const measure = (btn) => {
          const span = btn.querySelector('span.fleet-shimmer') ?? btn.querySelector('span.truncate');
          const svg = [...btn.querySelectorAll('svg')].at(-1);
          const cs = getComputedStyle(span);
          return {
            textOverflow: cs.textOverflow,
            overflowX: cs.overflowX,
            whiteSpace: cs.whiteSpace,
            children: span.children.length,
            scrollW: span.scrollWidth,
            clientW: span.clientWidth,
            chevronRight: svg.getBoundingClientRect().right,
            rowH: btn.getBoundingClientRect().height,
          };
        };
        return { done: measure(find(${JSON.stringify(opts.gate1)})), running: measure(find(${JSON.stringify(opts.gate2)})) };
      })()`);
      assert.equal(rows.running.textOverflow, "ellipsis", `${opts.prefix}: running tool row must truncate with ellipsis`);
      assert.equal(rows.running.overflowX, "hidden", `${opts.prefix}: running tool row must clip overflow`);
      assert.equal(rows.running.whiteSpace, "nowrap", `${opts.prefix}: running tool row must stay single-line`);
      assert.equal(rows.running.children, 0, `${opts.prefix}: running tool row must not wrap shimmer in a separate box`);
      assert(rows.running.scrollW > rows.running.clientW, `${opts.prefix}: running tool row should overflow on phone width`);
      assert(Math.abs(rows.running.chevronRight - rows.done.chevronRight) <= 1, `${opts.prefix}: running chevron must align with finished row`);
      assert(Math.abs(rows.running.rowH - rows.done.rowH) <= 1, `${opts.prefix}: running row height must match finished row`);
    }
    if (shots) await page!.screenshot(join(shots, `${opts.prefix}-pending.png`));

    gates.get(opts.gate2)!.release.resolve();
    await gates.get(opts.gate3)!.entered.promise;

    await page!.waitFor(`!document.querySelector('main').innerText.includes('Steering · delivered at next step')`, "steer delivered");
    await page!.waitForText(opts.postToolMarker);

    const midDelivery = await page!.eval<{ preCommandBottom: number; steerTop: number; steerBottom: number; postWorkingTop: number }>(`(() => {
      const command = [...document.querySelectorAll('main button, main span')].filter(el => el.textContent?.trim() === '$ fleet models').at(-1);
      const steer = [...document.querySelectorAll('main .fleet-user-message')].findLast(el => el.textContent?.includes(${JSON.stringify(opts.steerPrompt)}));
      const postWorking = [...document.querySelectorAll('main button[aria-expanded]')].findLast(el => el.textContent?.includes(${JSON.stringify(opts.postToolMarker)}));
      return {
        preCommandBottom: command.getBoundingClientRect().bottom,
        steerTop: steer.getBoundingClientRect().top,
        steerBottom: steer.getBoundingClientRect().bottom,
        postWorkingTop: postWorking.getBoundingClientRect().top,
      };
    })()`);
    assert(midDelivery.preCommandBottom <= midDelivery.steerTop + 1, `${opts.prefix}: pre-delivery command must be above delivered steer`);
    assert(midDelivery.steerBottom <= midDelivery.postWorkingTop + 1, `${opts.prefix}: post-delivery live Working must be below delivered steer`);

    gates.get(opts.gate3)!.release.resolve();
    await page!.waitForText(opts.finalReply);
    await page!.waitFor(`!document.querySelector('button[aria-label="Stop"]')`, "turn settled");

    const verifyFinalOrder = async (stage: string) => {
      await page!.eval(`(() => {
        for (const btn of document.querySelectorAll('main button[aria-expanded="false"]')) btn.click();
      })()`);
      await page!.waitForText(opts.gate2);
      assert.equal(await page!.eval(`document.querySelector('main').innerText.includes(${JSON.stringify(opts.postToolMarker)})`), false, `${opts.prefix} (${stage}): the answered segment no longer exposes its tools`);
      await Bun.sleep(350);
      const order = await page!.eval<{
        promptTop: number;
        preCommandTop: number;
        preToolTop: number;
        steerTop: number;
        replyHasDrawer: boolean;
        replyTop: number;
        hasSteeringLabel: boolean;
      }>(`(() => {
        const prompt = [...document.querySelectorAll('main .fleet-user-message')].findLast(el => el.textContent?.includes(${JSON.stringify(opts.firstPrompt)}));
        const preCommand = [...document.querySelectorAll('main button, main span')].filter(el => el.textContent?.trim() === '$ fleet models').at(-1);
        const preTool = [...document.querySelectorAll('main span')].filter(el => el.textContent?.includes(${JSON.stringify(opts.gate2)})).at(-1);
        const steer = [...document.querySelectorAll('main .fleet-user-message')].findLast(el => el.textContent?.includes(${JSON.stringify(opts.steerPrompt)}));
        const reply = [...document.querySelectorAll('main [data-fleet-openui]')].findLast(el => el.textContent?.includes(${JSON.stringify(opts.finalReply)}));
        return {
          promptTop: prompt.getBoundingClientRect().top,
          preCommandTop: preCommand.getBoundingClientRect().top,
          preToolTop: preTool.getBoundingClientRect().top,
          steerTop: steer.getBoundingClientRect().top,
          replyHasDrawer: !!reply.closest('[data-transcript-row]').querySelector('[data-activity-drawer]'),
          replyTop: reply.getBoundingClientRect().top,
          hasSteeringLabel: document.querySelector('main').innerText.includes('Steering · delivered at next step'),
        };
      })()`);
      assert.equal(order.hasSteeringLabel, false, `${opts.prefix} (${stage}): Steering label must be cleared after delivery`);
      assert(order.promptTop < order.preToolTop, `${opts.prefix} (${stage}): prompt < preTool`);
      assert(order.preToolTop < order.steerTop, `${opts.prefix} (${stage}): preTool (${order.preToolTop}) must be before steer (${order.steerTop})`);
      assert(order.preCommandTop < order.steerTop, `${opts.prefix} (${stage}): preCommand (${order.preCommandTop}) must be before steer (${order.steerTop})`);
      assert(order.steerTop < order.replyTop, `${opts.prefix} (${stage}): steer must be before final reply`);
      assert.equal(order.replyHasDrawer, false, `${opts.prefix} (${stage}): no Thinking drawer on the final reply`);
    };

    await verifyFinalOrder("delivered");
    if (shots) {
      await page!.eval(`(() => { const vp = document.querySelector('main .overflow-y-auto'); if (vp) vp.scrollTop = vp.scrollHeight; })()`);
      await page!.screenshot(join(shots, `${opts.prefix}-delivered.png`));
    }

    await page!.reload();
    await page!.waitForText(opts.finalReply);
    await verifyFinalOrder("reloaded");
    if (opts.width <= 400) {
      assert.equal(await page!.eval(`innerWidth === ${opts.width} && document.documentElement.scrollWidth === innerWidth`), true, `${opts.prefix}: phone viewport must not overflow after reload`);
    }
    if (shots) {
      await page!.eval(`(() => { const vp = document.querySelector('main .overflow-y-auto'); if (vp) vp.scrollTop = vp.scrollHeight; })()`);
      await page!.screenshot(join(shots, `${opts.prefix}-reloaded.png`));
    }
  };

  await runSteerCheck({
    prefix: "desktop",
    width: 1440,
    height: 900,
    firstPrompt: "Audit the release pipeline before shipping",
    steerPrompt: "Also include the mobile build numbers",
    withdrawnPrompt: "Nevermind this extra note",
    gate1: "d1",
    gate2: "d2",
    gate3: "d3",
    postToolMarker: "mobile-builds-v4",
    finalReply: "Release audit complete, including mobile build numbers (v4).",
  });

  await runSteerCheck({
    prefix: "phone",
    width: 390,
    height: 844,
    firstPrompt: "Verify phone release status",
    steerPrompt: "Add iOS build checksum",
    gate1: "p1",
    gate2: "p2",
    gate3: "p3",
    postToolMarker: "ios-sha256-ok",
    finalReply: "Phone release check complete with iOS build checksum.",
  });

  resetGates(["d1", "d2"]);
  await page.setViewport(1440, 900, 1);
  await page.goto(baseUrl);
  const composer = 'textarea[placeholder*="Message First Mate"]';
  await page.fill(composer, "Audit the release pipeline before shipping");
  await page.clickSelector('button[aria-label="Send message"]:not(:disabled)');
  await gates.get("d1")!.entered.promise;
  const followUpRes = await fetch(`${baseUrl}/api/chats/firstmate/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "Then draft the release notes", whenBusy: "followUp" }),
  });
  assert.equal(followUpRes.status, 200);
  assert.equal(((await followUpRes.json()) as { message: { delivery?: string } }).message.delivery, "followUp");
  await page.waitForText("Queued · after this turn");
  gates.get("d1")!.release.resolve();
  gates.get("d2")!.release.resolve();
  await page.waitForText("Drafted the release notes after the audit.");
  const verifyFollowUpOrder = async (stage: string) => {
    const pos = await page!.eval<{ firstReplyTop: number; followUpTop: number; secondReplyTop: number }>(`(() => {
      const r1 = [...document.querySelectorAll('main [data-fleet-openui]')].findLast(el => el.textContent?.includes('Release audit finished without steer.'));
      const fu = [...document.querySelectorAll('main .fleet-user-message')].findLast(el => el.textContent?.includes('Then draft the release notes'));
      const r2 = [...document.querySelectorAll('main [data-fleet-openui]')].findLast(el => el.textContent?.includes('Drafted the release notes after the audit.'));
      return { firstReplyTop: r1.getBoundingClientRect().top, followUpTop: fu.getBoundingClientRect().top, secondReplyTop: r2.getBoundingClientRect().top };
    })()`);
    assert(pos.firstReplyTop < pos.followUpTop, `followUp (${stage}): first reply must precede follow-up message`);
    assert(pos.followUpTop < pos.secondReplyTop, `followUp (${stage}): follow-up message must precede its reply`);
  };
  await verifyFollowUpOrder("delivered");
  await page.reload();
  await page.waitForText("Drafted the release notes after the audit.");
  await verifyFollowUpOrder("reloaded");

  const extraRect = await rectOf(page, "document.querySelector('main form')");
  assert(extraRect && extraRect.bottom > 0, "Composer remains visible");
  assert.deepEqual(page.errors, []);
  console.log("PASS: Pending steer renders below live Working block as tools stream in, lands chronologically on delivery, and persists across reload on desktop and phone.");
} finally {
  for (const g of gates.values()) g.release.resolve();
  await page?.close();
  server?.stop(true);
  if (runtime) {
    await runtime.stopAtQuietPoint();
    runtime.cards.close();
  }
  gateServer.stop(true);
  rmSync(home, { recursive: true, force: true });
}
