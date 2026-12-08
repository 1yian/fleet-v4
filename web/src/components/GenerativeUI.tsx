import { FleetBlock } from "./FleetBlock.tsx";
import { StoredBlock } from "../../../src/board/visualCatalog.ts";
import { useState } from "react";
import { Check, CheckSquare, Maximize2, Minimize2, Search, Square } from "lucide-react";
import type { GenerativeUiSpec } from "../types.ts";

interface Props { spec?: GenerativeUiSpec; html?: string; uiState?: Record<string, unknown>; onStateChange?: (patch: Record<string, unknown>) => void; }
const str = (v: unknown, fb = "") => (typeof v === "string" ? v : typeof v === "number" ? String(v) : fb);
const arr = <T = Record<string, unknown>>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
const TONE: Record<string, string> = { good: "text-emerald-600 dark:text-emerald-400", warn: "text-amber-600 dark:text-amber-400", bad: "text-rose-600 dark:text-rose-400" };
const CALLOUT: Record<string, string> = { good: "border-emerald-500/30 bg-emerald-500/5", warn: "border-amber-500/30 bg-amber-500/5", bad: "border-rose-500/30 bg-rose-500/5" };

function SearchableTable({ columns, rows, searchable }: { columns: string[]; rows: string[][]; searchable?: boolean }) {
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const filtered = q ? rows.filter((r) => r.some((c) => c.toLowerCase().includes(q))) : rows;
  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
      {(searchable || rows.length > 5) && (
        <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5 bg-[var(--bg-elevated)]">
          <Search className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter rows..." className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none" />
          <span className="text-[11px] text-[var(--text-muted)] tabular-nums shrink-0">{filtered.length}/{rows.length}</span>
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs border-collapse">
          <thead><tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60">{columns.map((c, i) => <th key={i} className="px-3 py-2 font-medium text-[var(--text-secondary)] whitespace-nowrap">{c}</th>)}</tr></thead>
          <tbody>
            {filtered.map((row, r) => <tr key={r} className="border-b last:border-b-0 border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] transition-colors">{row.map((cell, c) => <td key={c} className="px-3 py-2 text-[var(--text-primary)] tabular-nums">{cell}</td>)}</tr>)}
            {filtered.length === 0 && <tr><td colSpan={Math.max(1, columns.length)} className="px-3 py-4 text-center text-[var(--text-muted)]">No matching rows</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RenderBlock({ block, uiState, onStateChange }: { block: Record<string, unknown>; uiState: Record<string, unknown>; onStateChange: (patch: Record<string, unknown>) => void }) {
  // Historical guide/CLI spellings are read aliases, never accepted at write time.
  switch (block?.type) {
    case "metric": block = { type: "metrics", items: block.items ?? [block] }; break;
    case "kv": block = { ...block, type: "keyvalue" }; break;
    case "code": block = { ...block, title: block.title ?? block.filename }; break;
    case "diff": block = { ...block, hunks: block.hunks ?? block.patch }; break;
    case "options": block = { ...block, options: block.options ?? block.items }; break;
  }
  const result = StoredBlock.safeParse(block);
  if (!result.success) return <pre className="whitespace-pre-wrap break-words">{JSON.stringify(block, null, 2)}</pre>;
  block = result.data;
  const type = result.data.type;
  if (type === "entity" || type === "evidence" || type === "diagram" || type === "timeline" || type === "series" || type === "screenshots") return <FleetBlock block={result.data} />;
  if (type === "metrics") {
    const items = arr(block["items"]);
    const cols = items.length <= 1 ? "grid-cols-1" : items.length === 2 ? "grid-cols-1 sm:grid-cols-2" : items.length === 3 ? "grid-cols-1 sm:grid-cols-3" : "grid-cols-2 sm:grid-cols-4";
    return (
      <div className={`grid ${cols} gap-2`}>
        {items.map((it, i) => (
          <div key={i} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)] truncate">{str(it["label"])}</div>
            <div className={`mt-1 text-base font-semibold tracking-tight tabular-nums ${TONE[str(it["tone"])] ?? "text-[var(--text-primary)]"}`}>{str(it["value"])}</div>
            {Boolean(it["delta"]) && <div className="mt-0.5 text-[11px] text-[var(--text-secondary)] tabular-nums">{str(it["delta"])}</div>}
          </div>
        ))}
      </div>
    );
  }
  if (type === "table") return <SearchableTable columns={arr<string>(block["columns"]).map(String)} rows={arr<unknown[]>(block["rows"]).map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? "")) : []))} searchable={Boolean(block["searchable"])} />;
  if (type === "chart") {
    const items = arr(block["items"]);
    const nums = items.map((i) => (typeof i["value"] === "number" ? i["value"] : Number(i["value"] ?? 0)));
    const maxVal = Math.max(1, ...items.map((i, idx) => (typeof i["max"] === "number" ? i["max"] : nums[idx] ?? 0)));
    return (
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2.5">
        {Boolean(block["title"]) && <div className="text-xs font-medium text-[var(--text-secondary)]">{str(block["title"])}</div>}
        <div className="space-y-2">
          {items.map((it, i) => (
            <div key={i} className="space-y-1">
              <div className="flex items-center justify-between text-xs"><span className="text-[var(--text-primary)]">{str(it["label"])}</span><span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">{str(it["display"], String(nums[i] ?? 0))}</span></div>
              <div className="h-1.5 w-full rounded-full bg-[var(--border-subtle)] overflow-hidden"><div className="h-full rounded-full bg-zinc-400 dark:bg-zinc-300 transition-all duration-300" style={{ width: `${Math.max(2, Math.min(100, ((nums[i] ?? 0) / maxVal) * 100))}%` }} /></div>
            </div>
          ))}
        </div>
      </div>
    );
  }
  if (type === "callout") {
    return (
      <div className={`rounded-lg border px-3.5 py-2.5 ${CALLOUT[str(block["tone"])] ?? "border-[var(--border-strong)] bg-[var(--bg-elevated)]"}`}>
        {Boolean(block["title"]) && <div className="text-xs font-semibold text-[var(--text-primary)]">{str(block["title"])}</div>}
        <div className="mt-0.5 text-xs text-[var(--text-secondary)] whitespace-pre-wrap">{str(block["body"])}</div>
      </div>
    );
  }
  if (type === "code") {
    return (
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
        {(Boolean(block["title"]) || Boolean(block["language"])) && (
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[11px] font-mono text-[var(--text-muted)]">
            <span>{str(block["title"], str(block["language"]))}</span>{Boolean(block["language"]) && <span>{str(block["language"])}</span>}
          </div>
        )}
        <pre className="p-3 text-xs font-mono text-[var(--text-primary)] overflow-x-auto max-h-72">{str(block["code"])}</pre>
      </div>
    );
  }
  if (type === "diff") {
    return (
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[11px] font-mono text-[var(--text-secondary)]">{str(block["filename"], "diff")}</div>
        <pre className="p-2.5 text-[11.5px] leading-relaxed font-mono overflow-x-auto max-h-72">
          {str(block["hunks"]).split("\n").map((l, i) => (
            <span key={i} className={l.startsWith("+") && !l.startsWith("+++") ? "bg-emerald-500/10 text-emerald-400 block px-1 -mx-1" : l.startsWith("-") && !l.startsWith("---") ? "bg-rose-500/10 text-rose-400 block px-1 -mx-1" : l.startsWith("@@") ? "text-sky-400 block px-1 -mx-1" : "text-[var(--text-secondary)] block"}>{l || " "}</span>
          ))}
        </pre>
      </div>
    );
  }
  if (type === "keyvalue") {
    return (
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] divide-y divide-[var(--border-subtle)]">
        {arr(block["items"]).map((it, i) => <div key={i} className="flex items-center justify-between gap-4 px-3 py-2 text-xs"><span className="text-[var(--text-muted)]">{str(it["key"])}</span><span className="font-mono text-[var(--text-primary)] text-right">{str(it["value"])}</span></div>)}
      </div>
    );
  }
  if (type === "checklist") {
    const key = str(block["stateKey"], "checklist");
    const saved = (uiState[key] as Record<string, boolean> | undefined) ?? {};
    return (
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] divide-y divide-[var(--border-subtle)]">
        {arr(block["items"]).map((it, i) => {
          const id = str(it["id"], String(i));
          const checked = id in saved ? Boolean(saved[id]) : Boolean(it["checked"]);
          return (
            <button key={id} type="button" onClick={() => onStateChange({ [key]: { ...saved, [id]: !checked } })} className="w-full flex items-start gap-2.5 px-3 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors">
              {checked ? <CheckSquare className="h-3.5 w-3.5 mt-0.5 text-emerald-400 shrink-0" /> : <Square className="h-3.5 w-3.5 mt-0.5 text-[var(--text-muted)] shrink-0" />}
              <div className="min-w-0">
                <div className={`text-xs ${checked ? "line-through text-[var(--text-muted)]" : "text-[var(--text-primary)]"}`}>{str(it["label"])}</div>
                {Boolean(it["detail"]) && <div className="text-[11px] text-[var(--text-muted)] mt-0.5">{str(it["detail"])}</div>}
              </div>
            </button>
          );
        })}
      </div>
    );
  }
  if (type === "options") {
    const key = str(block["stateKey"], "selectedOption");
    const selected = str(uiState[key]);
    return (
      <div className="space-y-2">
        {Boolean(block["prompt"]) && <div className="text-xs font-medium text-[var(--text-secondary)]">{str(block["prompt"])}</div>}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {arr(block["options"]).map((opt, i) => {
            const id = str(opt["id"], String(i));
            const active = selected === id || (!selected && Boolean(opt["recommended"]));
            return (
              <button key={id} type="button" onClick={() => onStateChange({ [key]: id })} className={`rounded-lg border px-3 py-2.5 text-left transition-all ${active ? "border-[var(--text-primary)] bg-[var(--bg-active)]" : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]"}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--text-primary)]">{str(opt["label"])}</span>
                  <div className="flex items-center gap-1.5">
                    {Boolean(opt["recommended"]) && <span className="rounded px-1.5 py-0.5 text-[10px] font-medium bg-emerald-500/15 text-emerald-400">Recommended</span>}
                    {active && <Check className="h-3.5 w-3.5 text-[var(--text-primary)]" />}
                  </div>
                </div>
                {Boolean(opt["description"]) && <div className="mt-1 text-[11.5px] text-[var(--text-secondary)]">{str(opt["description"])}</div>}
              </button>
            );
          })}
        </div>
      </div>
    );
  }
  if (type === "tabs") {
    const key = str(block["stateKey"], "activeTab");
    const tabs = arr(block["tabs"]);
    const activeTab = tabs.find((t) => str(t["id"]) === str(uiState[key], str(tabs[0]?.["id"]))) ?? tabs[0];
    return (
      <div className="space-y-2.5">
        <div className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
          {tabs.map((tab, i) => {
            const id = str(tab["id"], String(i));
            return (
              <button key={id} type="button" onClick={() => onStateChange({ [key]: id })} className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${id === str(activeTab?.["id"]) ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs" : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"}`}>
                {str(tab["label"])}
              </button>
            );
          })}
        </div>
        {activeTab && <div className="space-y-2.5">{arr(activeTab["blocks"]).map((c, i) => <RenderBlock key={i} block={c} uiState={uiState} onStateChange={onStateChange} />)}</div>}
      </div>
    );
  }
  return null;
}

