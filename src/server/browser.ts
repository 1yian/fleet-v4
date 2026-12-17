import { cardLabel } from "../board/cardIds.ts";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Card } from "../board/types.ts";
import { BrowserSession, Command, Input, type BrowserFrame, type BrowserState } from "../browser/session.ts";
import { startWorkerBrowser } from "../browser/worker.ts";
import type { FleetRuntime } from "../harness/runtime.ts";

const control = z.object({ action: z.enum(["take", "release", "done"]), mobile: z.boolean().optional() });
const handoff = z.object({ note: z.string().trim().min(1).max(500) });
const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

function stream(session: BrowserSession) {
  const encoder = new TextEncoder();
  let cleanup: () => void;
  let state: BrowserState | undefined, frame: BrowserFrame | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const unwatch = session.watch((next, image) => {
        if (image) frame = image;
        else { state = next; if (frame?.surface !== next.surface) frame = undefined; }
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
  private readonly session = new BrowserSession();
  private readonly mate = this.session.proxy(() => {
    if (this.lease) return this.busy(this.lease);
    if (this.runtime.getLiveStream("firstmate").busy) this.mateDriving = true;
  });
  readonly env = this.mate.env;
  private readonly marker: string;
  private readonly unsubscribe: () => void;
  private queue = Promise.resolve();
  private cleanup?: Promise<void>;
  private switching = false;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(private readonly runtime: FleetRuntime) {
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
      if (!this.switching && !this.session.locked) this.resumeDriver();
      this.release();
    }
    const driver = this.drivers.get(card.id);
    if (driver && (card.state !== "running" || card.epoch !== driver.epoch)) this.detach(card.id);
    if (card.id !== this.lease?.cardId || this.retained(card)) return;
    if (handoff && card.needs.includes(handoff.cardId)) this.runtime.cards.closeCard(handoff.cardId, "Worker stopped.");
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
    if (drained && this.lease?.cardId === id) this.lease.draining = drained;
    const stopped = Promise.allSettled([drained, driver.host.stop()]);
    this.stopping.add(stopped);
    void stopped.then(() => this.stopping.delete(stopped));
  }

  private release() {
    const lease = this.lease;
    if (!lease || this.cleanup || this.switching || this.session.locked || this.retained(this.runtime.cards.get(lease.cardId)!)) return;
    this.cleanup = this.closeTabs(lease).catch(() => {
      this.retry = setTimeout(() => this.release(), 5_000);
    }).finally(() => { this.cleanup = undefined; });
  }

  private async closeTabs(lease: Lease) {
    await lease.draining;
    if (lease.tabs.size) {
      const cdp = await this.session.ensure();
      for (const targetId of lease.tabs) {
        if (this.session.state.tabs.some(t => t.id === targetId)) await cdp.send("Target.closeTarget", { targetId });
      }
    }
    this.runtime.cards.saveBrowserTabs(lease.cardId);
    this.lease = undefined;
    if (!this.switching && !this.session.locked) this.mate.resume();
    this.session.update({ worker: undefined });
  }

  async stop() {
    this.unsubscribe();
    for (const id of this.drivers.keys()) this.detach(id);
    await Promise.all([...this.stopping, this.cleanup, this.mate.stop()]);
    clearTimeout(this.retry);
    this.session.stop();
  }

  private async connect(worker: Worker): Promise<Response> {
    const { card, cardId, epoch } = worker;
    let driver = this.drivers.get(cardId);
    if (card.sharedBrowser) {
      if (this.switching || this.session.locked) return reply({ error: "Captain is currently controlling the browser" }, 409);
      if (this.lease && (this.lease.cardId !== cardId || this.cleanup)) return reply({ error: this.busy(this.lease) }, 409);
      if (this.mateDriving || this.mate.active()) return reply({ error: "Browser busy: First Mate is driving." }, 409);
    }
    if (card.sharedBrowser && this.lease?.draining) {
      const lease = this.lease;
      const draining = lease.draining;
      await draining;
      if (lease.draining === draining) lease.draining = undefined;
      const current = this.runtime.cards.get(cardId);
      if (current?.state !== "running" || current.epoch !== epoch) return reply({ error: "Worker stopped" }, 409);
      return this.connect(worker);
    }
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

  private async requestHandoff(note: string, worker?: Worker) {
    const pending = this.session.state.handoff;
    if (pending) return reply(pending, pending.note === note ? 200 : 409);
    return this.quiesce(async () => {
      const live = worker && this.runtime.cards.get(worker.cardId);
      if (worker && (live?.state !== "running" || live.epoch !== worker.epoch)) return reply({ error: "Worker stopped" }, 409);
      const owner = worker ? `card ${cardLabel(worker.cardId)}` : "First Mate";
      const text = `${note}\n\nChoose **Take control** in Browser. When you're finished, select **Done (hand back)** so ${owner} can continue.`;
      const inbox = {
        mate: "firstmate", holder: "captain", title: `Take over ${owner}’s browser`, body: note,
        cardUi: { browserHandoff: true, rowIcon: "task" as const, uiState: {}, openui: `root = Col([Markdown(${JSON.stringify(text)}), Button("Open Browser", @OpenUrl("#browser"))])` },
      };
      const card = live ? this.runtime.cards.pauseForBrowser(live, inbox) : this.runtime.cards.create(inbox);
      if (worker) this.runtime.pauseBrowserWorker(worker.convId);
      this.session.update({ handoff: { cardId: card.id, note } });
      return reply(this.session.state.handoff, 201);
    });
  }

  private async quiesce(action: () => Promise<Response>) {
    this.switching = true;
    try {
      const driver = this.lease && this.drivers.get(this.lease.cardId);
      await Promise.all([this.mate.pause(), driver?.proxy?.pause(), this.lease?.draining, this.cleanup]);
      return await action();
    } finally {
      this.switching = false;
      if (!this.session.locked) this.resumeDriver();
      this.release();
    }
  }

  private async changeControl({ action, mobile }: z.infer<typeof control>) {
    if (action === "take") return this.quiesce(async () => {
      writeFileSync(this.marker, "captain");
      await this.session.take(mobile);
      return reply(this.session.state);
    });
    const visible = await this.session.handBack();
    rmSync(this.marker, { force: true });
    const { handoff } = this.session.state;
    if (action === "done" && handoff) {
      const { cardId, note } = handoff;
      const wake = `The captain handed back the browser (${cardLabel(cardId)}: ${note}). Use switch_tab("${visible}", activate=True) to resume on the tab the captain left visible. Check the page and resume the task.`;
      if (this.lease) this.runtime.cards.handBackBrowser(cardId, this.lease.cardId, wake);
      else this.runtime.cards.closeCard(cardId, "Browser handed back to First Mate.", "captain", { mate: "firstmate", type: "browser.done", note: wake });
      this.session.update({ handoff: undefined });
    }
    if (!this.session.locked) this.resumeDriver();
    this.release();
    return reply(this.session.state);
  }

  private resumeDriver() {
    if (this.lease) this.drivers.get(this.lease.cardId)?.proxy?.resume();
    else this.mate.resume();
  }

  async handle(req: Request, path: string): Promise<Response> {
    if (req.method === "GET" && path === "state") return reply(this.session.state);
    if (req.method === "GET" && path === "stream") return stream(this.session);
    if (req.method !== "POST") return reply({ error: "Not found" }, 404);
    const body: unknown = await req.json().catch(() => undefined);
    const run = async () => {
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
