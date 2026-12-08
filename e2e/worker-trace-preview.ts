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
    await page.getByText("Explored 4 files, 1 search", { exact: true }).click();
    await page.getByText("2 hits · exit 0", { exact: false }).first().waitFor();
    await page.locator("summary").filter({ hasText: "Edited prompts/skills" }).click();
    await page.getByText("+Inspect the assigned worktree.", { exact: true }).waitFor();
    await page.screenshot({ path: path.replace(/\.png$/, "-expanded.png") });
  }
} finally {
  await browser.close();
  await server.close();
}
