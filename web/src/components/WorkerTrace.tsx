import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, ChatToolTrace, LiveStreamState } from "../types.ts";
import { ChatMessages, LiveReply } from "./ChatView.tsx";
import { Button } from "./ui.tsx";

type Page = { cardId: string; conversationId: string; messages: ChatMessage[]; earlier: number | null };
type Update = Page & { reset: boolean; stream: LiveStreamState };

function joinToolResults(rows: ChatMessage[], activeTools: ChatToolTrace[]) {
  const results = new Map<string, ChatToolTrace>();
  for (const row of rows) {
    for (const tool of row.tools ?? []) {
      if (tool.status !== "running") results.set(tool.id, tool);
    }
  }
  const paired = new Set<string>();
  return rows.flatMap((row) => {
    const tools = row.tools?.flatMap((call) => {
      if (call.status !== "running") return paired.has(call.id) ? [] : [call];
      const result = results.get(call.id);
      if (!result) {
        return [{ ...call, output: activeTools.find((tool) => tool.id === call.id)?.output ?? call.output }];
      }
      paired.add(call.id);
      return [
        {
          ...call,
          status: result.status,
          output: result.output,
          durationMs: Math.max(0, result.startedAt - call.startedAt),
        },
      ];
    });
    return row.tools?.length && !tools?.length && !row.text && !row.thinking ? [] : [{ ...row, tools }];
  });
}

export function WorkerTrace({ cardId, conversationId }: { cardId: string; conversationId: string }) {
  const [rows, setRows] = useState<ChatMessage[]>([]);
  const [stream, setStream] = useState<LiveStreamState>();
  const [earlier, setEarlier] = useState<number | null>(null);
  const [notice, setNotice] = useState("Loading worker transcript...");
  const [loading, setLoading] = useState(false);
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
    return () => {
      revision.current += 1;
      events.close();
    };
  }, [cardId, conversationId]);

  useEffect(() => {
    if (following.current && viewport.current) {
      viewport.current.scrollTop = viewport.current.scrollHeight;
    }
  }, [rows, stream]);

  const messages = useMemo(() => joinToolResults(rows, stream?.activeTools ?? []), [rows, stream?.activeTools]);

  async function loadEarlier() {
    const rev = revision.current;
    following.current = false;
    setLoading(true);
    try {
      const response = await fetch(`/api/cards/${encodeURIComponent(cardId)}/trace?through=${earlier}`);
      if (!response.ok) throw new Error();
      const page = (await response.json()) as Page;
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
    <div
      ref={viewport}
      onScroll={(e) => {
        const el = e.currentTarget;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
      className="fleet-chat flex-1 overflow-y-auto overflow-x-hidden overscroll-y-contain px-5 sm:px-7"
    >
      <div className="mx-auto max-w-[var(--chat-max-w)] py-7 space-y-8">
        {earlier !== null && (
          <Button size="xs" disabled={loading} onClick={() => void loadEarlier()}>
            {loading ? "Loading..." : "Load earlier activity"}
          </Button>
        )}
        <ChatMessages messages={messages} />
        {stream && (
          <LiveReply
            busy={stream.busy}
            streamingText={stream.partialText}
            streamingThinking={stream.partialThinking}
            streamingTools={[]}
          />
        )}
        {(notice || (!messages.length && !stream?.busy)) && (
          <p className="text-[14px] text-[var(--text-muted)]">{notice || "Waiting for worker activity..."}</p>
        )}
      </div>
    </div>
  );
}
