import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { ChromeConnection, type CdpEvent, type TargetInfo } from "./cdp.ts";
import type { ChromeHost, DisplayFrame } from "./host.ts";
import { startProxy } from "./proxy.ts";
import type { TargetScope } from "./targets.ts";

export const Command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("restart") }),
  z.object({ action: z.literal("viewport"), surface: z.string(), mobile: z.boolean() }),
]);
export const Input = z.discriminatedUnion("type", [
  z.object({ type: z.enum(["move", "down", "up", "click", "wheel"]), surface: z.string(), x: z.number(), y: z.number(), button: z.enum(["left", "middle", "right"]).optional(), deltaX: z.number().optional(), deltaY: z.number().optional(), modifiers: z.number().int().optional() }),
  z.object({ type: z.literal("key"), surface: z.string(), key: z.string().min(1).max(64), modifiers: z.number().int() }),
  z.object({ type: z.literal("text"), surface: z.string(), text: z.string().min(1).max(100_000) }),
  z.object({ type: z.literal("reset"), surface: z.string() }),
]);
export type BrowserCommand = z.infer<typeof Command>;
export type BrowserInput = z.infer<typeof Input>;
export type BrowserFrame = DisplayFrame & { surface: string };
export interface BrowserState {
  status: "stopped" | "starting" | "ready" | "error";
  host: string;
  error?: string;
  tabs: { id: string; title: string; url: string }[];
  activeTabId?: string;
  controller: "agent" | "captain";
  handoff?: { note: string; cardId: string; workerId?: string };
  handoffFocusUnverified?: boolean;
  worker?: string;
  mobile: boolean;
  surface: string;
  displayError?: string;
}

export class BrowserSession {
  readonly state: BrowserState;
  private readonly viewers = new Set<(state: BrowserState, frame?: BrowserFrame) => void>();
  private pending = 0;
  private recovery?: string;

  constructor(readonly host: ChromeHost, private readonly marker: string, private readonly tabsChanged: (created?: string, opener?: string) => void) {
    this.state = { status: "stopped", host: host.name, tabs: [], controller: "agent", mobile: false, surface: crypto.randomUUID() };
    if (existsSync(marker)) {
      this.recovery = readFileSync(marker, "utf8");
      this.update({ status: "error", error: this.restartRequired });
    }
  }

  get restartRequired() {
    if (this.recovery !== undefined) return "Chrome disconnected during a command. Take control and select Restart browser before handing back.";
  }

  get locked() { return !!this.restartRequired || this.state.controller === "captain"; }

  private begin(cdp: ChromeConnection) {
    if (cdp !== this.connection || this.locked) throw Error("Browser connection changed");
    if (!this.pending) writeFileSync(this.marker, this.host.service + cdp.instance);
    this.pending++;
    return (confirmed: boolean) => {
      if (cdp !== this.connection) return;
      if (!confirmed) return this.disconnect();
      this.pending--;
      if (!this.pending) rmSync(this.marker, { force: true });
    };
  }

  proxy(busy: () => string | undefined, scope?: TargetScope) {
    return startProxy(async () => {
      const cdp = await this.ensure();
      return { cdp, begin: () => this.begin(cdp) };
    }, () => this.restartRequired ?? (this.locked ? "Captain is currently controlling the browser" : busy()), scope?.follow ?? (id => this.select(id)), scope);
  }
  private connection?: ChromeConnection;
  private connecting?: Promise<ChromeConnection>;
  private retry?: ReturnType<typeof setTimeout>;
  private refresh?: ReturnType<typeof setInterval>;
  private session?: { id: string; tab: string };
  private display?: ReturnType<ChromeHost["display"]>;
  private releasing = false;
  private lastTab?: string;
  private frame?: BrowserFrame;
  private casting = Promise.resolve();
  private displaying = Promise.resolve();
  private stopped = false;

  update(patch: Partial<BrowserState>) {
    Object.assign(this.state, patch);
    for (const notify of this.viewers) notify(this.state);
  }

  watch(notify: (state: BrowserState, frame?: BrowserFrame) => void) {
    this.viewers.add(notify);
    notify(this.state);
    if (this.frame) notify(this.state, this.frame);
    if (this.state.status === "ready") { this.syncCast(); void this.syncDisplay(); }
    else void this.ensure().catch(() => {});
    return () => { this.viewers.delete(notify); this.syncCast(); void this.syncDisplay(); };
  }

  private changeSurface(patch: Partial<BrowserState>) {
    this.frame = undefined;
    this.update({ surface: crypto.randomUUID(), ...patch });
  }

  select(id?: string, worker?: string) {
    if (this.state.controller === "captain" || (id === this.state.activeTabId && worker === this.state.worker)) return;
    if (id && !this.state.tabs.some(t => t.id === id)) return;
    this.changeSurface({ activeTabId: id, worker });
    this.syncCast();
  }

