import { z } from "zod";
import { ChromeConnection, type CdpEvent, type TargetInfo } from "./cdp.ts";
import { ChromeHost } from "./host.ts";
import { startProxy } from "./proxy.ts";

export const Command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("navigate"), tab: z.string(), url: z.string().trim().min(1).max(8192) }),
  z.object({ action: z.enum(["back", "forward", "reload"]), tab: z.string() }),
  z.object({ action: z.literal("restart") }),
  z.object({ action: z.literal("tab"), op: z.enum(["new", "close", "activate"]), id: z.string().optional() }),
  z.object({ action: z.literal("viewport"), tab: z.string(), mode: z.enum(["mobile", "reset"]) }),
]);
export const Input = z.discriminatedUnion("type", [
  z.object({ type: z.enum(["move", "down", "up", "click", "wheel"]), tab: z.string(), mobile: z.boolean(), x: z.number(), y: z.number(), button: z.enum(["left", "middle", "right", "none"]).optional(), buttons: z.number().int().optional(), clickCount: z.number().int().optional(), modifiers: z.number().int().optional(), deltaX: z.number().optional(), deltaY: z.number().optional() }),
  z.object({ type: z.enum(["keyDown", "rawKeyDown", "keyUp"]), tab: z.string(), mobile: z.boolean(), key: z.string(), code: z.string().optional(), text: z.string().optional(), windowsVirtualKeyCode: z.number().int().optional(), modifiers: z.number().int().optional(), autoRepeat: z.boolean().optional() }),
  z.object({ type: z.literal("text"), tab: z.string(), mobile: z.boolean(), text: z.string().max(100_000) }),
]);
export type BrowserCommand = z.infer<typeof Command>;
export type BrowserInput = z.infer<typeof Input>;
export type BrowserFrame = { id: string; width: number; height: number; jpeg: string };
export interface BrowserState {
  status: "stopped" | "starting" | "ready" | "error";
  host: string;
  error?: string;
  tabs: { id: string; title: string; url: string }[];
  activeTabId?: string;
  controller: "agent" | "captain";
  handoff?: { note: string; cardId: string };
  mobile: boolean;
}

export class BrowserSession {
  private readonly host = new ChromeHost();
  private readonly viewers = new Set<(state: BrowserState, frame?: BrowserFrame) => void>();
  private readonly proxy = startProxy(async () => (await this.ensure()).base, () => this.state.controller === "captain" || !!this.state.handoff, (id) => this.select(id));
  readonly env = this.proxy.env;
  readonly state: BrowserState = { status: "stopped", host: this.host.name, tabs: [], controller: "agent", mobile: false };
  private connection?: ChromeConnection;
  private connecting?: Promise<ChromeConnection>;
  private retry?: ReturnType<typeof setTimeout>;
  private refresh?: ReturnType<typeof setInterval>;
  private session?: { id: string; tab: string; streaming: boolean };
  private lastTab?: string;
  private frame?: BrowserFrame;
  private casting = Promise.resolve();
  private stopped = false;

  update(patch: Partial<BrowserState>) {
    Object.assign(this.state, patch);
    for (const notify of this.viewers) notify(this.state);
  }

  watch(notify: (state: BrowserState, frame?: BrowserFrame) => void) {
    this.viewers.add(notify);
    notify(this.state);
    if (this.frame) notify(this.state, this.frame);
    if (this.state.status === "ready") this.syncCast();
    else void this.ensure().catch(() => {});
    return () => { this.viewers.delete(notify); this.syncCast(); };
  }

  private select(id?: string) {
    if (id === this.state.activeTabId || (id && !this.state.tabs.some((t) => t.id === id))) return;
    this.frame = undefined;
    this.update({ activeTabId: id });
    this.syncCast();
  }

