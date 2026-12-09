import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import type { ChatMessage, ChatToolTrace, LiveStreamState } from "../types.ts";
import { ActivityTranscript, ActivityDrawer, FleetToolChips, MarkdownProse, type FleetNav } from "./ChatView.tsx";
import { elapsed, groupTitle, liveLabel, transcript, type Step } from "../workerTranscript.ts";
import { Button } from "./ui.tsx";

type Page = { cardId: string; conversationId: string; messages: ChatMessage[]; earlier: number | null };
type Update = Page & { reset: boolean; stream: LiveStreamState };

function TraceStep({ step, ...nav }: { step: Step } & FleetNav) {
  const [open, setOpen] = useState(false);
  const { tool, verb, target, note, fleet } = step;
  const chips = fleet && <FleetToolChips tool={tool} actions={fleet.actions} {...nav} />;
  if (chips && !fleet?.hasOtherCommands) return chips;
  return (
    <>
      {chips}
      <details onToggle={(e) => setOpen(e.currentTarget.open)} className="text-[13px]">
        <summary title={new Date(tool.startedAt).toLocaleString()} className={`cursor-pointer rounded px-2 leading-[30px] hover:bg-[var(--bg-hover)] [overflow-wrap:anywhere] sm:truncate ${tool.status === "error" ? "text-[var(--danger,#f87171)]" : "text-[var(--text-secondary)]"}`}>
          {tool.status === "running" ? liveLabel(step) : <>{verb} <code className="text-[12px]">{target}</code></>} {note && note !== "running" && <> · {note}</>}{tool.status === "error" && !note.includes("failed") && " · failed"}
        </summary>
        {open && (
          <div className="ml-3 border-l border-[var(--border-subtle)] pl-3 mb-2 space-y-1">
            {tool.patch && <pre className="max-h-96 overflow-auto text-xs">{tool.patch.split("\n").map((l, i) => <div key={i} className={l.startsWith("+") ? "text-[var(--ok)]" : l.startsWith("-") ? "text-[var(--danger)]" : "text-[var(--text-muted)]"}>{l || " "}</div>)}</pre>}
            {tool.input && <pre className="overflow-auto max-h-64 text-xs py-1">{tool.input}</pre>}
            {tool.output && <pre className="overflow-auto whitespace-pre-wrap break-words max-h-80 text-xs py-1 text-[var(--text-secondary)]">{tool.output}</pre>}
          </div>
        )}
      </details>
    </>
  );
}

export function joinToolResults(rows: ChatMessage[], activeTools: ChatToolTrace[]) {
  const results = new Map<string, ChatToolTrace>(), paired = new Set<string>(), nested = new Map<string, ChatToolTrace>(), byParent = new Map<string, ChatToolTrace[]>();
  for (const row of rows) for (const t of row.tools ?? []) if (t.status !== "running") results.set(t.id, t);
  for (const t of [...activeTools, ...results.values()]) if (t.parentCallId) nested.set(t.id, t);
  for (const t of nested.values()) { const ch = byParent.get(t.parentCallId!) ?? []; ch.push(t); byParent.set(t.parentCallId!, ch); }
  return rows.flatMap((row) => {
    const tools = row.tools?.flatMap((call) => {
      if (call.status !== "running") return paired.has(call.id) ? [] : [call];
      const res = results.get(call.id), children = byParent.get(call.id) ?? [];
      for (const child of children) paired.add(child.id);
      if (!res) return [{ ...call, output: activeTools.find((t) => t.id === call.id)?.output ?? call.output }, ...children];
      paired.add(call.id);
      return [{ ...call, status: res.status, output: res.output, patch: res.patch, exitCode: res.exitCode, durationMs: res.durationMs ?? Math.max(0, res.startedAt - call.startedAt) }, ...children];
    });
    return row.tools?.length && !tools?.length && !row.text && !row.thinking ? [] : [{ ...row, tools }];
  });
}