  private event(cdp: ChromeConnection, evt: CdpEvent) {
    if (cdp !== this.connection) return;
    const { tabs } = this.state;
    if (evt.method === "Target.targetCreated" || evt.method === "Target.targetInfoChanged") {
      const { targetId: id, title, url, type, subtype, openerId } = evt.params.targetInfo;
      if (type !== "page" || subtype) return;
      const tab = tabs.find((t) => t.id === id);
      if (tab && tab.title === title && tab.url === url) return;
      if (tab) Object.assign(tab, { title, url });
      else tabs.push({ id, title, url });
      this.update({ tabs });
      if (!tab && this.state.status === "ready" && !this.locked) this.tabsChanged(id, evt.method === "Target.targetCreated" ? openerId : undefined);
    } else if (evt.method === "Target.targetDestroyed") {
      const id = evt.params.targetId;
      if (!tabs.some((t) => t.id === id)) return;
      this.update({ tabs: tabs.filter((t) => t.id !== id) });
      if (id === this.state.activeTabId && !this.locked) this.tabsChanged();
    } else if (evt.method === "Page.screencastFrame") {
      const { metadata, data, sessionId } = evt.params;
      void cdp.send("Page.screencastFrameAck", { sessionId }, evt.sessionId).catch(() => {});
      if (this.state.controller !== "agent" || evt.sessionId !== this.session?.id || this.session.tab !== this.state.activeTabId) return;
      this.draw({ width: metadata.deviceWidth, height: metadata.deviceHeight, jpeg: data });
    }
  }

  private draw(image: DisplayFrame) {
    if (this.frame && (image.width !== this.frame.width || image.height !== this.frame.height)) this.changeSurface({});
    this.frame = { ...image, surface: this.state.surface };
    for (const notify of this.viewers) notify(this.state, this.frame);
  }

  private syncDisplay(reset = false) {
    this.displaying = this.displaying.then(async () => {
      const live = () => this.state.status === "ready" && this.viewers.size && !this.releasing && this.state.controller === "captain";
      if (this.display && (!live() || reset)) {
        const display = this.display;
        this.display = undefined;
        this.changeSurface({});
        await display.stop();
      }
      if (live() && !this.display && !this.state.displayError) {
        const display = this.host.display(this.state.mobile, image => {
          if (this.display === display) this.draw(image);
        }, reason => {
          if (this.display !== display) return;
          this.display = undefined;
          this.changeSurface({ displayError: reason });
        });
        this.display = display;
      }
    }).catch((err) => { this.changeSurface({ displayError: String(err) }); });
    return this.displaying;
  }

