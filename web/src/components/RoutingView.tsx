import { useCallback, useEffect, useState } from "react";
import { api, type RoutingStatus } from "../api.ts";
import { Badge, Button, Input } from "./ui.tsx";

type Row = RoutingStatus["rows"][number];
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const field = "rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 max-w-full";

function Editor({ row, data, done }: { row: Row; data: RoutingStatus; done: () => void }) {
  const [chain, setChain] = useState([...row.chain]);
  const [differentFamily, family] = useState(row.differentFamily);
  const [useTypeSafe, classifier] = useState(row.useTypeSafe);
  const [token, authorize] = useState("");
  const [error, fail] = useState("");
  const [busy, pending] = useState(false);
  const [drag, dragging] = useState<number | null>(null);
  function move(from: number, to: number) {
    if (to < 0 || to >= chain.length) return;
    const next = [...chain];
    next.splice(to, 0, next.splice(from, 1)[0]!);
    setChain(next);
  }
  const candidates = (provider: string, id: string) =>
    data.models.filter((m) => m.id === id && (data.groups[provider] ?? [provider]).includes(m.account));
  const connected = chain.some((s) => {
    const slash = s.indexOf("/");
    const [provider, pin] = s.slice(0, slash).split("@");
    return candidates(provider!, s.slice(slash + 1).split(":")[0]!).some((m) => !pin || m.account === pin);
  });
  const models = [...new Set(data.models.map((m) => `${m.provider}/${m.id}`))].sort();
  async function save(reset: boolean) {
    pending(true);
    fail("");
    try {
      await api.saveRoute(
        row.tier,
        reset
          ? null
          : {
              chain,
              ...(row.tier === "reviewer" ? { differentFamily } : {}),
              ...(row.tier === "decisions" ? { useTypeSafe } : {}),
            },
        token,
      );
      done();
    } catch (e) {
      fail(String(e));
    } finally {
      pending(false);
    }
  }
  return (
    <div className="space-y-3 border-l-2 border-[var(--border-subtle)] pl-3 text-xs">
      {chain.map((spec, i) => {
        const [model, level = "low"] = spec.split(":") as [string, string?];
        const slash = model.indexOf("/");
        const [provider, pin = ""] = model.slice(0, slash).split("@");
        const id = model.slice(slash + 1);
        const update = (value: string) => setChain(chain.map((old, j) => (i === j ? value : old)));
        const accounts = candidates(provider!, id);
        return (
          <div
            key={i}
            draggable
            onDragStart={() => dragging(i)}
            onDragEnd={() => dragging(null)}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              if (drag !== null) move(drag, i);
              dragging(null);
            }}
            className="flex flex-wrap items-center gap-2"
          >
            <span className="cursor-grab text-[var(--text-muted)]">⠿ {i + 1}</span>
            <code>
              {provider}/{id}
            </code>
            <select
              aria-label={`Reasoning ${i + 1}`}
              className={field}
              value={level}
              onChange={(e) => update(`${model}:${e.target.value}`)}
            >
              {levels.map((l) => (
                <option key={l}>{l}</option>
              ))}
            </select>
            <select
              aria-label={`Account ${i + 1}`}
              className={field}
              value={pin}
              onChange={(e) => update(`${provider}${e.target.value ? "@" + e.target.value : ""}/${id}:${level}`)}
            >
              <option value="">Automatic account</option>
              {[...new Set([...accounts.map((m) => m.account), ...(pin ? [pin] : [])])].map((a) => (
                <option key={a}>{a}</option>
              ))}
            </select>
            <button aria-label="Move earlier" disabled={!i} onClick={() => move(i, i - 1)}>
              ↑
            </button>
            <button aria-label="Move later" disabled={i === chain.length - 1} onClick={() => move(i, i + 1)}>
              ↓
            </button>
            <button disabled={chain.length === 1} onClick={() => setChain(chain.filter((_, j) => i !== j))}>
              Remove
            </button>
          </div>
        );
      })}
      <select
        aria-label="Add model"
        className={field}
        value=""
        disabled={!models.length}
        onChange={(e) => setChain([...chain, `${e.target.value}:low`])}
      >
        <option value="">{models.length ? "Add connected model…" : "No connected models"}</option>
        {models.map((m) => (
          <option key={m}>{m}</option>
        ))}
      </select>
      {row.tier === "reviewer" && (
        <label className="block">
          <input type="checkbox" checked={differentFamily} onChange={(e) => family(e.target.checked)} /> Require
          different family than builder
        </label>
      )}
      {row.tier === "decisions" && (
        <label className="block">
          <input type="checkbox" checked={useTypeSafe} onChange={(e) => classifier(e.target.checked)} /> Try TypeSafe
          first, then fallback chain
        </label>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="password"
          aria-label="Captain operator token"
          placeholder="Captain operator token"
          value={token}
          onChange={(e) => authorize(e.target.value)}
        />
        <Button size="sm" variant="primary" disabled={!token || busy} onClick={() => void save(false)}>
          Save chain
        </Button>
        <Button size="sm" disabled={!row.overridden || !token || busy} onClick={() => void save(true)}>
          Reset to default
        </Button>
        <Button size="sm" onClick={done}>
          Cancel
        </Button>
      </div>
      {!connected && <Badge tone="warn">No draft model on a connected account</Badge>}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

export function RoutingView() {
  const [data, setData] = useState<RoutingStatus | null>(null),
    [error, fail] = useState(""),
    [edit, editing] = useState("");
  const load = useCallback(async () => {
    try {
      setData(await api.routing());
      fail("");
    } catch (e) {
      fail(String(e));
    }
  }, []);
  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 15000);
    return () => clearInterval(id);
  }, [load]);
  return (
    <section className="space-y-3">
      <header>
        <h2 className="font-semibold">Model routing</h2>
        <p className="text-xs text-[var(--text-muted)]">
          Fleet tries each chain in order. Overrides apply to new selections and never change Pi settings.
        </p>
      </header>
      {error && <p role="alert">{error}</p>}
      {!data && !error && <p>Loading routing…</p>}
      {data && (
        <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-subtle)]">
          {data.rows.map((row) => (
            <article key={row.tier} className="p-3 space-y-2">
              <header className="flex items-center gap-2">
                <strong className="text-sm">{row.label}</strong>
                <code className="text-xs text-[var(--text-muted)]">{row.tier}</code>
                <span className="ml-auto">
                  <Badge tone="neutral">{row.source}</Badge>
                </span>
                <Button size="sm" onClick={() => editing(edit === row.tier ? "" : row.tier)}>
                  Edit
                </Button>
              </header>
              {edit === row.tier ? (
                <Editor
                  row={row}
                  data={data}
                  done={() => {
                    editing("");
                    void load();
                  }}
                />
              ) : (
                <div className="flex flex-wrap gap-x-2 text-xs font-mono">
                  {row.chain.map((s, i) => (
                    <span key={i}>
                      {i + 1}. {s}
                    </span>
                  ))}
                </div>
              )}
              {row.tier === "reviewer" && (
                <p className="text-xs text-[var(--text-muted)]">
                  {row.differentFamily
                    ? "Different family required · preview without a builder"
                    : "Same family allowed"}
                </p>
              )}
              {row.tier === "decisions" && (
                <p className="text-xs text-[var(--text-muted)]">
                  TypeSafe{" "}
                  {row.useTypeSafe ? (row.classifier ? "enabled" : "unavailable · using fallback") : "disabled"}
                </p>
              )}
              <p className="text-xs text-[var(--text-muted)]">
                {row.classifier && <>Resolved: {row.classifier} · Fallback chain: </>}
                {row.resolved
                  ? `${row.failover ? "Failover" : "Resolved"}: ${row.resolved.provider}/${row.resolved.modelId}:${row.resolved.thinkingLevel}`
                  : "No healthy model"}{" "}
                ·{" "}
                {row.usage
                  ? `${row.usage.requests} requests · last ${new Date(row.usage.lastAt).toLocaleString()}`
                  : "No recorded usage this session"}
              </p>
              {edit !== row.tier && !row.connected && <Badge tone="warn">No chain model on a connected account</Badge>}
            </article>
          ))}
        </div>
      )}
      {data?.accounts
        .filter((a) => a.cooldownUntil)
        .map((a) => (
          <p key={a.id} className="text-xs">
            {a.id} cooling down until {new Date(a.cooldownUntil!).toLocaleTimeString()}
          </p>
        ))}
    </section>
  );
}