export function WorkerTrace({ cardId, conversationId, ...nav }: { cardId: string; conversationId: string } & FleetNav) {
  const [rows, setRows] = useState<ChatMessage[]>([]), [stream, setStream] = useState<LiveStreamState>(), [earlier, setEarlier] = useState<number | null>(null);
  const [notice, setNotice] = useState("Loading worker transcript..."), [loading, setLoading] = useState(false), [showScrollBottom, setShowScrollBottom] = useState(false);
  const revision = useRef(0), viewport = useRef<HTMLDivElement>(null), following = useRef(true);

  useEffect(() => {
    const events = new EventSource(`/api/events?cardId=${encodeURIComponent(cardId)}`);
    events.addEventListener("worker.stream", (event) => {
      const update = JSON.parse(event.data) as Update;
      if (update.cardId !== cardId || update.conversationId !== conversationId) return;
      if (update.reset) { revision.current += 1; setEarlier(update.earlier); setRows(update.messages); }
      else if (update.messages.length) setRows((prev) => [...prev, ...update.messages]);
      setNotice(""); setStream(update.stream);
    });
    events.onerror = () => setNotice("Reconnecting to worker transcript...");
    events.addEventListener("worker.error", () => setNotice("Worker transcript unavailable."));
    return () => { revision.current += 1; events.close(); };
  }, [cardId, conversationId]);

  useEffect(() => { if (following.current && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight; }, [rows, stream]);

  const messages = useMemo(() => joinToolResults(rows, stream?.activeTools ?? []), [rows, stream?.activeTools]);
  const blocks = useMemo(() => transcript(messages), [messages]);
  const steps = useMemo(() => blocks.flatMap((b) => (b.type === "tools" ? b.steps : [])), [blocks]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => { if (!stream?.busy) return; setNow(Date.now()); const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [stream?.busy]);

  const first = messages[0]?.ts, end = stream?.busy ? now : rows.at(-1)?.ts;
  const active = steps.findLast((s) => s.tool.status === "running" && stream?.activeTools.some((t) => t.id === s.tool.id));
  const current = active ? liveLabel(active) : stream?.activeTools.find((t) => t.status === "running")?.name || (stream?.thinkingActive ? "Thinking" : stream?.partialText ? "Writing" : stream?.busy ? "Working" : "Idle");
  const fileCount = (kinds: string[]) => new Set(steps.filter((s) => kinds.includes(s.kind) && s.tool.status === "done" && s.target).map((s) => s.target)).size;
  const commits = new Set(steps.map((s) => s.commit).filter(Boolean)).size, lastTest = steps.findLast((s) => s.test)?.test;

  async function loadEarlier() {
    const rev = revision.current; following.current = false; setLoading(true);
    try {
      const res = await fetch(`/api/cards/${encodeURIComponent(cardId)}/trace?through=${earlier}`);
      if (!res.ok) throw new Error();
      const page = (await res.json()) as Page;
      if (rev !== revision.current || page.conversationId !== conversationId) return;
      setEarlier(page.earlier); setRows((prev) => [...page.messages, ...prev]);
    } catch { setNotice("Could not load earlier activity. Try again."); } finally { setLoading(false); }
  }

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <header className="border-b border-[var(--border-subtle)] px-5 sm:px-7 py-2 bg-[var(--bg-surface)]">
        <div className="mx-auto max-w-[var(--chat-max-w)] flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--text-muted)]" title={earlier !== null ? "Statistics for loaded activity" : "Worker activity"}>
          <strong className="text-[var(--text-primary)]">{earlier !== null ? "Loaded activity" : "Activity"}</strong>
          <span>{first && end ? elapsed(end - first) : "Unknown"}</span>
          <span>{fileCount(["read"])} read</span><span>{fileCount(["edit", "write"])} edited</span><span>{commits} commits</span>
          <span>{lastTest || "No test run"}</span>{stream?.busy && <span className="truncate text-[var(--text-secondary)]">{current}</span>}
        </div>
      </header>
      <div role="region" aria-label="Worker transcript" tabIndex={0} ref={viewport} onScroll={(e) => { const el = e.currentTarget; following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48; setShowScrollBottom(!following.current); }} className="fleet-chat flex-1 overflow-y-auto overflow-x-hidden overscroll-y-contain px-5 sm:px-7">
        <div className="fleet-view-enter mx-auto max-w-[var(--chat-max-w)] py-4 space-y-1">
          {earlier !== null && <Button size="xs" disabled={loading} onClick={() => void loadEarlier()}>{loading ? "Loading..." : "Load earlier activity"}</Button>}
          <ActivityTranscript key={conversationId}>
            {blocks.map((b) => b.type === "tools" ? (
              b.steps.length === 1 ? <TraceStep key={b.id} step={b.steps[0]!} {...nav} /> : (
                <details key={b.id} className="text-[13px] text-[var(--text-secondary)]">
                  <summary className="cursor-pointer leading-[30px] px-2 rounded hover:bg-[var(--bg-hover)]" title={new Date(b.steps[0]!.tool.startedAt).toLocaleString()}>{groupTitle(b.steps, b.group === "edit")}</summary>
                  <div className="ml-3 border-l border-[var(--border-subtle)] pl-2">{b.steps.map((s) => <TraceStep key={s.tool.id} step={s} {...nav} />)}</div>
                </details>
              )
            ) : b.type === "thinking" ? <ActivityDrawer key={b.id} startedAt={b.ts} thinking={b.text} durationMs={b.duration} /> : (
              <section key={b.id} className="py-2" title={new Date(b.ts).toLocaleString()}>{b.user && <small className="text-[var(--text-muted)]">Instructions</small>}<MarkdownProse text={b.text} /></section>
            ))}
            {stream?.partialThinking && <ActivityDrawer key={stream.startedAt} startedAt={stream.startedAt} thinking={stream.partialThinking} thinkingActive={stream.thinkingActive} live />}
          </ActivityTranscript>
          {stream?.partialText && <MarkdownProse text={stream.partialText} streaming />}
          {stream?.busy && (
            <div className="flex items-center gap-2 py-2 text-xs text-[var(--text-muted)]">
              <span className="size-2 shrink-0 rounded-full bg-[var(--brand)] animate-pulse" />
              <span className="truncate">Working… {current !== "Working" && current} {first && `· ${elapsed(now - (active?.tool.startedAt || stream.startedAt || rows.at(-1)?.ts || first))}`}</span>
            </div>
          )}
          {(notice || (!messages.length && !stream?.busy)) && <p className="text-[14px] text-[var(--text-muted)]">{notice || "Waiting for worker activity..."}</p>}
        </div>
      </div>
      <button type="button" onClick={() => { following.current = true; setShowScrollBottom(false); viewport.current?.scrollTo({ top: viewport.current.scrollHeight, behavior: "instant" }); }} data-visible={showScrollBottom ? "true" : "false"} aria-label="Jump to latest" tabIndex={showScrollBottom ? 0 : -1} title="Jump to latest" className="fleet-scroll-btn fleet-press absolute left-1/2 bottom-5 z-20 inline-flex h-8 px-3 gap-1 text-xs items-center justify-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] hover:border-[var(--border-strong)] cursor-pointer" style={{ boxShadow: "var(--shadow-floating)" }}>
        <ArrowDown className="h-4 w-4" /> Jump to latest
      </button>
    </div>
  );
}
