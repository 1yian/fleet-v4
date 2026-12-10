import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowDown, ArrowUp, GripVertical, Pencil, Plus, RotateCcw, Search, Trash2, X } from "lucide-react";
import { api, type RoutingStatus } from "../api.ts";
import { Badge, Button, Select, StatusDot } from "./ui.tsx";

type Tier = RoutingStatus["tiers"][number];

interface RoutingSnapshot {
  readonly data: RoutingStatus | null;
  readonly writing: string;
  readonly stale: boolean;
  readonly pendingClose: string;
  readonly closed: { readonly tier: string } | null;
}

let snapshot: RoutingSnapshot = { data: null, writing: "", stale: false, pendingClose: "", closed: null };
let epoch = 0;
const listeners = new Set<() => void>();
const publish = (patch: Partial<RoutingSnapshot>) => {
  snapshot = { ...snapshot, ...patch };
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function refreshRouting() {
  const mine = ++epoch;
  let next: RoutingStatus;
  try {
    next = await api.routing();
  } catch (e) {
    if (mine !== epoch) return false;
    throw e;
  }
  if (mine !== epoch) return false;
  publish({ data: next, stale: false, pendingClose: "", closed: snapshot.pendingClose ? { tier: snapshot.pendingClose } : snapshot.closed });
  return true;
}

async function pollRouting() {
  return snapshot.writing ? false : refreshRouting();
}

async function writeRoute(owner: string, tier: string, route: Parameters<typeof api.saveRoute>[1]) {
  if (snapshot.writing || snapshot.stale) throw new Error("Wait for the current model change to finish loading");
  epoch++;
  publish({ writing: owner });
  try {
    await api.saveRoute(tier, route);
  } catch (e) {
    publish({ writing: "" });
    throw e;
  }
  publish({ stale: true, pendingClose: owner === "classifier" ? "" : owner });
  try {
    if (!(await refreshRouting())) throw new Error("superseded");
  } catch (e) {
    throw new Error(`Saved, but reloading model routing failed: ${errorMessage(e)}`);
  } finally {
    publish({ writing: "" });
  }
}
type CatalogModel = RoutingStatus["models"][number];

const ALL_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_LABELS: Record<string, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};
const EFFORT_CHIPS: Record<string, string> = {
  off: "Reasoning off",
  minimal: "Minimal effort",
  low: "Low effort",
  medium: "Medium effort",
  high: "High effort",
  xhigh: "Extra high",
  max: "Max effort",
};
const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  claude: "Claude",
  "openai-codex": "OpenAI Codex",
  "google-vertex": "Google Vertex",
  xai: "xAI",
  opencode: "OpenCode",
  typesafe: "TypeSafe",
};

const GROUPS: ReadonlyArray<{ readonly id: Tier["group"]; readonly title: string; readonly description: string }> = [
  { id: "firstmate", title: "First Mate", description: "Talks with you, plans work, and dispatches crew. Lanes use this tier unless they set their own." },
  { id: "crew", title: "Crew", description: "Jev picks a crew tier for each dispatched task using these descriptions. Unclear tasks fall back to Standard." },
  { id: "review", title: "Code review", description: "Used by no-mistakes through Pi tiers. Changes save directly to Pi tiers.json." },
  { id: "background", title: "Background", description: "Compaction, dreaming and memory, initiative grouping, thread titles, and fallback decisions." },
];

const providerLabel = (id: string) =>
  PROVIDER_LABELS[id] ?? id.split(/[-_]/u).filter(Boolean).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(" ");

function parseSpec(spec: string) {
  const [left = "", effort = ""] = spec.split(":");
  const slash = left.indexOf("/");
  const [provider = "", pin = ""] = (slash >= 0 ? left.slice(0, slash) : left).split("@");
  const modelId = slash >= 0 ? left.slice(slash + 1) : "";
  return { provider, pin, modelId, effort };
}

function buildSpec(provider: string, pin: string, modelId: string, effort: string) {
  return `${provider}${pin ? `@${pin}` : ""}/${modelId}${effort ? `:${effort}` : ""}`;
}