  private syncCast() {
    this.casting = this.casting.then(async () => {
      const cdp = this.connection;
      if (!cdp) return;
      const currentTab = () => this.connection === cdp && this.state.status === "ready" && this.viewers.size && !this.releasing && this.state.controller === "agent" ? this.state.activeTabId : undefined;
      if (this.session && currentTab() !== this.session.tab) {
        const { id } = this.session;
        this.session = undefined;
        await cdp.send("Target.detachFromTarget", { sessionId: id }).catch(() => {});
      }
      const tab = currentTab();
      if (!tab || this.session) return;
      try {
        const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId: tab, flatten: true });
        if (tab !== currentTab()) {
          void cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
          return;
        }
        this.session = { id: sessionId, tab };
        await cdp.send("Page.startScreencast", { format: "jpeg", quality: 82 }, sessionId);
      } catch (err) {
        if (tab === currentTab()) this.disconnect(err);
      }
    });
  }

  private disconnect(error?: unknown) {
    clearInterval(this.refresh);
    if (this.pending && this.connection) {
      this.recovery = this.host.service + this.connection.instance;
      this.pending = 0;
      error = Error(this.restartRequired);
    }
    this.lastTab = this.state.activeTabId ?? this.lastTab;
    this.connection?.close();
    this.connection = this.frame = this.session = undefined;
    this.host.close();
    this.changeSurface({ status: error ? "error" : "stopped", tabs: [], activeTabId: undefined, displayError: undefined, error: error instanceof Error ? error.message : undefined });
    void this.syncDisplay();
    clearTimeout(this.retry);
    if (!this.stopped && !this.restartRequired && this.viewers.size) this.retry = setTimeout(() => { if (this.viewers.size) void this.ensure().catch(() => {}); }, error ? 5000 : 500);
  }

  ensure(restart = false): Promise<ChromeConnection> {
    if (this.stopped) return Promise.reject(Error("Fleet stopped"));
    if (this.restartRequired && !restart) return Promise.reject(Error(this.restartRequired));
    if (this.connecting) return this.connecting;
    if (this.connection && !restart) return Promise.resolve(this.connection);
    if (restart) this.disconnect();
    clearTimeout(this.retry);
    this.update({ status: "starting", error: undefined });
    this.connecting = this.connect(restart).catch((err) => { this.disconnect(err); throw err; }).finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async connect(restart: boolean) {
    if (this.recovery !== undefined && !this.recovery.startsWith(`${this.host.service}/devtools/browser/`)) throw Error("Reconnect the original Chrome host to restart the browser.");
    const { base, instance } = await this.host.connect(restart);
    const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(5000) });
    const { webSocketDebuggerUrl } = await res.json() as { webSocketDebuggerUrl: string };
    if (this.stopped) throw Error("Fleet stopped");
    if (instance && new URL(webSocketDebuggerUrl).pathname !== instance) throw Error("Project Chrome instance changed");
    const cdp = new ChromeConnection(base, webSocketDebuggerUrl, (evt) => this.event(cdp, evt), () => { if (this.connection === cdp) this.disconnect(); });
    this.connection = cdp;
    await cdp.open();
    await cdp.send("Target.setDiscoverTargets", { discover: true });
    if (this.recovery !== undefined) {
      if (!restart || this.recovery === this.host.service + cdp.instance) throw Error("Could not verify Chrome restarted.");
      rmSync(this.marker, { force: true });
      this.recovery = undefined;
    }
    this.refresh = setInterval(() => {
      if (!this.viewers.size) return;
      void cdp.send<{ targetInfos: TargetInfo[] }>("Target.getTargets").then(({ targetInfos }) => {
        for (const targetInfo of targetInfos) this.event(cdp, { method: "Target.targetInfoChanged", params: { targetInfo } });
      }).catch((err) => { if (cdp === this.connection && this.state.controller === "agent") this.disconnect(err); });
    }, 2000);
    const tabs = this.state.tabs;
    this.update({ status: "ready", activeTabId: (tabs.find((t) => t.id === this.lastTab) ?? tabs.find((t) => t.url !== "about:blank") ?? tabs[0])?.id,
      handoffFocusUnverified: this.state.controller === "captain" && !!this.state.handoff?.workerId });
    if (!this.locked) this.tabsChanged();
    this.syncCast();
    void this.syncDisplay();
    return cdp;
  }

  async take(mobile = false, request?: { targetId?: string }) {
    this.changeSurface({ controller: "captain", mobile, displayError: undefined });
    this.syncCast();
    if (request) {
      const { targetId } = request;
      const focused = targetId && await this.ensure().then(async cdp => {
        await cdp.send("Target.activateTarget", { targetId });
        const visibility = await Promise.race([cdp.tabVisibility(targetId), Bun.sleep(1500)]);
        return visibility === "focused" && cdp === this.connection && this.state.tabs.some(tab => tab.id === targetId);
      }).catch(() => false);
      this.update({ handoffFocusUnverified: !focused });
    }
    await this.syncDisplay(true);
  }

  async handBack(canReturn?: (id: string) => boolean) {
    this.releasing = true;
    try {
      const cdp = canReturn ? await this.ensure() : this.connection;
      await this.syncDisplay();
      if (cdp) await this.host.restoreDisplay();
      let visible: string | undefined;
      if (cdp && canReturn) {
        visible = await Promise.race([
          cdp.visibleTab(canReturn).catch(() => undefined), Bun.sleep(1500).then(() => undefined),
        ]);
        if (!visible || cdp !== this.connection || !this.state.tabs.some(tab => tab.id === visible)) {
          throw Error("Could not verify the visible Chrome tab. Close any open dialog and try again.");
        }
        if (!canReturn(visible)) throw Error("That tab belongs to another worker. Switch back to the requested window before handing back.");
      }
      this.changeSurface({ controller: "agent", mobile: false, displayError: undefined, handoffFocusUnverified: undefined, activeTabId: visible ?? this.state.activeTabId });
      return visible;
    } finally {
      this.releasing = false;
      this.syncCast();
      void this.syncDisplay();
    }
  }

  async command(cmd: BrowserCommand) {
    if (cmd.action === "restart") { await this.ensure(true); return; }
    if (cmd.surface !== this.state.surface) throw Error("The display changed. Try again.");
    await this.take(cmd.mobile);
  }

  async input(input: BrowserInput) {
    if (this.state.controller !== "captain" || !this.display || input.surface !== this.frame?.surface || this.releasing) throw Error("The display changed. Try again.");
    if ("x" in input) {
      input.x = Math.max(0, Math.min(this.frame.width - 1, input.x));
      input.y = Math.max(0, Math.min(this.frame.height - 1, input.y));
    }
    await this.display.send(input);
  }

  stop() {
    this.stopped = true;
    this.disconnect();
    return this.displaying;
  }
}
