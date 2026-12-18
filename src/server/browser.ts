import { cardLabel } from "../board/cardIds.ts";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Card } from "../board/types.ts";
import { BrowserSession, Command, Input, type BrowserFrame, type BrowserState } from "../browser/session.ts";
import type { TargetInfo } from "../browser/cdp.ts";
import { startWorkerBrowser } from "../browser/worker.ts";
import type { FleetRuntime } from "../harness/runtime.ts";

const control = z.object({ action: z.enum(["take", "release", "done"]), mobile: z.boolean().optional(), cardId: z.string().optional() });
const handoff = z.object({ note: z.string().trim().min(1).max(500) });
const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

function stream(session: BrowserSession, cardId: string | null) {
  const encoder = new TextEncoder();
  let cleanup: () => void;
  let state: BrowserState | undefined, frame: BrowserFrame | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const unwatch = session.watch((next, image) => {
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
type Driver = { epoch: number; host: ReturnType<typeof startWorkerBrowser>; proxy?: ReturnType<BrowserSession["proxy"]> };
type Lease = { cardId: string; tabs: Set<string>; draining?: Promise<void> };

export class BrowserService {
  private lease?: Lease;
  private readonly drivers = new Map<string, Driver>();
  private readonly stopping = new Set<Promise<unknown>>();
  private mateDriving = false;
  private readonly session: BrowserSession;
  private readonly mate: ReturnType<BrowserSession["proxy"]>;
  get env() { return this.mate.env; }
  private readonly marker: string;
  private readonly unsubscribe: () => void;
  private queue = Promise.resolve();
  private cleanup?: Promise<void>;
  private switching = false;
  private stopped = false;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(private readonly runtime: FleetRuntime) {
    this.session = new BrowserSession(join(runtime.configStore.fleetHome, "browser-command"), (id, opener) => {
      const lease = this.lease;
      if (lease?.tabs.has(opener) && this.workerProxy && !this.switching) this.track(lease, id);
    });
    this.mate = this.session.proxy(() => {
      if (this.lease) return this.busy(this.lease);
      if (this.runtime.getLiveStream("firstmate").busy) this.mateDriving = true;
    });
    this.marker = join(runtime.configStore.fleetHome, "browser-control");
    if (existsSync(this.marker)) this.session.update({ controller: "captain" });
    const pending = runtime.cards.list({ mate: "firstmate", state: "held", holder: "captain" }).find(c => c.cardUi?.browserHandoff);
    if (pending) this.session.update({ handoff: { cardId: pending.id, note: pending.body } });
    this.lease = runtime.cards.browserLease();
    this.unsubscribe = runtime.bus.subscribe(({ data }) => {
      const card = data.card as Card | undefined;
      if (card) this.observe(card);
    });
    if (this.lease) {
      this.session.update({ worker: cardLabel(this.lease.cardId) });
      this.observe(runtime.cards.get(this.lease.cardId)!);
    }
  }

  finishMateTurn() { this.mateDriving = false; }

  private busy(lease: Lease) { return `Browser busy: leased by card ${cardLabel(lease.cardId)}.`; }

  private track(lease: Lease, id: string) {
    if (lease !== this.lease || lease.tabs.has(id)) return;
    lease.tabs.add(id);
    this.runtime.cards.saveBrowserTabs(lease.cardId, lease.tabs);
  }

  private observe(card: Card) {
    const handoff = this.session.state.handoff;
    if (card.id === handoff?.cardId && (card.state !== "held" || card.holder !== "captain")) {
      this.session.update({ handoff: undefined });
      this.release();
    }
    const driver = this.drivers.get(card.id);
    if (driver && (card.state !== "running" || card.epoch !== driver.epoch)) this.detach(card.id);
    if (card.id !== this.lease?.cardId || this.retained(card)) return;
    if (handoff && card.needs.includes(handoff.cardId)) this.runtime.cards.cancelCard(handoff.cardId, "Worker stopped.", "system:browser");
    this.release();
  }

  private retained(card: Card) {
    return card.sharedBrowser && (card.state === "running" || card.state === "queued" || card.state === "waiting");
  }

  private detach(id: string) {
    const driver = this.drivers.get(id);
    if (!driver) return;
    this.drivers.delete(id);
    const drained = driver.proxy?.stop();
    const lease = this.lease;
    if (drained && lease?.cardId === id) {
      lease.draining = drained;
      void drained.then(() => { if (lease.draining === drained) lease.draining = undefined; });
    }
    const stopped = driver.host.stop().catch(() => {});
    this.stopping.add(stopped);
    void stopped.then(() => this.stopping.delete(stopped));
  }

  private release() {
    const lease = this.lease;
    if (this.stopped || !lease || this.cleanup || this.switching || this.session.locked || this.retained(this.runtime.cards.get(lease.cardId)!)) return;
    this.cleanup = this.closeTabs(lease).then(() => {
      this.cleanup = undefined;
      this.release();
    }, () => {
      this.cleanup = undefined;
      if (!this.stopped) this.retry = setTimeout(() => this.release(), 5_000);
    });
  }

  private async closeTabs(lease: Lease) {
    await lease.draining;
    if (this.stopped || this.session.locked) return;
    if (lease.tabs.size) {
      const cdp = await this.session.ensure();
      const { targetInfos } = await cdp.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
      for (const { targetId } of targetInfos) {
        if (this.stopped || this.session.locked) return;
        if (lease.tabs.has(targetId)) await cdp.send("Target.closeTarget", { targetId });
      }
    }
    if (this.stopped || this.session.locked) return;
    this.runtime.cards.saveBrowserTabs(lease.cardId);
    this.lease = undefined;
    if (!this.switching && !this.session.locked) this.mate.resume();
    this.session.update({ worker: undefined });
  }

  async stop() {
    this.stopped = true;
    this.unsubscribe();
    for (const id of this.drivers.keys()) this.detach(id);
    void this.mate.stop();
    clearTimeout(this.retry);
    await Promise.all([this.session.stop(), ...this.stopping]);
  }

  private async connect(worker: Worker): Promise<Response> {
    if (this.stopped) return reply({ error: "Fleet stopped" }, 503);
    const { card, cardId, epoch } = worker;
    let driver = this.drivers.get(cardId);
    if (card.sharedBrowser) {
      if (this.session.restartRequired) return reply({ error: this.session.restartRequired }, 409);
      if (this.switching || this.session.locked) return reply({ error: "Captain is currently controlling the browser" }, 409);
      if (this.lease && (this.lease.cardId !== cardId || this.cleanup)) return reply({ error: this.busy(this.lease) }, 409);
      if (this.mateDriving || this.mate.active() || (!this.lease && this.session.state.handoff)) return reply({ error: "Browser busy: First Mate is driving." }, 409);
    }
    if (card.sharedBrowser && this.lease?.draining) return reply({ error: "Previous browser commands are still settling" }, 409);
    const acquired = card.sharedBrowser && !this.lease;
    let proxy: Driver["proxy"];
    try {
      if (!driver) {
        if (card.sharedBrowser) {
          const lease = this.lease ??= { cardId, tabs: new Set<string>() };
          void this.mate.pause();
          this.runtime.cards.saveBrowserTabs(cardId, lease.tabs);
          this.session.update({ worker: cardLabel(cardId) });
          proxy = this.session.proxy(() => this.lease === lease && this.drivers.get(cardId) === driver ? undefined : "Browser lease ended", id => this.track(lease, id));
        }
        const host = startWorkerBrowser(worker.host.sshTarget ?? undefined, proxy);
        driver = { epoch, host, proxy };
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
      if (acquired && this.lease?.cardId === cardId && !this.drivers.has(cardId) && !this.lease.tabs.size && !this.cleanup) {
        this.cleanup = this.closeTabs(this.lease).finally(() => { this.cleanup = undefined; });
        await this.cleanup;
      }
      throw err;
    }
  }

  private requestHandoff(note: string, worker?: Worker) {
    const pending = this.session.state.handoff;
    if (pending) return reply(pending, pending.note === note ? 200 : 409);
    if (this.session.state.controller === "captain") return reply({ error: "Captain is currently controlling the browser" }, 409);
    const card = this.runtime.cards.requestBrowserHandoff(note, worker?.cardId);
    this.session.update({ handoff: { cardId: card.id, note } });
    return reply(this.session.state.handoff, 201);
  }

  canDismiss(cardId: string) {
    const { controller, handoff } = this.session.state;
    return !this.switching && controller === "agent" && handoff?.cardId === cardId;
  }

  private get workerProxy() {
    return this.lease && this.drivers.get(this.lease.cardId)?.proxy;
  }

  private fence() {
    void this.mate.pause();
    void this.workerProxy?.pause();
  }

  private async changeControl({ action, mobile, cardId }: z.infer<typeof control>) {
    if (action === "take") {
      const { controller, handoff } = this.session.state;
      if (cardId !== handoff?.cardId) return reply({ error: cardId === undefined ? "Use Take over browser on the browser card." : "This browser request has ended." }, 409);
      if (cardId !== undefined && controller === "captain") return reply(this.session.state);
      writeFileSync(this.marker, "captain");
      this.fence();
      if (handoff && this.lease) {
        const worker = this.runtime.cards.get(this.lease.cardId);
        if (worker?.state === "running" && worker.needs.includes(handoff.cardId)) this.runtime.cards.queue(worker.id, { resetAttempts: true });
      }
      await this.session.take(mobile);
      return reply(this.session.state);
    }
    if (this.session.state.controller !== "captain") return reply({ error: "Take control first" }, 409);
    if (action === "release" && this.session.state.handoff) return reply({ error: "Use Done (hand back) to finish the browser handoff." }, 409);
    if (this.session.restartRequired) return reply({ error: this.session.restartRequired }, 409);
    if (this.mate.active() || this.workerProxy?.active() || this.lease?.draining) {
      return reply({ error: "Previous browser commands are still settling. Dismiss any open dialog and try again." }, 409);
    }
    this.switching = true;
    try {
      const visible = await this.session.handBack();
      rmSync(this.marker, { force: true });
      const { handoff } = this.session.state;
      if (handoff) this.runtime.cards.handBackBrowser(handoff.cardId, visible, this.lease?.cardId);
      return reply(this.session.state);
    } finally {
      this.switching = false;
      if (!this.session.locked) this.resumeDriver();
      this.release();
    }
  }

  private resumeDriver() {
    if (this.lease) this.drivers.get(this.lease.cardId)?.proxy?.resume();
    else this.mate.resume();
  }

  async handle(req: Request, path: string): Promise<Response> {
    if (req.method === "GET" && path === "state") return reply(this.session.state);
    if (req.method === "GET" && path === "stream") return stream(this.session, new URL(req.url).searchParams.get("cardId"));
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
          if (!principal.card.sharedBrowser || this.lease?.cardId !== principal.cardId || !this.drivers.has(principal.cardId)) return reply({ error: "Active shared lease required" }, 403);
        } else {
          if (this.lease) return reply({ error: this.busy(this.lease) }, 409);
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
    const task = path === "connect" ? run() : this.queue.then(run);
    if (path !== "connect") this.queue = task.then(() => {}, () => {});
    return task.catch((err) => err instanceof z.ZodError ? reply({ error: "Invalid browser request" }, 400) : reply({ error: this.runtime.scrubber.scrubText(err instanceof Error ? err.message : "Browser unavailable") }, 502));
  }
}