function defaultEffortFor(efforts: readonly string[]) {
  if (efforts.includes("low")) return "low";
  return efforts[0] ?? "low";
}

interface DraftItem {
  readonly uid: number;
  readonly spec: string;
}

function ModelPicker({
  models,
  existingSpecs,
  onPick,
  onClose,
}: {
  models: readonly CatalogModel[];
  existingSpecs: readonly string[];
  onPick: (provider: string, modelId: string, effort: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState("all");
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => { searchRef.current?.focus(); }, []);

  const uniqueModels = useMemo(() => {
    const map = new Map<string, { provider: string; id: string; name: string; efforts: readonly string[]; accounts: number }>();
    for (const m of models) {
      const key = `${m.provider}/${m.id}`;
      const existing = map.get(key);
      if (existing) existing.accounts += 1;
      else map.set(key, { provider: m.provider, id: m.id, name: m.name, efforts: m.efforts, accounts: 1 });
    }
    return [...map.values()].sort((a, b) => providerLabel(a.provider).localeCompare(providerLabel(b.provider)) || a.name.localeCompare(b.name));
  }, [models]);

  const providers = useMemo(() => [...new Set(uniqueModels.map((m) => m.provider))], [uniqueModels]);

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = uniqueModels.filter((m) => {
      if (providerFilter !== "all" && m.provider !== providerFilter) return false;
      if (!q) return true;
      return m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q) || m.provider.toLowerCase().includes(q) || providerLabel(m.provider).toLowerCase().includes(q);
    });
    const byProvider = new Map<string, typeof filtered>();
    for (const m of filtered) {
      const list = byProvider.get(m.provider) ?? [];
      list.push(m);
      byProvider.set(m.provider, list);
    }
    return [...byProvider.entries()];
  }, [uniqueModels, query, providerFilter]);

  const inChain = useMemo(() => new Set(existingSpecs.map((s) => { const p = parseSpec(s); return `${p.provider}/${p.modelId}`; })), [existingSpecs]);

  return (
    <div className="rounded-xl border border-[var(--border-subtle)] focus-within:border-[var(--border-strong)] bg-[var(--bg-surface)] overflow-hidden shadow-[var(--shadow-card)] transition-colors">
      <div className="flex items-center gap-2 border-b border-[var(--border-hairline)] px-3 py-2">
        <Search className="h-4 w-4 text-[var(--text-muted)] shrink-0" />
        <input
          ref={searchRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}
          placeholder="Search models or providers..."
          aria-label="Search models"
          className="h-7 flex-1 min-w-0 bg-transparent text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus-visible:!outline-none"
        />
        {query && (
          <Button variant="ghost" size="xs" className="!h-7 !px-1.5" aria-label="Clear search" onClick={() => { setQuery(""); searchRef.current?.focus(); }}>
            <X className="h-3.5 w-3.5" />
          </Button>
        )}
        <Button variant="ghost" size="xs" className="!h-7 !px-2" aria-label="Close model picker" onClick={onClose}>
          Close
        </Button>
      </div>
      {providers.length > 1 && (
        <div className="flex flex-wrap gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--bg-inset)]/60 px-3 py-2">
          <button
            type="button"
            onClick={() => setProviderFilter("all")}
            className={`rounded-lg border px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer ${providerFilter === "all" ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]" : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}
          >
            All providers
          </button>
          {providers.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => setProviderFilter(p)}
              className={`rounded-lg border px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer ${providerFilter === p ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]" : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}
            >
              {providerLabel(p)}
            </button>
          ))}
        </div>
      )}
      <div className="max-h-60 overflow-y-auto" role="group" aria-label="Available models">
        {uniqueModels.length === 0 ? (
          <p className="px-4 py-5 text-center text-[13px] text-[var(--text-muted)]">No connected model accounts. Connect an account in Settings &rarr; Accounts.</p>
        ) : grouped.length === 0 ? (
          <p className="px-4 py-5 text-center text-[13px] text-[var(--text-muted)]">No connected models match &ldquo;{query.trim()}&rdquo;.</p>
        ) : (
          grouped.map(([provider, items]) => (
            <div key={provider}>
              <div className="sticky top-0 z-10 border-b border-[var(--border-hairline)] bg-[var(--bg-inset)] px-3 py-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                {providerLabel(provider)}
              </div>
              <div className="divide-y divide-[var(--border-hairline)]">
                {items.map((m) => {
                  const alreadyAdded = inChain.has(`${m.provider}/${m.id}`);
                  return (
                    <button
                      key={`${m.provider}/${m.id}`}
                      type="button"
                      onClick={() => onPick(m.provider, m.id, defaultEffortFor(m.efforts))}
                      className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left hover:bg-[var(--bg-hover)] transition-colors cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-medium text-[var(--text-primary)] truncate">{m.name}</div>
                        <div className="text-[11.5px] text-[var(--text-muted)] truncate">
                          {providerLabel(m.provider)}{m.accounts > 1 ? ` · ${m.accounts} accounts` : ""}
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {alreadyAdded && <Badge tone="neutral">In chain</Badge>}
                        <Plus className="h-4 w-4 text-[var(--text-muted)]" />
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function TierEditor({
  tier,
  data,
  busy,
  saving,
  onCancel,
}: {
  tier: Tier;
  data: RoutingStatus;
  busy: boolean;
  saving: boolean;
  onCancel: () => void;
}) {
  const nextUid = useRef(1);
  const [draft, setDraft] = useState<DraftItem[]>(() =>
    tier.storage === "pi"
      ? tier.entries.map((entry) => ({ uid: nextUid.current++, spec: buildSpec(entry.provider, entry.account ?? "", entry.model, entry.hasEffort ? entry.effort : "") }))
      : tier.chain.map((spec) => ({ uid: nextUid.current++, spec })),
  );
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const handleRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const addRef = useRef<HTMLButtonElement>(null);

  const piTier = tier.storage === "pi";
  const accountNames = useMemo(() => new Map(data.accounts.map((a) => [a.id, a.name])), [data.accounts]);
  const initialNames = useMemo(() => new Map(tier.entries.map((e) => [`${e.provider}/${e.model}`, e.name])), [tier.entries]);

  const candidatesFor = useCallback(
    (provider: string, modelId: string) => {
      const members = (piTier ? data.piGroups : data.groups)[provider] ?? [provider];
      return data.models.filter((m) => m.id === modelId && members.includes(m.account));
    },
    [piTier, data.groups, data.piGroups, data.models],
  );

  const pickerModels = useMemo(() => (piTier ? data.models.flatMap((m) => m.piProviders.map((provider) => ({ ...m, provider }))) : data.models), [piTier, data.models]);

  const resolveModelInfo = useCallback(
    (provider: string, pin: string, modelId: string) => {
      const matches = candidatesFor(provider, modelId);
      const exact = pin ? data.models.find((m) => m.id === modelId && m.account === pin) : matches[0];
      const name = exact?.name ?? initialNames.get(`${provider}/${modelId}`) ?? modelId;
      const efforts: readonly string[] = exact?.efforts.length ? exact.efforts : ALL_EFFORTS;
      return { name, matches, efforts, connected: !!exact };
    },
    [candidatesFor, data.models, initialNames],
  );

  const draftConnected = draft.some((item) => {
    const p = parseSpec(item.spec);
    return resolveModelInfo(p.provider, p.pin, p.modelId).connected;
  });

  const closePicker = (focusUid?: number) => {
    setPickerOpen(false);
    requestAnimationFrame(() => (focusUid === undefined ? addRef.current : handleRefs.current[focusUid])?.focus());
  };

  const move = (from: number, to: number, focusHandle = false) => {
    if (from < 0 || from >= draft.length || to < 0 || to >= draft.length || from === to) return;
    const moved = draft[from]!;
    const next = [...draft];
    next.splice(to, 0, next.splice(from, 1)[0]!);
    setDraft(next);
    const parsed = parseSpec(moved.spec);
    const { name } = resolveModelInfo(parsed.provider, parsed.pin, parsed.modelId);
    setAnnouncement(`Moved ${name} to position ${to + 1} of ${next.length}`);
    if (focusHandle) requestAnimationFrame(() => handleRefs.current[moved.uid]?.focus());
  };

  const updateAt = (index: number, spec: string) => {
    setDraft((prev) => prev.map((item, i) => (i === index ? { ...item, spec } : item)));
  };

  const removeAt = (index: number) => {
    if (draft.length <= 1) return;
    const removed = parseSpec(draft[index]!.spec);
    const { name } = resolveModelInfo(removed.provider, removed.pin, removed.modelId);
    setDraft((prev) => prev.filter((_, i) => i !== index));
    setAnnouncement(`Removed ${name}`);
  };

  const maxChain = Math.max(64, tier.chain.length);
  const atLimit = draft.length >= maxChain;

  const addModel = (provider: string, modelId: string, effort: string) => {
    if (atLimit) return;
    const uid = nextUid.current++;
    setDraft((prev) => [...prev, { uid, spec: buildSpec(provider, piTier && !data.piAliases.includes(provider) ? provider : "", modelId, effort) }]);
    closePicker(draft.length + 1 >= maxChain ? uid : undefined);
    setAnnouncement(`Added ${resolveModelInfo(provider, "", modelId).name}`);
  };

  async function save(reset: boolean) {
    setError("");
    try {
      await writeRoute(tier.id, tier.id, reset ? { chain: null } : { chain: draft.map((d) => d.spec) });
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <div className="border-t border-[var(--border-hairline)] bg-[var(--bg-inset)] px-4 sm:px-5 py-4">
      <div role="status" aria-live="polite" className="sr-only">{announcement}</div>
      <fieldset disabled={busy} className="m-0 min-w-0 space-y-4 border-0 p-0">
      <div className="space-y-2.5">
        {draft.map((item, i) => {
          const { provider, pin, modelId, effort: specEffort } = parseSpec(item.spec);
          const effort = specEffort || (piTier ? "medium" : "low");
          const { name, matches, efforts, connected: itemConnected } = resolveModelInfo(provider, pin, modelId);
          const effortOptions = efforts.includes(effort as (typeof ALL_EFFORTS)[number]) ? efforts : [...efforts, effort];
          const accountIds = [...new Set([...matches.map((m) => m.account).filter((id) => !piTier || !data.piAliases.includes(id)), ...(pin ? [pin] : [])])];
          const isDropTarget = dropIndex === i && dragIndex !== null && dragIndex !== i;

          return (
            <div
              key={item.uid}
              draggable={!busy}
              onDragStart={(e) => {
                setDragIndex(i);
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", String(i));
              }}
              onDragOver={(e) => {
                if (dragIndex === null) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                if (dropIndex !== i) setDropIndex(i);
              }}
              onDragLeave={() => { if (dropIndex === i) setDropIndex(null); }}
              onDrop={(e) => {
                if (dragIndex === null) return;
                e.preventDefault();
                move(dragIndex, i);
                setDragIndex(null);
                setDropIndex(null);
              }}
              onDragEnd={() => { setDragIndex(null); setDropIndex(null); }}
              className={`rounded-xl border bg-[var(--bg-surface)] p-3 space-y-2.5 transition-colors ${isDropTarget ? "border-[var(--brand)] ring-2 ring-[var(--brand-soft)]" : "border-[var(--border-subtle)]"} ${dragIndex === i ? "opacity-55" : ""}`}
            >
              <div className="flex items-start gap-2">
                <button
                  ref={(el) => { handleRefs.current[item.uid] = el; }}
                  type="button"
                  aria-label={`Reorder ${name}, position ${i + 1} of ${draft.length}. Use Up and Down arrow keys.`}
                  title="Drag or press Up/Down arrows to reorder"
                  onKeyDown={(e) => {
                    if (e.key === "ArrowUp" && i > 0) { e.preventDefault(); move(i, i - 1, true); }
                    else if (e.key === "ArrowDown" && i < draft.length - 1) { e.preventDefault(); move(i, i + 1, true); }
                  }}
                  className="inline-flex h-7 w-6 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-grab active:cursor-grabbing"
                >
                  <GripVertical className="h-4 w-4" />
                </button>
                <span className="mt-1 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--bg-elevated)] text-[11px] font-semibold tabular-nums text-[var(--text-secondary)]">
                  {i + 1}
                </span>
                <div className="min-w-0 flex-1 pt-0.5">
                  <div className="text-[13.5px] font-medium text-[var(--text-primary)] leading-snug truncate">{name}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-[var(--text-muted)]">
                    <span className="truncate">{providerLabel(provider)}</span>
                    {!itemConnected && <Badge tone="warn">Not connected</Badge>}
                  </div>
                </div>
                <div className="flex items-center gap-0.5 shrink-0">
                  <Button variant="ghost" size="xs" className="!h-7 !w-7 !px-0" aria-label={`Move step ${i + 1} earlier`} title="Move earlier" disabled={i === 0} onClick={() => move(i, i - 1)}>
                    <ArrowUp className="h-3.5 w-3.5" />
                  </Button>
                  <Button variant="ghost" size="xs" className="!h-7 !w-7 !px-0" aria-label={`Move step ${i + 1} later`} title="Move later" disabled={i === draft.length - 1} onClick={() => move(i, i + 1)}>
                    <ArrowDown className="h-3.5 w-3.5" />
                  </Button>
                  <Button variant="ghost" size="xs" className="!h-7 !w-7 !px-0 hover:!text-[var(--danger)]" aria-label={`Remove step ${i + 1}`} title="Remove model" disabled={draft.length === 1} onClick={() => removeAt(i)}>
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 sm:pl-9">
                <label className="grid min-w-0 gap-1 text-[12px] text-[var(--text-secondary)]">
                  Reasoning effort
                  <Select
                    aria-label={`Reasoning effort ${i + 1}`}
                    value={effort}
                    onChange={(e) => updateAt(i, buildSpec(provider, pin, modelId, e.target.value))}
                    className="w-full min-w-0 text-[13px]"
                  >
                    {effortOptions.map((lvl) => (
                      <option key={lvl} value={lvl}>{EFFORT_LABELS[lvl] ?? lvl}</option>
                    ))}
                  </Select>
                </label>
                <label className="grid min-w-0 gap-1 text-[12px] text-[var(--text-secondary)]">
                  Account
                  <Select
                    aria-label={`Account ${i + 1}`}
                    value={pin}
                    onChange={(e) => {
                      const nextPin = e.target.value;
                      const next = resolveModelInfo(provider, nextPin, modelId);
                      updateAt(i, buildSpec(provider, nextPin, modelId, specEffort && next.connected && !next.efforts.includes(specEffort) ? defaultEffortFor(next.efforts) : specEffort));
                    }}
                    className="w-full min-w-0 text-[13px]"
                  >
                    {(!piTier || pin === "" || data.piAliases.includes(provider)) && <option value="">{matches.length > 1 ? `Automatic (${matches.length} accounts)` : "Automatic"}</option>}
                    {accountIds.map((accId) => {
                      const label = accountNames.get(accId);
                      return <option key={accId} value={accId}>{label && label !== accId ? `${label} (${accId})` : accId}</option>;
                    })}
                  </Select>
                </label>
              </div>
            </div>
          );
        })}
      </div>

      {pickerOpen && !atLimit ? (
        <ModelPicker models={pickerModels} existingSpecs={draft.map((d) => d.spec)} onPick={addModel} onClose={() => closePicker()} />
      ) : (
        <Button ref={addRef} variant="secondary" size="sm" disabled={atLimit} title={atLimit ? `Chains are limited to ${maxChain} models` : undefined} onClick={() => setPickerOpen(true)}>
          <Plus className="h-3.5 w-3.5" /> Add model
        </Button>
      )}

      {!draftConnected && (
        <div className="flex items-center">
          <Badge tone="warn">None of these models are on a connected account</Badge>
        </div>
      )}
      {error && <p role="alert" className="text-[13px] text-[var(--danger)]">{error}</p>}

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 border-t border-[var(--border-hairline)] pt-3">
        <div className="flex items-center gap-2">
          <Button size="sm" variant="primary" className="flex-1 sm:flex-initial" disabled={busy} onClick={() => void save(false)}>
            {saving ? "Saving..." : "Save chain"}
          </Button>
          <Button size="sm" variant="secondary" className="flex-1 sm:flex-initial" disabled={saving} onClick={onCancel}>
            Cancel
          </Button>
        </div>
        <Button size="sm" variant="ghost" className="self-start -ml-2 !px-2 sm:ml-0 sm:self-auto sm:!px-3.5" disabled={!tier.overridden || busy} onClick={() => void save(true)}>
          <RotateCcw className="h-3.5 w-3.5" /> Reset to default
        </Button>
      </div>
      </fieldset>
    </div>
  );
}

function TierCard({
  tier,
  data,
  editing,
  saving,
  locked,
  onToggleEdit,
}: {
  tier: Tier;
  data: RoutingStatus;
  editing: boolean;
  saving: boolean;
  locked: boolean;
  onToggleEdit: () => void;
}) {
  const accountNames = useMemo(() => new Map(data.accounts.map((a) => [a.id, a.name])), [data.accounts]);

  return (
    <article
      data-tier={tier.id}
      aria-label={tier.label}
      className={`rounded-xl border bg-[var(--bg-surface)] overflow-hidden transition-colors ${editing ? "border-[var(--border-strong)]" : "border-[var(--border-subtle)]"}`}
    >
      <header className="px-4 sm:px-5 pt-4 pb-3 space-y-1.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">{tier.label}</h3>
              {tier.id === "default" && <Badge tone="brand">Default</Badge>}
              {!tier.live ? (
                <Badge tone="danger"><StatusDot tone="danger" /> No healthy model</Badge>
              ) : tier.failover ? (
                <Badge tone="warn"><StatusDot tone="warn" /> Failing over</Badge>
              ) : null}
              <span className="sm:hidden">
                <Badge tone={tier.overridden ? "info" : "neutral"}>{tier.source}</Badge>
              </span>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className="hidden sm:inline-flex">
              <Badge tone={tier.overridden ? "info" : "neutral"}>{tier.source}</Badge>
            </span>
            <Button size="xs" variant="secondary" aria-expanded={editing} disabled={saving || (locked && !editing)} onClick={onToggleEdit}>
              {editing ? "Close" : <><Pencil className="h-3 w-3" /> Edit</>}
            </Button>
          </div>
        </div>
        {tier.description && (
          <p className="text-[13px] leading-relaxed text-[var(--text-muted)]">{tier.description}</p>
        )}
      </header>

      {editing ? (
        <TierEditor tier={tier} data={data} busy={locked} saving={saving} onCancel={onToggleEdit} />
      ) : (
        <div className="px-4 sm:px-5 pb-4 space-y-2">
          <ol className="space-y-1.5" aria-label={`${tier.label} model chain`}>
            {tier.entries.map((entry, i) => {
              const isLive = entry.state === "live";
              const isFailoverLive = isLive && i > 0;
              const pinnedLabel = entry.account ? accountNames.get(entry.account) ?? entry.account : null;
              const liveMatchesBase = tier.live && (tier.live.provider === entry.provider || (entry.provider === "claude" && tier.live.provider === "anthropic"));
              const liveAcc = isLive && tier.live && (!liveMatchesBase || tier.live.accountName !== tier.live.provider) ? tier.live.accountName : null;
              const providerChip = pinnedLabel && pinnedLabel !== entry.provider ? `${providerLabel(entry.provider)} · ${pinnedLabel}` : liveAcc ? `${providerLabel(entry.provider)} · ${liveAcc}` : providerLabel(entry.provider);

              return (
                <li
                  key={`${entry.spec}-${i}`}
                  className={`rounded-lg border px-3 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-3 ${
                    isLive
                      ? "border-[var(--border-subtle)] bg-[var(--bg-inset)]"
                      : "border-[var(--border-hairline)] bg-[var(--bg-inset)]/70"
                  }`}
                >
                  <div className="flex items-center justify-between sm:justify-start gap-2 min-w-0 flex-1">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums ${
                          isLive
                            ? isFailoverLive
                              ? "bg-[var(--warn-soft)] text-[var(--warn)]"
                              : "bg-[var(--ok-soft)] text-[var(--ok)]"
                            : "bg-[var(--bg-elevated)] text-[var(--text-muted)]"
                        }`}
                      >
                        {i + 1}
                      </span>
                      <span className="text-[13.5px] font-medium text-[var(--text-primary)] truncate">{entry.name}</span>
                    </div>
                    <span title={providerChip} className="block min-w-0 max-w-[50%] truncate rounded-md border border-[var(--border-hairline)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11.5px] text-[var(--text-secondary)]">
                      {providerChip}
                    </span>
                  </div>
                  <div className="flex items-center justify-between sm:justify-end gap-2 pl-7 sm:pl-0 shrink-0">
                    <span className="inline-flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--text-secondary)] whitespace-nowrap">
                      {EFFORT_CHIPS[entry.effort] ?? entry.effort}
                    </span>
                    <div className="flex items-center justify-end sm:w-[7.25rem] shrink-0">
                      {isLive ? (
                        <Badge tone={isFailoverLive ? "warn" : "ok"}>
                          <StatusDot tone={isFailoverLive ? "warn" : "ok"} /> {isFailoverLive ? "Failover" : "Live"}
                        </Badge>
                      ) : entry.state === "ready" ? (
                        <span className="px-2.5 text-[11.5px] font-medium text-[var(--text-muted)]">Standby</span>
                      ) : (
                        <Badge tone="warn">{entry.state}</Badge>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>

          {tier.live && tier.live.index === -1 && (
            <div className="rounded-lg border border-[var(--warn)]/25 bg-[var(--warn-soft)] px-3 py-2 text-[12.5px] text-[var(--warn)]">
              None of the models above are available. Failing over to <strong>{tier.live.name}</strong> ({providerLabel(tier.live.provider)}).
            </div>
          )}

          {tier.usage && (
            <p className="pt-0.5 text-[12px] text-[var(--text-muted)] tabular-nums">
              {tier.usage.requests} {tier.usage.requests === 1 ? "request" : "requests"} this session · last used {new Date(tier.usage.lastAt).toLocaleTimeString()}
            </p>
          )}
        </div>
      )}
    </article>
  );
}

function ClassifierCard({
  classifier,
  onToggle,
  busy,
}: {
  classifier: RoutingStatus["classifier"];
  onToggle: (next: boolean) => void;
  busy: boolean;
}) {
  const { stats } = classifier;
  const rejected = stats.jevStatus === "key-rejected";
  const healthy = !!classifier.active && stats.jevStatus !== "degraded" && !rejected;
  const tone = !classifier.enabled ? "neutral" : rejected ? "danger" : healthy ? "ok" : "warn";
  const statusText = !classifier.enabled ? "Off" : rejected ? "Key rejected" : !classifier.active ? "Unavailable" : healthy ? "Active" : "Degraded";
  const totalCalls = stats.answered + stats.abstained + stats.fallbackCalls;

  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 sm:px-5 py-4 flex items-start sm:items-center justify-between gap-4">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-[14.5px] font-semibold text-[var(--text-primary)]">Fast classifier (Jev)</h3>
          <Badge tone={tone}>
            {tone !== "neutral" && <StatusDot tone={tone} />}
            {statusText}
          </Badge>
        </div>
        <p className="text-[13px] text-[var(--text-muted)]">
          Answers quick decisions such as crew tier choice, wake screening, and grouping before any fallback.
        </p>
        {totalCalls > 0 && (
          <p className="text-[12px] text-[var(--text-muted)] tabular-nums">
            {stats.answered} answered · {stats.abstained} abstained · {stats.fallbackCalls} fallback
          </p>
        )}
      </div>
      <div className="shrink-0 flex items-center pt-0.5 sm:pt-0">
        <button
          type="button"
          role="switch"
          aria-checked={classifier.enabled}
          aria-label="Use Jev fast classifier"
          disabled={busy}
          onClick={() => onToggle(!classifier.enabled)}
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border p-[3px] transition-colors cursor-pointer disabled:opacity-45 ${
            classifier.enabled
              ? "border-transparent bg-[var(--accent-bg)]"
              : "border-[var(--border-strong)] bg-[var(--bg-elevated)]"
          }`}
        >
          <span
            aria-hidden="true"
            className={`inline-block h-4 w-4 rounded-full transition-transform duration-150 ${
              classifier.enabled
                ? "translate-x-5 bg-[var(--accent-fg)]"
                : "translate-x-0 bg-[var(--text-muted)]"
            }`}
          />
        </button>
      </div>
    </div>
  );
}

export function RoutingView() {
  const { data, writing, stale, closed } = useSyncExternalStore(subscribe, () => snapshot);
  const [editingTier, setEditingTier] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (closed) setEditingTier((current) => (current === closed.tier ? "" : current));
  }, [closed]);

  const poll = useCallback(() => {
    pollRouting().then((applied) => { if (applied) setError(""); }, (e: unknown) => setError(errorMessage(e)));
  }, []);

  useEffect(() => {
    poll();
    const id = setInterval(poll, 15_000);
    return () => clearInterval(id);
  }, [poll]);

  const toggleClassifier = async (next: boolean) => {
    setError("");
    try {
      await writeRoute("classifier", "background", { useTypeSafe: next });
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const coolingDown = data?.accounts.filter((a) => a.cooldownUntil) ?? [];

  return (
    <div className="space-y-6">
      {error && (
        <div role="alert" className="rounded-xl border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-4 py-3 text-[13px] text-[var(--danger)]">
          {error}
        </div>
      )}

      {stale && writing === "" && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--warn)]/30 bg-[var(--warn-soft)] px-4 py-3 text-[13px] text-[var(--warn)]">
          <span>Model routing is locked until the latest saved state loads.</span>
          <Button size="xs" variant="secondary" onClick={poll}>Reload</Button>
        </div>
      )}

      {data?.migration && (
        <div role="status" className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-[13px] text-[var(--text-secondary)]">
          {data.migration.from.length > 0 && <>Migrated previous {data.migration.from.join(", ")} overrides from <code className="fleet-inline-code">fleet.yaml</code> into the Background tier. </>}
          {data.migration.lanes > 0 && <>Moved {data.migration.lanes} {data.migration.lanes === 1 ? "lane" : "lanes"} onto the Background tier.</>}
        </div>
      )}

      {coolingDown.length > 0 && (
        <div role="status" className="rounded-xl border border-[var(--warn)]/30 bg-[var(--warn-soft)] px-4 py-3 text-[13px] text-[var(--warn)] space-y-1">
          {coolingDown.map((a) => (
            <div key={a.id}>
              <strong>{a.name}</strong> is cooling down until {new Date(a.cooldownUntil!).toLocaleTimeString()}.
            </div>
          ))}
        </div>
      )}

      {!data && !error && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-5 py-6 text-[13.5px] text-[var(--text-muted)]">
          Loading model routing...
        </div>
      )}

      {data && GROUPS.map((group) => {
        const groupTiers = data.tiers.filter((t) => t.group === group.id);
        return (
          <section key={group.id} aria-label={group.title} className="space-y-3">
            <div>
              <h2 className="text-[15.5px] font-semibold tracking-tight text-[var(--text-primary)]">{group.title}</h2>
              <p className="mt-0.5 text-[13px] text-[var(--text-muted)]">{group.description}</p>
            </div>
            <div className="space-y-3">
              {group.id === "background" && (
                <ClassifierCard classifier={data.classifier} onToggle={(next) => void toggleClassifier(next)} busy={writing !== "" || stale} />
              )}
              {groupTiers.map((tier) => (
                <TierCard
                  key={tier.id}
                  tier={tier}
                  data={data}
                  editing={editingTier === tier.id}
                  onToggleEdit={() => setEditingTier(editingTier === tier.id ? "" : tier.id)}
                  saving={writing === tier.id}
                  locked={writing !== "" || stale}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}