function normalizeSpec(raw: unknown): GenerativeUiSpec | null {
  let obj = raw;
  if (typeof obj === "string") try { obj = JSON.parse(obj); } catch { return null; }
  if (!obj || typeof obj !== "object") return null;
  const r = obj as Record<string, unknown>;
  if (!Array.isArray(r["blocks"])) return null;
  return { title: typeof r["title"] === "string" ? r["title"] : undefined, subtitle: typeof r["subtitle"] === "string" ? r["subtitle"] : undefined, layout: r["layout"] === "grid" ? "grid" : "stack", blocks: r["blocks"] as Array<Record<string, unknown>> };
}

export function GenerativeUI({ spec, html, uiState = {}, onStateChange }: Props) {
  const [localState, setLocalState] = useState<Record<string, unknown>>(uiState);
  const [expandedHtml, setExpandedHtml] = useState(false);
  const normalized = normalizeSpec(spec);
  if (!normalized && !html) return null;
  const merged = { ...uiState, ...localState };
  const handle = (patch: Record<string, unknown>) => { setLocalState((p) => ({ ...p, ...patch })); onStateChange?.(patch); };

  return (
    <div className="space-y-3">
      {normalized && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3">
          {(normalized.title || normalized.subtitle) && (
            <div className="border-b border-[var(--border-subtle)] pb-2.5">
              {normalized.title && <div className="text-[13px] font-semibold text-[var(--text-primary)]">{normalized.title}</div>}
              {normalized.subtitle && <div className="text-xs text-[var(--text-secondary)] mt-0.5">{normalized.subtitle}</div>}
            </div>
          )}
          <div className={normalized.layout === "grid" ? "grid grid-cols-1 md:grid-cols-2 gap-3" : "space-y-3"}>
            {normalized.blocks.map((b, i) => <RenderBlock key={i} block={b} uiState={merged} onStateChange={handle} />)}
          </div>
        </div>
      )}
      {html && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5">
            <span className="text-[11px] font-mono text-[var(--text-muted)]">Sandboxed Preview</span>
            <button type="button" onClick={() => setExpandedHtml((v) => !v)} className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
              {expandedHtml ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />} {expandedHtml ? "Compact" : "Expand"}
            </button>
          </div>
          <iframe title="Fleet Sandboxed Preview" sandbox="allow-scripts" srcDoc={html} className={`w-full border-0 bg-white dark:bg-[#0d0d10] transition-all ${expandedHtml ? "h-[460px]" : "h-[240px]"}`} />
        </div>
      )}
    </div>
  );
}
