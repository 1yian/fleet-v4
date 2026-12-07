import { useEffect, useState } from "react";
import { Brain, Plus, Sparkles, Trash2 } from "lucide-react";
import type { DreamerCheckpoint, LaneConfig, MemoryScope } from "../types.ts";
import { api } from "../api.ts";

interface Props {
  lanes: LaneConfig[];
}

export function MemoryView({ lanes }: Props) {
  const [scope, setScope] = useState("global");
  const [scopes, setScopes] = useState<MemoryScope[]>([]);
  const [checkpoints, setCheckpoints] = useState<DreamerCheckpoint[]>([]);
  const [rememberText, setRememberText] = useState("");
  const [forgetQuery, setForgetQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const load = async () => {
    const res = await api.getMemory();
    setScopes(res.scopes);
    setCheckpoints(res.checkpoints);
  };

  useEffect(() => {
    void load();
  }, []);

  const currentScope = scopes.find((s) => s.scope === scope) ?? scopes[0] ?? null;

  const handleRemember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rememberText.trim()) return;
    await api.memoryOverride(scope, rememberText.trim(), "remember");
    setRememberText("");
    setStatus("Added immediate memory override");
    await load();
  };

  const handleForget = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!forgetQuery.trim()) return;
    await api.memoryOverride(scope, forgetQuery.trim(), "forget");
    setForgetQuery("");
    setStatus("Removed matching memory lines");
    await load();
  };

  const handleRunDreamer = async (kind: "heartbeat" | "daily") => {
    setBusy(true);
    setStatus(null);
    try {
      const res = await api.runDreamer(kind);
      setStatus(
        res.result.wakeFirstMate
          ? `Dreamer (${kind}) woke First Mate: ${res.result.wakeSummary}`
          : `Dreamer (${kind}) stayed silent`,
      );
      await load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="h-12 shrink-0 px-5 border-b border-[var(--border-subtle)] flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Brain className="h-4 w-4 text-[var(--text-secondary)]" />
          <h1 className="text-[14px] font-semibold text-[var(--text-primary)]">Memory & Dreaming</h1>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleRunDreamer("heartbeat")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:border-[var(--border-strong)] disabled:opacity-50"
          >
            <Sparkles className="h-3.5 w-3.5" />
            {busy ? "Dreaming..." : "Run Proactive Heartbeat"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleRunDreamer("daily")}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-bg)] px-2.5 py-1 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
          >
            Nightly Reflection
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-5 py-6">
        <div className="mx-auto max-w-[880px] space-y-6">
          {status && (
            <div className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs text-[var(--text-primary)]">
              {status}
            </div>
          )}

          <div className="flex flex-wrap gap-1.5">
            {["global", ...lanes.map((l) => l.id)].map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setScope(s)}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                  scope === s
                    ? "border-[var(--text-primary)] bg-[var(--bg-active)] text-[var(--text-primary)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                }`}
              >
                {s === "global" ? "Global (First Mate)" : `Lane: ${s}`}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <form
              onSubmit={handleRemember}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2"
            >
              <div className="text-xs font-medium text-[var(--text-primary)]">Immediate Remember</div>
              <div className="flex gap-2">
                <input
                  value={rememberText}
                  onChange={(e) => setRememberText(e.target.value)}
                  placeholder="Add an instant rule or preference..."
                  className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none"
                />
                <button
                  type="submit"
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-bg)] px-3 py-1.5 text-xs font-medium text-[var(--accent-fg)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add
                </button>
              </div>
            </form>

            <form
              onSubmit={handleForget}
              className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2"
            >
              <div className="text-xs font-medium text-[var(--text-primary)]">Immediate Forget</div>
              <div className="flex gap-2">
                <input
                  value={forgetQuery}
                  onChange={(e) => setForgetQuery(e.target.value)}
                  placeholder="Keyword or rule to erase..."
                  className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none"
                />
                <button
                  type="submit"
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Forget
                </button>
              </div>
            </form>
          </div>

          {currentScope && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
                <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)]">
                  memory_summary.md (Frozen Prompt Snapshot)
                </div>
                <pre className="p-3.5 text-xs font-mono text-[var(--text-primary)] whitespace-pre-wrap max-h-72 overflow-y-auto">
                  {currentScope.summary || "(Empty - talk with this Mate and click Dream)"}
                </pre>
              </div>

              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
                <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)]">
                  MEMORY.md (Consolidated Handbook & Learned Autonomy)
                </div>
                <pre className="p-3.5 text-xs font-mono text-[var(--text-primary)] whitespace-pre-wrap max-h-72 overflow-y-auto">
                  {currentScope.handbook || "(Empty)"}
                </pre>
              </div>
            </div>
          )}

          <div className="space-y-2">
            <div className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
              Proactive Dreamer Checkpoints (14-day rolling)
            </div>
            <div className="space-y-2">
              {checkpoints.map((cp) => (
                <div
                  key={cp.id}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-1.5"
                >
                  <div className="flex items-center justify-between text-xs">
                    <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                      {cp.kind} · {cp.id}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      {new Date(cp.createdAt).toLocaleString()}
                    </span>
                  </div>
                  <pre className="text-xs font-mono text-[var(--text-primary)] whitespace-pre-wrap max-h-48 overflow-y-auto">
                    {cp.content}
                  </pre>
                </div>
              ))}
              {checkpoints.length === 0 && (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-6 text-center text-xs text-[var(--text-muted)]">
                  No proactive dreamer checkpoints yet. Click Run Proactive Heartbeat above to synthesize.
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
