import { cardLabel } from "../board/cardIds.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Card } from "../board/types.ts";
import { BrowserSession, Command, Input, type BrowserFrame, type BrowserState } from "../browser/session.ts";
import type { TargetInfo } from "../browser/cdp.ts";
import { ChromeHost, type ProjectBrowser } from "../browser/host.ts";
import { settlingMessage } from "../browser/proxy.ts";
import { startWorkerBrowser } from "../browser/worker.ts";
import type { FleetRuntime } from "../harness/runtime.ts";

const control = z.object({ action: z.enum(["take", "release", "done"]), mobile: z.boolean().optional(), cardId: z.string().optional() });
const handoff = z.object({ note: z.string().trim().min(1).max(500) });
const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

function stream(service: BrowserService, cardId: string | null) {
  const encoder = new TextEncoder();
  let cleanup: () => void;
  let state: BrowserState | undefined, frame: BrowserFrame | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const unwatch = service.watch((next, image) => {
        const canPreview = cardId === null || (next.controller === "agent" && next.handoff?.cardId === cardId);
        if (image) { if (canPreview) frame = image; }
        else { state = next; if (!canPreview || frame?.surface !== next.surface) frame = undefined; }
        this.pull?.(controller);
      });
      const timer = setInterval(() => { if (controller.desiredSize) controller.enqueue(encoder.encode(": keepalive\n\n")); }, 15_000);
      cleanup = () => { clearInterval(timer); unwatch(); };
    },
    pull(controller) {
      if (!controller.desiredSize || (!state && !frame)) return;
      const type = state ? "state" : "frame";
      const data = state ?? frame;
      if (state) state = undefined;
      else frame = undefined;
      controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`));
    },
    cancel() { cleanup(); },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" } });
}

type Worker = Extract<ReturnType<FleetRuntime["browserPrincipal"]>, { role: "worker" }>;
type Driver = { epoch: number; host: ReturnType<typeof startWorkerBrowser> };
type Lease = ReturnType<FleetRuntime["cards"]["browserLeases"]>[number] & {
  session: BrowserSession;
  proxy?: ReturnType<BrowserSession["proxy"]>;
  cleanup?: Promise<void>;
  retry?: ReturnType<typeof setTimeout>;
};

export class BrowserService {
  private readonly leases = new Map<string, Lease>();
  private readonly drivers = new Map<string, Driver>();
  private readonly stopping = new Set<Promise<unknown>>();
  private mateDriving = false;
  private readonly primary: BrowserSession;
  private session: BrowserSession;
  private readonly viewers = new Set<() => void>();
  private readonly mate: ReturnType<BrowserSession["proxy"]>;
  get env() { return this.mate.env; }
  private readonly marker: string;
  private readonly unsubscribe: () => void;
  private queue = Promise.resolve();
  private switching = false;
  private stopped = false;

  constructor(private readonly runtime: FleetRuntime) {
    this.primary = this.session = this.createSession(new ChromeHost());
    this.mate = this.primary.proxy(() => {
      if (this.leases.size) return this.busy();
      if (this.runtime.getLiveStream("firstmate").busy) this.mateDriving = true;
    });
    this.marker = join(runtime.configStore.fleetHome, "browser-control");
    for (const lease of runtime.cards.browserLeases()) this.leases.set(lease.cardId, { ...lease, session: this.sessionFor(lease.profile) });
    const pending = runtime.cards.list({ mate: "firstmate", state: "held", holder: "captain" }).find(c => c.cardUi?.browserHandoff);
    const controlId = existsSync(this.marker) ? readFileSync(this.marker, "utf8") : undefined;
    const workerId = pending && runtime.cards.browserHandoffOwner(pending)?.id;
    const owner = workerId ?? (controlId && (runtime.cards.get(controlId)?.cardUi?.browserWorkerId ?? controlId));
    this.session = (owner ? this.leases.get(owner) : this.leases.values().next().value)?.session ?? this.primary;
    if (pending) this.session.update({ handoff: { cardId: pending.id, note: pending.body, workerId } });
    if (controlId) {
      this.session.update({ controller: "captain" });
      if (!pending && runtime.cards.get(controlId)?.state === "canceled") this.releaseCanceled();
    }
    this.unsubscribe = runtime.bus.subscribe(({ data }) => {
      const card = data.card as Card | undefined;
      if (card) this.observe(card);
    });
    for (const id of this.leases.keys()) this.observe(runtime.cards.get(id)!);
  }

  private createSession(host: ChromeHost) {
    const marker = join(this.runtime.configStore.fleetHome, host.project ? `browser-command-${host.unit}` : "browser-command");
    const session: BrowserSession = new BrowserSession(host, marker, (id, opener) => this.tabsChanged(session, id, opener));
    return session;
  }

  private sessionFor(profile?: ProjectBrowser) {
    if (!profile) return this.primary;
    const host = new ChromeHost(profile);
    for (const { session } of this.leases.values()) if (session.host.service === host.service) return session;
    return this.createSession(host);
  }

  private show(session: BrowserSession) {
    if (this.session === session) return;
    this.session = session;
    for (const bind of this.viewers) bind();
  }

  watch(notify: Parameters<BrowserSession["watch"]>[0]) {
    let unwatch = this.session.watch(notify);
    const bind = () => { unwatch(); unwatch = this.session.watch(notify); };
    this.viewers.add(bind);
    return () => { this.viewers.delete(bind); unwatch(); };
  }

  finishMateTurn() { this.mateDriving = false; }

  private busy() { return `Browser busy: leased by card ${[...this.leases.keys()].map(cardLabel).join(", ")}.`; }

  private owns(lease: Lease, id: string) { return lease.tabs.has(id) || lease.grants.has(id); }

  private owner(session: BrowserSession, id?: string) {
    for (const lease of this.leases.values()) if (lease.session === session && (!id || this.owns(lease, id))) return lease;
  }

  private leaseTab(lease: Lease) {
    const tabs = lease.session.state.tabs;
    return tabs.find(t => t.id === lease.active && this.owns(lease, t.id)) ?? tabs.findLast(t => this.owns(lease, t.id));
  }

  private preview(session = this.session, preferred?: Lease) {
    const { tabs, activeTabId, handoff } = session.state;
    const lease = handoff?.workerId ? this.leases.get(handoff.workerId) : preferred ?? this.owner(session, activeTabId) ?? this.owner(session);
    if (!lease) {
      session.select(tabs.find(t => t.id === activeTabId)?.id ?? tabs.at(-1)?.id);
      return;
    }
    session.select(this.leaseTab(lease)?.id, cardLabel(lease.cardId));
  }

  private tabsChanged(session: BrowserSession, id?: string, opener?: string) {
    if (id && !this.owner(session)) return session.select(id);
    const parent = opener && this.owner(session, opener);
    if (id && parent && !this.switching) return this.track(parent, id);
    this.preview(session, id ? this.owner(session, id) : undefined);
  }

  private follow(lease: Lease, id: string) {
    if (lease.active !== id) {
      lease.active = id;
      this.runtime.cards.saveBrowserTabs(lease.cardId, lease);
    }
    this.preview(lease.session, lease);
  }

  private track(lease: Lease, id: string) {
    if (this.stopped || this.leases.get(lease.cardId) !== lease || this.owns(lease, id)) return;
    lease.tabs.add(id);
    lease.proxy?.reveal(id);
    this.follow(lease, id);
  }

  private observe(card: Card) {
    const handoff = this.session.state.handoff;
    if (card.id === handoff?.cardId && (card.state !== "held" || card.holder !== "captain")) {
      this.session.update({ handoff: undefined });
      if (card.state === "canceled" && this.session.state.controller === "captain") this.releaseCanceled();
      this.preview();
    }
    const driver = this.drivers.get(card.id);
    if (driver && (card.state !== "running" || card.epoch !== driver.epoch)) this.detach(card.id);
    const lease = this.leases.get(card.id);
    if (!lease || this.retained(card)) return;
    if (handoff?.workerId === card.id) this.runtime.cards.cancelCard(handoff.cardId, "Worker stopped.", "system:browser");
    this.release(lease);
  }

  private retained(card: Card) {
    return card.sharedBrowser && (card.state === "running" || card.state === "queued" || card.state === "waiting");
  }

  private detach(id: string) {
    const driver = this.drivers.get(id);
    if (!driver) return;
    this.drivers.delete(id);
    const lease = this.leases.get(id);
    if (lease?.proxy) {
      const proxy = lease.proxy;
      void proxy.stop().then(() => { if (lease.proxy === proxy) lease.proxy = undefined; });
    }
    const stopped = driver.host.stop().catch(() => {});
    this.stopping.add(stopped);
    void stopped.then(() => this.stopping.delete(stopped));
  }

  private release(lease: Lease) {
    if (this.stopped || lease.cleanup || this.switching || this.session.locked || lease.session.locked || this.retained(this.runtime.cards.get(lease.cardId)!)) return;
    clearTimeout(lease.retry);
    lease.cleanup = this.closeTabs(lease).catch(() => {
      if (!this.stopped) lease.retry = setTimeout(() => this.release(lease), 5_000);
    }).finally(() => { lease.cleanup = undefined; });
  }

  private async closeTabs(lease: Lease) {
    const { session } = lease;
    const blocked = () => this.stopped || this.session.locked || session.locked;
    await lease.proxy?.draining;
    if (blocked()) return;
    if (lease.tabs.size) {
      const cdp = await session.ensure();
      const { targetInfos } = await cdp.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
      for (const { targetId } of targetInfos) {
        if (blocked()) return;
        if (lease.tabs.has(targetId)) await cdp.send("Target.closeTarget", { targetId });
      }
    }
    if (blocked()) return;
    this.runtime.cards.saveBrowserTabs(lease.cardId);
    this.leases.delete(lease.cardId);
    if (!this.leases.size && !this.switching) this.mate.resume();
    this.preview(session);
    if (!this.owner(session)) {
      if (session === this.session) this.show(this.leases.values().next().value?.session ?? this.primary);
      if (session !== this.primary) await session.stop();
    }
  }

  async stop() {
    this.stopped = true;
    this.unsubscribe();
    for (const id of this.drivers.keys()) this.detach(id);
    void this.mate.stop();
    for (const lease of this.leases.values()) clearTimeout(lease.retry);
    const sessions = new Set([this.primary, ...Array.from(this.leases.values(), lease => lease.session)]);
    await Promise.all([...Array.from(sessions, session => session.stop()), ...this.stopping]);
  }

  private async connect(worker: Worker): Promise<Response> {
    if (this.stopped) return reply({ error: "Fleet stopped" }, 503);
    const { card, cardId, epoch } = worker;
    let driver = this.drivers.get(cardId);
    const existing = this.leases.get(cardId);
    let profile: ProjectBrowser | undefined;
    if (card.sharedBrowser) {
      const { id, sshTarget, fleetHome } = worker.host;
      const repo = card.project && this.runtime.configStore.getRepo(card.project);
      if (!repo || (repo.pinMachine && repo.hostId !== id)) return reply({ error: "Browser project placement changed" }, 409);
      const primary = worker.host.tags.includes("primary") || sshTarget === this.primary.host.name;
      if (sshTarget && (repo.pinMachine || !primary)) profile = { hostId: id, project: repo.id, sshTarget, fleetHome };
      if (existing && JSON.stringify(existing.profile) !== JSON.stringify(profile)) return reply({ error: "Browser project placement changed" }, 409);
      if (this.session.restartRequired) return reply({ error: this.session.restartRequired }, 409);
      if (this.switching || this.session.locked) return reply({ error: "Captain is currently controlling the browser" }, 409);
      if (existing?.cleanup || existing?.proxy?.draining) return reply({ error: settlingMessage }, 409);
      const pending = this.session.state.handoff;
      if (this.mateDriving || this.mate.active() || (pending && !pending.workerId)) return reply({ error: "Browser busy: First Mate is driving." }, 409);
    }
    let proxy: Lease["proxy"];
    try {
      if (!driver) {
        if (card.sharedBrowser) {
          const lease: Lease = existing ?? { cardId, tabs: new Set(), grants: new Set(), active: undefined, profile, session: this.sessionFor(profile) };
          this.leases.set(cardId, lease);
          if (this.leases.size === 1) this.show(lease.session);
          this.preview(lease.session, lease);
          void this.mate.pause();
          this.runtime.cards.saveBrowserTabs(cardId, lease);
          proxy = lease.proxy = lease.session.proxy(() => this.drivers.get(cardId) === driver ? undefined : "Browser lease ended", {
            owns: id => this.owns(lease, id),
            created: id => this.track(lease, id),
            follow: id => this.follow(lease, id),
          });
        }
        const host = startWorkerBrowser(worker.host.sshTarget ?? undefined, proxy);
        driver = { epoch, host };
        this.drivers.set(cardId, driver);
        void host.exited.then(() => {
          if (this.drivers.get(cardId) === driver) this.detach(cardId);
        });
      }
      const env = await driver.host.env;
      if (this.drivers.get(cardId) !== driver || driver.epoch !== epoch) return reply({ error: "Worker stopped" }, 409);
      if (card.sharedBrowser && (this.switching || this.session.locked)) return reply({ error: "Captain is currently controlling the browser" }, 409);
      return reply(env);
    } catch (err) {
      if (!driver) void proxy?.stop();
      else if (this.drivers.get(cardId) === driver) this.detach(cardId);
      const lease = this.leases.get(cardId);
      if (!existing && lease && !this.drivers.has(cardId) && !lease.tabs.size && !lease.cleanup) {
        lease.cleanup = this.closeTabs(lease).finally(() => { lease.cleanup = undefined; });
        await lease.cleanup;
      }
      throw err;
    }
  }

  private requestHandoff(note: string, worker?: Worker) {
    const pending = this.session.state.handoff;
    if (pending && pending.workerId !== worker?.cardId) return reply({ error: "Another browser request is pending." }, 409);
    if (pending) {
      if (pending.note !== note) return reply(pending, 409);
      this.runtime.surfaceBrowserHandoff(pending.cardId);
      return reply(pending);
    }
    if (this.session.state.controller === "captain") return reply({ error: "Captain is currently controlling the browser" }, 409);
    const card = this.runtime.cards.requestBrowserHandoff(note, worker?.cardId);
    if (worker) {
      const lease = this.leases.get(worker.cardId)!;
      this.show(lease.session);
      this.preview(lease.session, lease);
    }
    this.session.update({ handoff: { cardId: card.id, note, workerId: worker?.cardId } });
    this.runtime.surfaceBrowserHandoff(card.id);
    return reply(this.session.state.handoff, 201);
  }

  canDismiss(cardId: string) {
    const { controller, handoff } = this.session.state;
    return !this.switching && controller === "agent" && handoff?.cardId === cardId;
  }

  private serialize<T>(run: () => Promise<T>) {
    const task = this.queue.then(run);
    this.queue = task.then(() => {}, () => {});
    return task;
  }

  private releaseCanceled() {
    void this.serialize(async () => {
      if (this.stopped || this.session.state.controller !== "captain" || this.session.state.handoff) return;
      await this.handBack("firstmate", true);
    }).catch(err => this.runtime.bus.publish("browser.release_error", { reason: this.runtime.scrubber.scrubText(String(err)) }));
  }

  reclaim() {
    return this.serialize(async () => {
      if (this.stopped) throw Error("Fleet stopped");
      if (this.session.state.controller !== "captain") return { status: "already_released", message: "No captain takeover is active." };
      const result = await this.handBack("firstmate");
      if (result.error) throw Error(result.error);
      const message = result.workerId ? `Browser returned to card ${cardLabel(result.workerId)}.`
        : result.visible ? `Use switch_tab(${JSON.stringify(result.visible)}, activate=True) and check the page before resuming.`
        : "Shared Chrome returned to Fleet.";
      return { status: "reclaimed", message };
    });
  }
  private async changeControl({ action, mobile, cardId }: z.infer<typeof control>) {
    const { controller, handoff } = this.session.state;
    if (action === "take") {
      if (cardId !== handoff?.cardId) return reply({ error: cardId === undefined ? "Use Take over browser on the browser card." : "This browser request has ended." }, 409);
      if (cardId !== undefined && controller === "captain") return reply(this.session.state);
      writeFileSync(this.marker, cardId ?? (this.session.host.project && this.owner(this.session)?.cardId) ?? "captain");
      void this.mate.pause();
      for (const lease of this.leases.values()) void lease.proxy?.pause();
      if (handoff?.workerId) {
        const worker = this.runtime.cards.get(handoff.workerId);
        if (worker?.state === "running" && worker.needs.includes(handoff.cardId)) this.runtime.cards.queue(worker.id, { resetAttempts: true });
        const lease = this.leases.get(handoff.workerId);
        await this.session.take(mobile, { targetId: lease && (this.leaseTab(lease)?.id ?? lease.active) });
      } else {
        await this.session.take(mobile);
      }
      return reply(this.session.state);
    }
    if (controller !== "captain") return reply({ error: "Take control first" }, 409);
    if (action === "release" && handoff) return reply({ error: "Use Done (hand back) to finish the browser handoff." }, 409);
    const result = await this.handBack("captain");
    return result.error ? reply(result, 409) : reply(this.session.state);
  }

  private async handBack(by: "captain" | "firstmate", canceled = false) {
    if (this.session.restartRequired) return { error: this.session.restartRequired };
    const { handoff } = this.session.state;
    const settling = !canceled && (handoff?.workerId
      ? this.leases.get(handoff.workerId)?.proxy?.draining
      : this.mate.active() || [...this.leases.values()].some(lease => lease.proxy?.draining));
    if (settling) {
      return { error: `${settlingMessage}. Dismiss any open dialog and try again.` };
    }
    this.switching = true;
    try {
      const visible = await this.session.handBack(handoff || by === "captain" ? id => {
        const owner = this.owner(this.session, id);
        return !handoff?.workerId || !owner || owner.cardId === handoff.workerId;
      } : undefined);
      rmSync(this.marker, { force: true });
      const pending = this.session.state.handoff;
      if (pending && visible) {
        const lease = pending.workerId && this.leases.get(pending.workerId);
        if (lease) {
          if (!lease.tabs.has(visible)) lease.grants.add(visible);
          this.follow(lease, visible);
        }
        this.runtime.cards.handBackBrowser(pending.cardId, visible, by);
      }
      this.preview();
      return { visible, workerId: pending?.workerId };
    } finally {
      this.switching = false;
      if (!this.session.locked) {
        if (!this.leases.size) this.mate.resume();
        for (const lease of this.leases.values()) {
          lease.proxy?.resume();
          this.release(lease);
        }
      }
    }
  }

  async handle(req: Request, path: string): Promise<Response> {
    if (req.method === "GET" && path === "state") return reply(this.session.state);
    if (req.method === "GET" && path === "stream") return stream(this, new URL(req.url).searchParams.get("cardId"));
    if (req.method !== "POST") return reply({ error: "Not found" }, 404);
    const body: unknown = await req.json().catch(() => undefined);
    const run = async () => {
      if (this.stopped) return reply({ error: "Fleet stopped" }, 503);
      if (path === "connect" || path === "handoff") {
        const token = /^Bearer (.+)$/iu.exec(req.headers.get("authorization") ?? "")?.[1];
        const principal = token && this.runtime.browserPrincipal(token);
        if (!principal) return reply({ error: "Browser access denied" }, 403);
        if (principal.role === "worker") {
          if (principal.browserError) return reply({ error: principal.browserError }, 503);
          if (path === "connect") return this.connect(principal);
          if (!principal.card.sharedBrowser || !this.leases.has(principal.cardId) || !this.drivers.has(principal.cardId)) return reply({ error: "Active shared lease required" }, 403);
        } else {
          if (this.leases.size) return reply({ error: this.busy() }, 409);
          if (path === "connect") return reply({ error: "Worker browser access required" }, 403);
        }
        return this.requestHandoff(this.runtime.scrubber.scrubText(handoff.parse(body).note), principal.role === "worker" ? principal : undefined);
      }
      if (path === "control") return this.changeControl(control.parse(body));
      if (this.session.state.controller !== "captain") return reply({ error: "Take control first" }, 409);
      if (path === "input") await this.session.input(Input.parse(body));
      else if (path === "command") await this.session.command(Command.parse(body));
      else return reply({ error: "Not found" }, 404);
      return reply({ ok: true });
    };
    const task = path === "connect" ? run() : this.serialize(run);
    return task.catch((err) => err instanceof z.ZodError ? reply({ error: "Invalid browser request" }, 400) : reply({ error: this.runtime.scrubber.scrubText(err instanceof Error ? err.message : "Browser unavailable") }, 502));
  }
}
