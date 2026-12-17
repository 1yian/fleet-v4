import { cardLabel } from "../board/cardIds.ts";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Card } from "../board/types.ts";
import { BrowserSession, Command, Input, type BrowserFrame, type BrowserState } from "../browser/session.ts";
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

export class BrowserService {
  private readonly session = new BrowserSession();
  readonly env = this.session.env;
  private readonly marker: string;
  private readonly unsubscribe: () => void;
  private queue = Promise.resolve();

  constructor(private readonly runtime: FleetRuntime) {
    this.marker = join(runtime.configStore.fleetHome, "browser-control");
    if (existsSync(this.marker)) this.session.update({ controller: "captain" });
    const pending = runtime.cards.list({ mate: "firstmate", state: "held" }).find((c) => c.cardUi?.browserHandoff);
    if (pending) this.session.update({ handoff: { cardId: pending.id, note: pending.body } });
    this.unsubscribe = runtime.bus.subscribe(({ data }) => {
      const card = data.card as Card | undefined;
      if (card && card.id === this.session.state.handoff?.cardId && card.state !== "held") this.session.update({ handoff: undefined });
    });
  }

  stop() { this.unsubscribe(); this.session.stop(); }

  private requestHandoff(note: string) {
    const pending = this.session.state.handoff;
    if (pending) return reply(pending, pending.note === note ? 200 : 409);
    const text = `${note}\n\nChoose **Take control** in Browser. When you're finished, select **Done (hand back)** so First Mate can continue.`;
    const card = this.runtime.cards.create({
      mate: "firstmate", holder: "captain", title: "Take over First Mate’s browser", body: note,
      cardUi: { browserHandoff: true, rowIcon: "task", uiState: {}, openui: `root = Col([Markdown(${JSON.stringify(text)}), Button("Open Browser", @OpenUrl("#browser"))])` },
    });
    this.session.update({ handoff: { cardId: card.id, note } });
    return reply(this.session.state.handoff, 201);
  }

  private async changeControl({ action, mobile }: z.infer<typeof control>) {
    const { handoff } = this.session.state;
    if (action === "take") writeFileSync(this.marker, "captain");
    const visible = await this.session.control(action, mobile);
    if (action !== "take") rmSync(this.marker, { force: true });
    if (action === "done" && handoff) {
      const { cardId, note } = handoff;
      const resume = visible ? `Use switch_tab("${visible}", activate=True) to resume on the tab the captain left visible.` : "The visible tab could not be verified. Check list_tabs() before continuing.";
      this.runtime.cards.closeCard(cardId, "Browser handed back to First Mate.", "captain", { mate: "firstmate", type: "browser.done", note: `The captain handed back the browser (${cardLabel(cardId)}: ${note}). ${resume} Check the page and resume the task.` });
      this.session.update({ handoff: undefined });
    }
    return reply(this.session.state);
  }

  async handle(req: Request, path: string): Promise<Response> {
    if (req.method === "GET" && path === "state") return reply(this.session.state);
    if (req.method === "GET" && path === "stream") return stream(this.session);
    if (req.method !== "POST") return reply({ error: "Not found" }, 404);
    const body: unknown = await req.json().catch(() => undefined);
    const run = async () => {
      if (path === "handoff") return this.requestHandoff(this.runtime.scrubber.scrubText(handoff.parse(body).note));
      if (path === "control") return this.changeControl(control.parse(body));
      if (this.session.state.controller !== "captain") return reply({ error: "Take control first" }, 409);
      if (path === "input") await this.session.input(Input.parse(body));
      else if (path === "command") await this.session.command(Command.parse(body));
      else return reply({ error: "Not found" }, 404);
      return reply({ ok: true });
    };
    const task = this.queue.then(run);
    this.queue = task.then(() => {}, () => {});
    return task.catch((err) => err instanceof z.ZodError ? reply({ error: "Invalid browser request" }, 400) : reply({ error: this.runtime.scrubber.scrubText(err instanceof Error ? err.message : "Browser unavailable") }, 502));
  }
}
