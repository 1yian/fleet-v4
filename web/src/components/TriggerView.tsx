import { useEffect, useState } from "react";
import { api } from "../api.ts";
import type { Trigger } from "../types.ts";
import type { NavView } from "./Sidebar.tsx";

export function TriggerView({
  id,
  owner,
  trigger: t,
  onRefresh,
  onSelect,
}: {
  id: string;
  owner: string;
  trigger?: Trigger;
  onRefresh: () => Promise<void>;
  onSelect: (v: NavView) => void;
}) {
  const fresh = id === "new";
  const [token, setToken] = useState("");
  const [editing, setEditing] = useState(fresh),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [log, setLog] = useState<Awaited<ReturnType<typeof api.triggerDetail>>["log"]>([]);
  useEffect(() => {
    let live = true;
    if (!fresh)
      api
        .triggerDetail(id)
        .then((r) => {
          if (live) setLog(r.log);
        })
        .catch((e) => {
          if (live) setError(String(e));
        });
    return () => {
      live = false;
    };
  }, [fresh, id, t?.version]);
  async function act(op: string, spec?: unknown) {
    if (!token.trim()) {
      setError("Enter the captain operator token to change a trigger.");
      return;
    }
    setError("");
    setBusy(true);
    try {
      const r = await api.trigger(id, op, token.trim(), spec, owner);
      await onRefresh();
      setEditing(false);
      if (op === "rm") onSelect({ kind: "chat", mateId: owner });
      if (op === "add") onSelect({ kind: "trigger", id: r.id, owner });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  const button = "px-3 py-1.5 rounded border border-[var(--border-hairline)] hover:bg-[var(--bg-hover)]";
  const field = "block mt-1 w-full bg-[var(--bg-surface)] border border-[var(--border-hairline)] px-3 py-2 rounded";
  const pending = fresh || t?.state === "paused" || t?.state === "active";
  return (
    <section className="h-full overflow-auto px-6 py-8">
      <div className="max-w-2xl mx-auto space-y-5">
        <header>
          <button
            onClick={() => onSelect({ kind: "chat", mateId: owner })}
            className="text-xs text-[var(--text-muted)]"
          >
            ← {owner}
          </button>
          <h1 className="text-xl font-semibold mt-2">{fresh ? "New trigger" : (t?.spec.note ?? "Trigger removed")}</h1>
          {t && (
            <p className="text-sm">
              {t.id} · {t.state} · {t.fires} fires
            </p>
          )}
        </header>
        <label className="block text-sm">
          Captain access
          <input
            type="password"
            autoComplete="off"
            className={field}
            placeholder="Operator token"
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
          <small>Use the token in Fleet home’s secrets/axi.token to make changes. It is not saved.</small>
        </label>
        {error && (
          <p role="alert" className="text-[var(--danger)]">
            {error}
          </p>
        )}
        {editing && pending ? (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              const spec = Object.fromEntries([...form].filter(([, v]) => v !== ""));
              void act(fresh ? "add" : "edit", {
                ...spec,
                timeoutMs: spec.timeoutMs ? Number(spec.timeoutMs) : undefined,
                repeat: form.has("repeat"),
                maxFires: spec.maxFires ? Number(spec.maxFires) : undefined,
                link: String(spec.link ?? "")
                  .split(",")
                  .map((x) => x.trim())
                  .filter(Boolean),
              });
            }}
          >
            <label className="block">
              Purpose
              <input required name="note" defaultValue={t?.spec.note} className={field} />
            </label>
            <label className="block">
              When
              <input required name="when" placeholder="every:1h" defaultValue={t?.spec.when} className={field} />
              <small>at:time · every:interval · cron:expression · check:command · event:card.done project=name</small>
            </label>
            <label>
              Action
              <select name="do" defaultValue={t?.spec.do} className={field}>
                {["wake", "dispatch", "ask"].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-3">
              {(
                [
                  ["timezone", "Time zone"],
                  ["machine", "Check machine"],
                  ["timeoutMs", "Check timeout (ms)"],
                  ["every", "Check interval"],
                  ["project", "Dispatch project"],
                  ["until", "Expires after"],
                  ["maxFires", "Fire limit"],
                  ["link", "Linked card IDs"],
                ] as const
              ).map(([key, label]) => (
                <label key={key}>
                  {label}
                  <input className={field} name={key} defaultValue={String(t?.spec[key] ?? "")} />
                </label>
              ))}
              <label>
                Check mode
                <select className={field} name="mode" defaultValue={t?.spec.mode}>
                  <option>success</option>
                  <option>changed</option>
                </select>
              </label>
              <label>
                Rigor
                <select className={field} name="rigor" defaultValue={t?.spec.rigor ?? ""}>
                  <option value="">Project default</option>
                  {["quick", "standard", "careful"].map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
            </div>
            <label className="block">
              Body template
              <textarea name="body" defaultValue={t?.spec.body} className={field} />
            </label>
            <label className="block">
              <input type="checkbox" name="repeat" defaultChecked={t?.spec.repeat} /> Repeat
            </label>
            <button className={button} disabled={busy}>
              Save trigger
            </button>{" "}
            {!fresh && (
              <button type="button" className={button} onClick={() => setEditing(false)}>
                Cancel
              </button>
            )}
          </form>
        ) : (
          t && (
            <>
              <p className="break-words font-mono text-sm">
                {t.spec.when} → {t.spec.do}
              </p>
              <div className="flex gap-2">
                {pending && (
                  <>
                    <button className={button} onClick={() => setEditing(true)}>
                      Edit
                    </button>
                    <button
                      disabled={busy}
                      className={button}
                      onClick={() => void act(t.state === "active" ? "pause" : "resume")}
                    >
                      {t.state === "active" ? "Pause" : "Resume"}
                    </button>
                  </>
                )}
                <button
                  disabled={busy}
                  className={button}
                  onClick={() => {
                    if (confirm("Delete trigger and its history?")) void act("rm");
                  }}
                >
                  Delete
                </button>
              </div>
              <h2 className="font-semibold">Fire log</h2>
              {!log.length && <p className="text-sm text-[var(--text-muted)]">No occurrences yet.</p>}
              {log.map((l) => (
                <article className="border-t py-2 text-sm" key={l.occurrence}>
                  <time>{new Date(l.time).toLocaleString()}</time> · {l.result}
                  {l.tail && <pre className="whitespace-pre-wrap break-words">{l.tail}</pre>}
                </article>
              ))}
            </>
          )
        )}
      </div>
    </section>
  );
}