  private event(cdp: ChromeConnection, evt: CdpEvent) {
    if (cdp !== this.connection) return;
    const { tabs } = this.state;
    if (evt.method === "Target.targetCreated" || evt.method === "Target.targetInfoChanged") {
      const { targetId: id, title, url, type, subtype } = evt.params.targetInfo;
      if (type !== "page" || subtype) return;
      const tab = tabs.find((t) => t.id === id);
      if (tab && tab.title === title && tab.url === url) return;
      if (tab) Object.assign(tab, { title, url });
      else tabs.push({ id, title, url });
      this.update({ tabs });
      if (!tab && this.state.status === "ready") this.select(id);
    } else if (evt.method === "Target.targetDestroyed") {
      const id = evt.params.targetId;
      if (!tabs.some((t) => t.id === id)) return;
      this.update({ tabs: tabs.filter((t) => t.id !== id) });
      if (id === this.state.activeTabId) this.select(this.state.tabs.at(-1)?.id);
    } else if (evt.method === "Page.screencastFrame") {
      const { metadata, data, sessionId } = evt.params;
      void cdp.send("Page.screencastFrameAck", { sessionId }, evt.sessionId).catch(() => {});
      if (evt.sessionId !== this.session?.id || this.session.tab !== this.state.activeTabId) return;
      this.frame = { id: this.session.tab, width: metadata.deviceWidth, height: metadata.deviceHeight, jpeg: data };
      for (const notify of this.viewers) notify(this.state, this.frame);
    }
  }

