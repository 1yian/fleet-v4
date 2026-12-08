// Offline replay: representative worker.stream frames, based on the reported c-17 trace.
// Run with `bun e2e/worker-trace-preview.ts <png path>`; no Fleet server required.
import { chromium } from "playwright";
import { createServer } from "vite";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import recorded from "./fixtures/worker-stream.json";
// Shift the recording's clock so the live indicator has a stable age on replay.
const shift = Date.now() - 45000 - recorded[0]!.ts;
const messages = recorded.map((m) => ({ ...m, ts: m.ts + shift, tools: m.tools?.map((t) => ({ ...t, startedAt: t.startedAt + shift })) }));
const before = process.argv.includes("--before");
const server = await createServer({
  configFile: resolve("web/vite.config.ts"),
  plugins: [
    {
      name: "fixture",
      enforce: "pre",
      resolveId(id) {
        if (id === "/fixture.js") return "\0fixture";
      },
      load(id) {
        if (before && id.endsWith("/components/WorkerTrace.tsx"))
          return execFileSync("git", ["show", "331be9e:web/src/components/WorkerTrace.tsx"], { encoding: "utf8" });
        if (id === "\0fixture")
          return `import React from 'react';import {createRoot} from 'react-dom/client';import {WorkerTrace} from '/src/components/WorkerTrace.tsx';createRoot(root).render(React.createElement(WorkerTrace,{cardId:'fixture',conversationId:'fixture'}));`;
      },
    },
  ],
  server: { host: "127.0.0.1", port: 0, hmr: false, proxy: {} },
});
await server.listen();
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 1080, height: 720 }, colorScheme: "dark" });
  await page.addInitScript(
    ({ messages }) => {
      Object.assign(window, {
        EventSource: class extends EventTarget {
          constructor() {
            super();
            window.addEventListener("fixture-frame", (event) => this.dispatchEvent(new MessageEvent("worker.stream", { data: (event as CustomEvent).detail })));
            setTimeout(
              () =>
                this.dispatchEvent(
                  new MessageEvent("worker.stream", {
                    data: JSON.stringify({
                      cardId: "fixture",
                      conversationId: "fixture",
                      reset: true,
                      earlier: null,
                      messages,
                      stream: { busy: true, partialThinking: "", partialText: "", activeTools: [] },
                    }),
                  }),
                ),
              10,
            );
          }
          close() {}
        },
      });
    },
    { messages },
  );
  await page.route("**/preview", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html class="dark"><meta charset="utf-8"><link rel="stylesheet" href="/src/index.css"><div id="root" style="height:100vh;display:flex;flex-direction:column"></div><script type="module">import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;await import('/fixture.js');</script>`,
    }),
  );
  page.on("pageerror", (error) => {
    throw error;
  });
  await page.goto(server.resolvedUrls!.local[0] + "preview");
  await page.getByText("The runtime already passes", { exact: false }).first().waitFor();
  await page.waitForTimeout(300); // Let the view's entry animation settle.
  const path = process.argv[2] || "e2e/screenshots/worker-trace-after.png";
  await page.screenshot({ path });
  if (!before) {
    const header = page.locator("header");
    await header.getByText("4 read", { exact: true }).waitFor();
    await header.getByText("1 edited", { exact: true }).waitFor();
    await header.getByText("bun test — 212 passed · exit 0", { exact: true }).waitFor();
    const thought = page.getByRole("button", { name: /Thinking · The prompt already has the context it needs/ });
    if (await thought.getAttribute("aria-expanded") !== "false") throw new Error("Thinking should start collapsed");
    await thought.click();
    await page.getByText("The prompt already has the context it needs. Check the skill instead.", { exact: true }).waitFor();
    await thought.click();
    await page.getByText("Explored 4 files, 1 search", { exact: true }).click();
    await page.getByText("2 hits · exit 0", { exact: false }).first().waitFor();
    await page.locator("summary").filter({ hasText: "Edited prompts/skills" }).click();
    await page.getByText("+Inspect the assigned worktree.", { exact: true }).waitFor();
    await page.screenshot({ path: path.replace(/\.png$/, "-expanded.png") });
    const ts = Date.now();
    const tool = { id: "chip", name: "bash", startedAt: ts, input: "fleet close c-15 --result Passed", output: "", summary: "bash", status: "running" };
    async function frame(done: boolean) {
      const update = { cardId: "fixture", conversationId: "fixture", reset: false, earlier: null,
        messages: [{ id: done ? "result" : "call", role: "assistant", text: "", ts, tools: [done ? { ...tool, status: "done", input: "", output: "status: done\ncard: c-15\nresult: Passed" } : tool] }],
        stream: { busy: !done, partialThinking: "", partialText: "", activeTools: done ? [] : [tool] } };
      await page.evaluate((detail) => window.dispatchEvent(new CustomEvent("fixture-frame", { detail })), JSON.stringify(update));
    }
    await frame(false);
    await page.getByText("Closing c-15…", { exact: true }).waitFor();
    await page.getByText(/Working… Running fleet close/).waitFor();
    await frame(true);
    await page.getByText("Closed c-15: Passed", { exact: true }).waitFor();
    await header.getByText("Idle", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Fleet command details" }).click();
    await page.getByText(tool.input, { exact: true }).waitFor();
  }
} finally {
  await browser.close();
  await server.close();
}
