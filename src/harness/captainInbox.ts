import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, Submission } from "@earendil-works/pi-durable";

export type BusyMode = "steer" | "followUp";

export async function waitForMateInput(submission: Submission) {
  try { return await submission.wait(BACKGROUND_CONTEXT); }
  catch {
    const record = await submission.status(BACKGROUND_CONTEXT);
    if (record.status === "done" || record.status === "unanswered") return record;
    return submission.wait(BACKGROUND_CONTEXT);
  }
}

/** One Fleet turn owns the watcher and the MateTurns slot until all inputs it
 * admitted settle. pi-durable alone decides the run/boundary for each input. */
export class CaptainInbox {
  private readonly ready = Promise.withResolvers<Conversation>();
  private readonly pending = new Map<string, Promise<Submission>>();
  private readonly arrivals: Array<{ id: string; handle: Promise<Submission> }> = [];

  constructor() { void this.ready.promise.catch(() => {}); }
  open(conv: Conversation) { this.ready.resolve(conv); }
  fail(error: unknown) { this.ready.reject(error); }
  stop() { return this.ready.promise.then(conv => conv.abort(BACKGROUND_CONTEXT)); }

  submit(id: string, text: string, whenBusy: BusyMode) {
    const handle = this.ready.promise.then(conv => conv.submit({ type: "input", content: text, requestId: id, whenBusy, entry: { kind: "fleet.captain", data: id } }, BACKGROUND_CONTEXT));
    this.pending.set(id, handle);
    this.arrivals.push({ id, handle });
    return handle;
  }

  placed(id: string) { return this.pending.delete(id); }
  next() { return this.arrivals.shift(); }
  async withdraw(id: string) { return (await this.pending.get(id))?.abort(BACKGROUND_CONTEXT); }
}