  private syncCast() {
    this.casting = this.casting.then(async () => {
      const cdp = this.connection;
      if (!cdp || this.state.status !== "ready") return;
      const stream = this.viewers.size > 0;
      const tab = stream || this.state.controller === "captain" ? this.state.activeTabId : undefined;
      if (this.session && tab !== this.session.tab) {
        const sessionId = this.session.id;
        this.session = this.frame = undefined;
        await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
      if (!tab) return;
      if (!this.session) {
        await cdp.send("Target.activateTarget", { targetId: tab });
        const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId: tab, flatten: true });
        if (cdp !== this.connection) return;
        this.session = { id: sessionId, tab, streaming: false };
        if (this.state.mobile) await this.viewport(cdp, sessionId, true);
      }
      if (cdp !== this.connection || stream === this.session.streaming) return;
      this.session.streaming = stream;
      if (stream) await cdp.send("Page.startScreencast", { format: "jpeg", quality: 82 }, this.session.id);
      else {
        this.frame = undefined;
        await cdp.send("Page.stopScreencast", {}, this.session.id);
      }
    }).catch((err) => { if (this.state.status === "ready") this.disconnect(err); });
  }

  private disconnect(error?: unknown) {
    clearInterval(this.refresh);
    this.lastTab = this.state.activeTabId ?? this.lastTab;
    this.connection?.close();
    this.connection = this.frame = this.session = undefined;
    this.host.close();
    this.update({ status: error ? "error" : "stopped", tabs: [], activeTabId: undefined, error: error instanceof Error ? error.message : undefined });
    clearTimeout(this.retry);
    if (!this.stopped && this.viewers.size) this.retry = setTimeout(() => { if (this.viewers.size) void this.ensure().catch(() => {}); }, error ? 5000 : 500);
  }

  ensure(restart = false): Promise<ChromeConnection> {
    if (this.stopped) return Promise.reject(Error("Fleet stopped"));
    if (this.connecting) return this.connecting;
    if (this.connection && !restart) return Promise.resolve(this.connection);
    if (restart) this.disconnect();
    clearTimeout(this.retry);
    this.update({ status: "starting", error: undefined });
    this.connecting = this.connect(restart).catch((err) => { this.disconnect(err); throw err; }).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async connect(restart: boolean) {
    const base = await this.host.connect(restart);
    const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(5000) });
    const { webSocketDebuggerUrl } = await res.json() as { webSocketDebuggerUrl: string };
    if (this.stopped) throw Error("Fleet stopped");
    const cdp = new ChromeConnection(base, webSocketDebuggerUrl, (evt) => this.event(cdp, evt), () => { if (this.connection === cdp) this.disconnect(); });
    this.connection = cdp;
    await cdp.open();
    await cdp.send("Target.setDiscoverTargets", { discover: true });
    this.refresh = setInterval(() => {
      if (!this.viewers.size) return;
      void cdp.send<{ targetInfos: TargetInfo[] }>("Target.getTargets").then(({ targetInfos }) => {
        for (const targetInfo of targetInfos) this.event(cdp, { method: "Target.targetInfoChanged", params: { targetInfo } });
      }).catch((err) => { if (cdp === this.connection) this.disconnect(err); });
    }, 2000);
    const tabs = this.state.tabs;
    this.update({ status: "ready", activeTabId: (tabs.find((t) => t.id === this.lastTab) ?? tabs.find((t) => t.url !== "about:blank") ?? tabs[0])?.id });
    this.syncCast();
    return cdp;
  }

  private viewport(cdp: ChromeConnection, session: string, mobile: boolean) {
    return mobile ? cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, session) : cdp.send("Emulation.clearDeviceMetricsOverride", {}, session);
  }

  private recast() {
    this.frame = undefined;
    this.casting = this.casting.then(async () => {
      const cdp = this.connection, session = this.session;
      if (!cdp || !session?.streaming) return;
      session.streaming = false;
      await cdp.send("Page.stopScreencast", {}, session.id);
      this.frame = undefined;
    }).catch((err) => { if (this.state.status === "ready") this.disconnect(err); });
    this.syncCast();
  }

  async control(action: "take" | "release" | "done") {
    const reset = action !== "take" && this.state.mobile;
    if (reset && this.session) await this.connection?.send("Emulation.clearDeviceMetricsOverride", {}, this.session.id).catch(() => {});
    if (action === "take") this.update({ controller: "captain" });
    else this.update({ controller: "agent", mobile: false });
    if (reset) this.recast();
    else this.syncCast();
  }

  async command(cmd: BrowserCommand) {
    if (cmd.action === "restart") { await this.ensure(true); return; }
    const cdp = await this.ensure();
    if (cmd.action === "tab") {
      if (cmd.op === "new") return cdp.send("Target.createTarget", { url: "about:blank" });
      if (!cmd.id || !this.state.tabs.some((t) => t.id === cmd.id)) throw Error("Tab unavailable");
      if (cmd.op === "close") return cdp.send("Target.closeTarget", { targetId: cmd.id });
      this.select(cmd.id);
      return this.casting;
    }
    const session = await this.target(cmd.tab);
    switch (cmd.action) {
      case "viewport":
        await this.viewport(cdp, session, cmd.mode === "mobile");
        this.update({ mobile: cmd.mode === "mobile" });
        this.recast();
        break;
      case "reload": return cdp.send("Page.reload", {}, session);
      case "navigate": {
        const url = new URL(/^https?:\/\//iu.test(cmd.url) ? cmd.url : `https://${cmd.url}`);
        const { errorText } = await cdp.send<{ errorText?: string }>("Page.navigate", { url: url.href }, session);
        if (errorText) throw Error(`Navigation failed: ${errorText}`);
        return;
      }
      case "back": case "forward": {
        const history = await cdp.send<{ currentIndex: number; entries: { id: number }[] }>("Page.getNavigationHistory", {}, session);
        const entry = history.entries[history.currentIndex + (cmd.action === "back" ? -1 : 1)];
        if (entry) await cdp.send("Page.navigateToHistoryEntry", { entryId: entry.id }, session);
      }
    }
  }

  private async target(tab: string, mobile = this.state.mobile) {
    await this.casting;
    const session = this.session;
    if (!session || session.tab !== tab || this.state.activeTabId !== tab || this.state.mobile !== mobile) throw Error("The page changed. Try again.");
    return session.id;
  }

  async input({ tab, mobile, ...input }: BrowserInput) {
    const cdp = await this.ensure();
    const session = await this.target(tab, mobile);
    if (input.type === "text") return cdp.send("Input.insertText", { text: input.text }, session);
    if ("key" in input) return cdp.send("Input.dispatchKeyEvent", input, session);
    const mouse = (type: string) => cdp.send("Input.dispatchMouseEvent", { ...input, type }, session);
    if (input.type === "click") {
      const params = { ...input, button: input.button ?? "left", clickCount: input.clickCount ?? 1 };
      await cdp.send("Input.dispatchMouseEvent", { ...params, type: "mousePressed" }, session);
      return cdp.send("Input.dispatchMouseEvent", { ...params, type: "mouseReleased" }, session);
    }
    return mouse(({ move: "mouseMoved", down: "mousePressed", up: "mouseReleased", wheel: "mouseWheel" })[input.type]);
  }

  stop() {
    this.stopped = true;
    this.disconnect();
    void this.proxy.stop();
  }
}
