import { z } from "zod";
import { ChromeConnection, type CdpEvent, type TargetInfo } from "./cdp.ts";
import { ChromeHost, type DisplayFrame } from "./host.ts";
import { startProxy } from "./proxy.ts";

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
  handoff?: { note: string; cardId: string };
  worker?: string;
  mobile: boolean;
  surface: string;
  displayError?: string;
}

export class BrowserSession {
  private readonly host = new ChromeHost();
  private readonly viewers = new Set<(state: BrowserState, frame?: BrowserFrame) => void>();
  constructor(private readonly popup: (id: string, opener: string) => void) {}

  get locked() { return this.state.controller === "captain" || !!this.state.handoff; }

  proxy(busy: () => string | undefined, created?: (id: string) => void) {
    return startProxy(async () => (await this.ensure()).base, () => this.locked, id => this.select(id), busy, created);
  }
  readonly state: BrowserState = { status: "stopped", host: this.host.name, tabs: [], controller: "agent", mobile: false, surface: crypto.randomUUID() };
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

  private changeSurface(patch: Partial<BrowserState>) {
    this.frame = undefined;
    this.update({ surface: crypto.randomUUID(), ...patch });
  }

  private select(id?: string) {
    if (id === this.state.activeTabId || (id && !this.state.tabs.some((t) => t.id === id))) return;
    if (this.state.controller === "captain") {
      this.update({ activeTabId: id });
      return;
    }
    this.changeSurface({ activeTabId: id });
    this.syncCast();
  }

  private event(cdp: ChromeConnection, evt: CdpEvent) {
    if (cdp !== this.connection) return;
    const { tabs } = this.state;
    if (evt.method === "Target.targetCreated" || evt.method === "Target.targetInfoChanged") {
      const { targetId: id, title, url, type, subtype, openerId } = evt.params.targetInfo;
      if (type !== "page" || subtype) return;
      if (openerId && evt.method === "Target.targetCreated" && this.state.status === "ready" && !this.locked) this.popup(id, openerId);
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
      if (this.state.controller !== "agent" || evt.sessionId !== this.session?.id || this.session.tab !== this.state.activeTabId) return;
      this.draw({ width: metadata.deviceWidth, height: metadata.deviceHeight, jpeg: data });
    }
  }

  private draw(image: DisplayFrame) {
    if (this.frame && (image.width !== this.frame.width || image.height !== this.frame.height)) this.changeSurface({});
    this.frame = { ...image, surface: this.state.surface };
    for (const notify of this.viewers) notify(this.state, this.frame);
  }

  private syncCast(reset = false) {
    this.casting = this.casting.then(async () => {
      const cdp = this.connection;
      const live = !!cdp && this.state.status === "ready" && this.viewers.size && !this.releasing;
      const native = live && this.state.controller === "captain";
      const tab = live && !native ? this.state.activeTabId : undefined;
      if (this.display && (!native || reset)) {
        const display = this.display;
        this.display = undefined;
        this.changeSurface({});
        await display.stop();
      }
      if (!cdp || cdp !== this.connection) return;
      if (this.session && tab !== this.session.tab) {
        const sessionId = this.session.id;
        this.session = this.frame = undefined;
        await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
      if (cdp !== this.connection) return;
      if (native && !this.display && !this.state.displayError) {
        const display = this.host.display(this.state.mobile, image => {
          if (this.display === display) this.draw(image);
        }, reason => {
          if (this.display !== display) return;
          this.display = undefined;
          this.changeSurface({ displayError: reason });
        });
        this.display = display;
      }
      if (tab && !this.session) {
        await cdp.send("Target.activateTarget", { targetId: tab });
        const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId: tab, flatten: true });
        if (cdp !== this.connection) return;
        this.session = { id: sessionId, tab };
        await cdp.send("Page.startScreencast", { format: "jpeg", quality: 82 }, sessionId);
      }
    }).catch((err) => { if (this.state.status === "ready") this.disconnect(err); });
    return this.casting;
  }

  private disconnect(error?: unknown) {
    clearInterval(this.refresh);
    this.lastTab = this.state.activeTabId ?? this.lastTab;
    this.connection?.close();
    this.connection = this.frame = this.session = undefined;
    this.host.close();
    void this.syncCast();
    this.changeSurface({ status: error ? "error" : "stopped", tabs: [], activeTabId: undefined, displayError: undefined, error: error instanceof Error ? error.message : undefined });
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

  async take(mobile = false) {
    this.changeSurface({ controller: "captain", mobile, displayError: undefined });
    await this.syncCast(true);
  }

  async handBack() {
    const cdp = this.connection;
    if (!cdp) throw Error("Reconnect Chrome before handing back.");
    this.releasing = true;
    try {
      await this.syncCast();
      await this.host.restoreDisplay();
      const visible = await Promise.race([
        cdp.visibleTab().catch(() => undefined), Bun.sleep(1500).then(() => undefined),
      ]);
      if (!visible || cdp !== this.connection || !this.state.tabs.some(tab => tab.id === visible)) {
        throw Error("Could not verify the visible Chrome tab. Close any open dialog and try again.");
      }
      this.changeSurface({ controller: "agent", mobile: false, displayError: undefined, activeTabId: visible });
      return visible;
    } finally {
      this.releasing = false;
      void this.syncCast();
    }
  }

  async command(cmd: BrowserCommand) {
    if (cmd.action === "restart") { await this.ensure(true); return; }
    if (cmd.surface !== this.state.surface) throw Error("The display changed. Try again.");
    await this.take(cmd.mobile);
  }

  async input(input: BrowserInput) {
    if (!this.display || input.surface !== this.frame?.surface || this.releasing) throw Error("The display changed. Try again.");
    if ("x" in input) {
      input.x = Math.max(0, Math.min(this.frame.width - 1, input.x));
      input.y = Math.max(0, Math.min(this.frame.height - 1, input.y));
    }
    await this.display.send(input);
  }

  stop() {
    this.stopped = true;
    this.disconnect();
  }
}
