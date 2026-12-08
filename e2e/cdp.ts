import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const CHROME_CANDIDATES = [
  process.env["CHROME_PATH"] ?? "",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

export function findChromeBinary(): string {
  for (const p of CHROME_CANDIDATES) if (existsSync(p)) return p;
  const cache = process.env["PLAYWRIGHT_BROWSERS_PATH"] ?? join(homedir(), process.platform === "darwin" ? "Library/Caches" : ".cache", "ms-playwright");
  if (existsSync(cache)) {
    for (const glob of ["chromium-*/chrome-*/chrome", "chromium-*/chrome-*/*.app/Contents/MacOS/*", "chromium_headless_shell-*/chrome-*/chrome-headless-shell", "chromium_headless_shell-*/chrome-*/headless_shell"]) {
      for (const path of new Bun.Glob(glob).scanSync({ cwd: cache, absolute: true })) return path;
    }
  }
  throw new Error("Chrome/Chromium not found; set CHROME_PATH to its executable");
}

export class CdpPage {
  readonly errors: string[] = [];
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();

  private constructor(
    private readonly proc: ReturnType<typeof Bun.spawn>,
    private readonly ws: WebSocket,
    private readonly captureShots: boolean,
  ) {
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } };
      if (msg.id !== undefined) {
        const slot = this.pending.get(msg.id);
        if (!slot) return;
        this.pending.delete(msg.id);
        if (msg.error) slot.reject(new Error(msg.error.message ?? "CDP error"));
        else slot.resolve(msg.result ?? {});
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const d = (msg.params?.["exceptionDetails"] ?? {}) as { text?: string; exception?: { description?: string } };
        this.errors.push(d.exception?.description || d.text || "Runtime exception");
      }
    };
  }

  static async launch(opts: { readonly userDataDir: string; readonly initialUrl?: string; readonly captureShots?: boolean; readonly sandbox?: boolean }): Promise<CdpPage> {
    mkdirSync(opts.userDataDir, { recursive: true });
    for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) rmSync(join(opts.userDataDir, f), { force: true });
    const proc = Bun.spawn(
      [
        findChromeBinary(),
        "--headless=new",
        ...(opts.sandbox === false || process.env["FLEET_WORKER_SANDBOX"] === "1" ? ["--no-sandbox"] : []),
        "--incognito",
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-ipc-flooding-protection",
        "--disable-sync",
        "--metrics-recording-only",
        "--disable-default-apps",
        "--mute-audio",
        "--window-size=1440,900",
        `--user-data-dir=${opts.userDataDir}`,
        opts.initialUrl ?? "about:blank",
      ],
      {
        stdout: "ignore", stderr: "pipe",
        env: process.platform === "linux" && process.env["FLEET_WORKER_SANDBOX"] === "1"
          ? { ...process.env, XDG_CONFIG_HOME: join(opts.userDataDir, "config"), XDG_CACHE_HOME: join(opts.userDataDir, "cache") }
          : process.env,
      },
    );
    const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    const dec = new TextDecoder();
    let buf = "";
    let port = 0;
    while (!port) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`Chrome exited before DevTools ready: ${buf}`);
      buf += dec.decode(value, { stream: true });
      const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//u.exec(buf);
      if (m) port = Number(m[1]);
    }
    reader.releaseLock();
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
    const pageTarget = targets.find((t) => t.type === "page");
    if (!pageTarget) throw new Error("No Chrome page target found");
    const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = (e) => reject(new Error(String(e)));
    });
    const page = new CdpPage(proc, ws, Boolean(opts.captureShots));
    await Promise.all([
      page.send("Runtime.enable"),
      ...(opts.captureShots ? [
        page.setViewport(1440, 900, 2),
        page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }),
      ] : []),
    ]);
    return page;
  }

  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Eval error");
    return res.result?.value as T;
  }

  async goto(url: string): Promise<void> {
    const result = await this.send("Page.navigate", { url });
    if (result["errorText"]) throw new Error(`Navigation failed: ${result["errorText"]}`);
  }

  async reload(): Promise<void> {
    await this.send("Page.reload");
  }

  async setViewport(width: number, height: number, deviceScaleFactor = 1): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: width < 600 });
  }

  async waitFor<T>(fnExpr: string, label: string, timeoutMs = 15_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await this.eval<T>(fnExpr);
      if (val) return val;
      await Bun.sleep(2);
    }
    const page = await this.eval<string>("location.href + '\\nFocus: ' + document.activeElement?.tagName + ' ' + (document.activeElement?.getAttribute('aria-label') ?? '') + '\\n' + (document.body?.innerText ?? '').slice(0, 600)").catch(() => "unavailable");
    throw new Error(`Timed out waiting for ${label}. Page: ${page}\nBrowser errors: ${this.errors.join("; ")}`);
  }

  async waitForSelector(selector: string, timeoutMs = 15_000): Promise<void> {
    await this.waitFor<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, `selector ${selector}`, timeoutMs);
  }

  async waitForText(text: string, timeoutMs = 15_000): Promise<void> {
    await this.waitFor<boolean>(`Boolean(document.body && document.body.innerText.includes(${JSON.stringify(text)}))`, `text "${text}"`, timeoutMs);
  }

  async clickSelector(selector: string, timeoutMs = 15_000): Promise<void> {
    await this.waitFor<boolean>(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`,
      `click ${selector}`,
      timeoutMs,
    );
  }

  async clickText(tagSelector: string, text: string | RegExp, timeoutMs = 15_000): Promise<void> {
    const matcher = typeof text === "string"
      ? `(el.textContent || "").includes(${JSON.stringify(text)})`
      : `${text.toString()}.test(el.textContent || "")`;
    await this.waitFor<boolean>(
      `(() => {
        const list = [...document.querySelectorAll(${JSON.stringify(tagSelector)})];
        const el = list.find((el) => ${matcher} && el.getBoundingClientRect().width > 0);
        if (!el) return false;
        el.click();
        return true;
      })()`,
      `click ${tagSelector} "${String(text)}"`,
      timeoutMs,
    );
  }

  async fill(selector: string, value: string, timeoutMs = 15_000): Promise<void> {
    await this.waitFor<boolean>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.focus();
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value").set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      })()`,
      `fill ${selector}`,
      timeoutMs,
    );
  }

  async pressEnter(selector: string): Promise<void> {
    await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error("Missing element for Enter");
      el.focus();
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }));
    })()`);
  }

  async selectOption(selector: string, value: string, timeoutMs = 15_000): Promise<void> {
    await this.waitFor<boolean>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      })()`,
      `select ${selector}=${value}`,
      timeoutMs,
    );
  }

  async screenshot(filePath: string): Promise<void> {
    if (!this.captureShots) return;
    mkdirSync(dirname(filePath), { recursive: true });
    // Let the browser paint the new view, viewport or theme before capture.
    await this.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const res = (await this.send("Page.captureScreenshot", { format: "png" })) as { data: string };
    writeFileSync(filePath, Buffer.from(res.data, "base64"));
  }

  async close(): Promise<void> {
    try { await Promise.race([this.send("Browser.close"), Bun.sleep(200)]); } catch {}
    try { this.ws.close(); } catch {}
    const exited = await Promise.race([this.proc.exited.then(() => true), Bun.sleep(500).then(() => false)]).catch(() => true);
    if (!exited) {
      try { this.proc.kill("SIGKILL"); } catch {}
      await this.proc.exited.catch(() => {});
    }
  }
}
