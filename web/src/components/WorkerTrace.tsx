import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { ArrowDown } from "lucide-react";
import type { ChatMessage, ChatToolTrace, LiveStreamState } from "../types.ts";
import { ActivityTranscript, ChatMessages, LiveReply } from "./ChatView.tsx";
import { Button } from "./ui.tsx";

type Page = { cardId: string; conversationId: string; messages: ChatMessage[]; earlier: number | null };
type Update = Page & { reset: boolean; stream: LiveStreamState };

export function joinToolResults(rows: ChatMessage[], activeTools: ChatToolTrace[]) {
  const results = new Map<string, ChatToolTrace>();
  for (const row of rows) for (const t of row.tools ?? []) if (t.status !== "running") results.set(t.id, t);
  const paired = new Set<string>();
  const nested = new Map<string, ChatToolTrace>();
  for (const t of [...activeTools, ...results.values()]) if (t.parentCallId) nested.set(t.id, t);
  const byParent = new Map<string, ChatToolTrace[]>();
  for (const t of nested.values()) {
    const id = t.parentCallId!;
    const children = byParent.get(id) ?? [];
    children.push(t);
    byParent.set(id, children);
  }
  return rows.flatMap((row) => {
    const tools = row.tools?.flatMap((call) => {
      if (call.status !== "running") return paired.has(call.id) ? [] : [call];
      const res = results.get(call.id);
      const children = byParent.get(call.id) ?? [];
      for (const child of children) paired.add(child.id);
      if (!res) return [{ ...call, output: activeTools.find((t) => t.id === call.id)?.output ?? call.output }, ...children];
      paired.add(call.id);
      return [{ ...call, status: res.status, output: res.output, durationMs: Math.max(0, res.startedAt - call.startedAt) }, ...children];
    });
    return row.tools?.length && !tools?.length && !row.text && !row.thinking ? [] : [{ ...row, tools }];
  });
}

type Navigation = Pick<ComponentProps<typeof ChatMessages>, "onOpenCard" | "onOpenFleetSetup">;

export function WorkerTrace({ cardId, conversationId, ...nav }: { cardId: string; conversationId: string } & Navigation) {
  const [rows, setRows] = useState<ChatMessage[]>([]);
  const [stream, setStream] = useState<LiveStreamState>();
  const [earlier, setEarlier] = useState<number | null>(null);
  const [notice, setNotice] = useState("Loading worker transcript...");
  const [loading, setLoading] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const revision = useRef(0);
  const viewport = useRef<HTMLDivElement>(null);
  const following = useRef(true);

  useEffect(() => {
    const events = new EventSource(`/api/events?cardId=${encodeURIComponent(cardId)}`);
    events.addEventListener("worker.stream", (event) => {
      const update = JSON.parse(event.data) as Update;
      if (update.cardId !== cardId || update.conversationId !== conversationId) return;
      if (update.reset) {
        revision.current += 1;
        setEarlier(update.earlier);
        setRows(update.messages);
      } else if (update.messages.length) {
        setRows((prev) => [...prev, ...update.messages]);
      }
      setNotice("");
      setStream(update.stream);
    });
    events.onerror = () => setNotice("Reconnecting to worker transcript...");
    events.addEventListener("worker.error", () => setNotice("Worker transcript unavailable."));
    return () => { revision.current += 1; events.close(); };
  }, [cardId, conversationId]);

  useEffect(() => {
    if (following.current && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [rows, stream]);

  const messages = useMemo(() => joinToolResults(rows, stream?.activeTools ?? []), [rows, stream?.activeTools]);

  const placedTools = new Set(messages.flatMap((row) => row.tools?.map((t) => t.id) ?? []));

  async function loadEarlier() {
    const rev = revision.current;
    following.current = false;
    setLoading(true);
    try {
      const res = await fetch(`/api/cards/${encodeURIComponent(cardId)}/trace?through=${earlier}`);
      if (!res.ok) throw new Error();
      const page = (await res.json()) as Page;
      if (rev !== revision.current || page.conversationId !== conversationId) return;
      setEarlier(page.earlier);
      setRows((prev) => [...page.messages, ...prev]);
    } catch {
      setNotice("Could not load earlier activity. Try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={viewport}
        onScroll={(e) => {
          const el = e.currentTarget;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          following.current = dist < 48;
          setShowScrollBottom(dist > 160);
        }}
        className="fleet-chat flex-1 overflow-y-auto overflow-x-hidden overscroll-y-contain px-5 sm:px-7"
      >
        <div className="fleet-view-enter mx-auto max-w-[var(--chat-max-w)] py-7 space-y-8">
          {earlier !== null && <Button size="xs" disabled={loading} onClick={() => void loadEarlier()}>{loading ? "Loading..." : "Load earlier activity"}</Button>}
          <ActivityTranscript key={conversationId}>
          <ChatMessages messages={messages} {...nav} />
          {stream && (
            <LiveReply
              busy={stream.busy}
              streamingText={stream.partialText}
              streamingThinking={stream.partialThinking}
              streamingThinkingActive={stream.thinkingActive}
              streamingTools={stream.activeTools.filter((t) => !placedTools.has(t.id))}
              {...nav}
              streamingStartedAt={stream.startedAt}
            />
          )}
          </ActivityTranscript>
          {(notice || (!messages.length && !stream?.busy)) && <p className="text-[14px] text-[var(--text-muted)]">{notice || "Waiting for worker activity..."}</p>}
        </div>
      </div>
      <button
        type="button"
        onClick={() => { following.current = true; setShowScrollBottom(false); viewport.current?.scrollTo({ top: viewport.current.scrollHeight, behavior: "smooth" }); }}
        data-visible={showScrollBottom ? "true" : "false"}
        aria-label="Scroll to bottom"
        title="Scroll to bottom"
        className="fleet-scroll-btn fleet-press absolute left-1/2 bottom-5 z-20 inline-flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)] cursor-pointer"
        style={{ boxShadow: "var(--shadow-floating)" }}
      >
        <ArrowDown className="h-4 w-4" />
      </button>
    </div>
  );
}
