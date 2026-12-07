import { useState } from "react";
import { Check, CheckSquare, Maximize2, Minimize2, Search, Square } from "lucide-react";
import type { GenerativeUiSpec } from "../types.ts";

interface Props {
  spec?: GenerativeUiSpec;
  html?: string;
  uiState?: Record<string, unknown>;
  onStateChange?: (patch: Record<string, unknown>) => void;
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : fallback;
}

function asArray<T = Record<string, unknown>>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

function MetricGrid({ items }: { items: Array<Record<string, unknown>> }) {
  const colsClass =
    items.length <= 1
      ? "grid-cols-1"
      : items.length === 2
        ? "grid-cols-1 sm:grid-cols-2"
        : items.length === 3
          ? "grid-cols-1 sm:grid-cols-3"
          : "grid-cols-2 sm:grid-cols-4";
  return (
    <div className={`grid ${colsClass} gap-2`}>
      {items.map((item, idx) => {
        const tone = asString(item["tone"], "neutral");
        const toneClass =
          tone === "good"
            ? "text-emerald-600 dark:text-emerald-400"
            : tone === "warn"
              ? "text-amber-600 dark:text-amber-400"
              : tone === "bad"
                ? "text-rose-600 dark:text-rose-400"
                : "text-[var(--text-primary)]";
        return (
          <div
            key={idx}
            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5"
          >
            <div className="text-[11px] font-medium text-[var(--text-muted)] truncate">
              {asString(item["label"])}
            </div>
            <div className={`mt-1 text-base font-semibold tracking-tight tabular-nums ${toneClass}`}>
              {asString(item["value"])}
            </div>
            {Boolean(item["delta"]) && (
              <div className="mt-0.5 text-[11px] text-[var(--text-secondary)] tabular-nums">
                {asString(item["delta"])}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function SearchableTable({
  columns,
  rows,
  searchable,
}: {
  columns: string[];
  rows: string[][];
  searchable?: boolean;
}) {
  const [query, setQuery] = useState("");
  const filtered = query.trim()
    ? rows.filter((r) => r.some((cell) => cell.toLowerCase().includes(query.trim().toLowerCase())))
    : rows;

  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
      {(searchable || rows.length > 5) && (
        <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5 bg-[var(--bg-elevated)]">
          <Search className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter rows..."
            className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <span className="text-[11px] text-[var(--text-muted)] tabular-nums shrink-0">
            {filtered.length}/{rows.length}
          </span>
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs border-collapse">
          <thead>
            <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60">
              {columns.map((col, idx) => (
                <th key={idx} className="px-3 py-2 font-medium text-[var(--text-secondary)] whitespace-nowrap">
                  {col}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map((row, rIdx) => (
              <tr
                key={rIdx}
                className="border-b last:border-b-0 border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] transition-colors"
              >
                {row.map((cell, cIdx) => (
                  <td key={cIdx} className="px-3 py-2 text-[var(--text-primary)] tabular-nums">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={Math.max(1, columns.length)} className="px-3 py-4 text-center text-[var(--text-muted)]">
                  No matching rows
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function BarChart({ title, items }: { title?: string; items: Array<Record<string, unknown>> }) {
  const numericValues = items.map((i) => (typeof i["value"] === "number" ? i["value"] : Number(i["value"] ?? 0)));
  const maxVal = Math.max(1, ...items.map((i, idx) => (typeof i["max"] === "number" ? i["max"] : numericValues[idx] ?? 0)));

  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2.5">
      {title && <div className="text-xs font-medium text-[var(--text-secondary)]">{title}</div>}
      <div className="space-y-2">
        {items.map((item, idx) => {
          const val = numericValues[idx] ?? 0;
          const pct = Math.max(2, Math.min(100, (val / maxVal) * 100));
          return (
            <div key={idx} className="space-y-1">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--text-primary)]">{asString(item["label"])}</span>
                <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                  {asString(item["display"], String(val))}
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[var(--border-subtle)] overflow-hidden">
                <div className="h-full rounded-full bg-zinc-400 dark:bg-zinc-300 transition-all duration-300" style={{ width: `${pct}%` }} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DiffBlock({ filename, hunks }: { filename: string; hunks: string }) {
  const lines = hunks.split("\n");
  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
      <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[11px] font-mono text-[var(--text-secondary)]">
        {filename}
      </div>
      <pre className="p-2.5 text-[11.5px] leading-relaxed font-mono overflow-x-auto max-h-72">
        {lines.map((line, idx) => {
          const cls = line.startsWith("+") && !line.startsWith("+++")
            ? "bg-emerald-500/10 text-emerald-400 block px-1 -mx-1"
            : line.startsWith("-") && !line.startsWith("---")
              ? "bg-rose-500/10 text-rose-400 block px-1 -mx-1"
              : line.startsWith("@@")
                ? "text-sky-400 block px-1 -mx-1"
                : "text-[var(--text-secondary)] block";
          return (
            <span key={idx} className={cls}>
              {line || " "}
            </span>
          );
        })}
      </pre>
    </div>
  );
}

function RenderBlock({
  block,
  uiState,
  onStateChange,
}: {
  block: Record<string, unknown>;
  uiState: Record<string, unknown>;
  onStateChange: (patch: Record<string, unknown>) => void;
}) {
  const type = asString(block["type"]);

  if (type === "metrics") {
    return <MetricGrid items={asArray(block["items"])} />;
  }

  if (type === "table") {
    const columns = asArray<string>(block["columns"]).map(String);
    const rows = asArray<unknown[]>(block["rows"]).map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? "")) : []));
    return <SearchableTable columns={columns} rows={rows} searchable={Boolean(block["searchable"])} />;
  }

  if (type === "chart") {
    return <BarChart title={asString(block["title"]) || undefined} items={asArray(block["items"])} />;
  }

  if (type === "callout") {
    const tone = asString(block["tone"], "info");
    const borderTone =
      tone === "good"
        ? "border-emerald-500/30 bg-emerald-500/5"
        : tone === "warn"
          ? "border-amber-500/30 bg-amber-500/5"
          : tone === "bad"
            ? "border-rose-500/30 bg-rose-500/5"
            : "border-[var(--border-strong)] bg-[var(--bg-elevated)]";
    return (
      <div className={`rounded-lg border px-3.5 py-2.5 ${borderTone}`}>
        {Boolean(block["title"]) && (
          <div className="text-xs font-semibold text-[var(--text-primary)]">{asString(block["title"])}</div>
        )}
        <div className="mt-0.5 text-xs text-[var(--text-secondary)] whitespace-pre-wrap">{asString(block["body"])}</div>
      </div>
    );
  }

  if (type === "code") {
    return (
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
        {(Boolean(block["title"]) || Boolean(block["language"])) && (
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[11px] font-mono text-[var(--text-muted)]">
            <span>{asString(block["title"], asString(block["language"]))}</span>
            {Boolean(block["language"]) && <span>{asString(block["language"])}</span>}
          </div>
        )}
        <pre className="p-3 text-xs font-mono text-[var(--text-primary)] overflow-x-auto max-h-72">
          {asString(block["code"])}
        </pre>
      </div>
    );
  }

  if (type === "diff") {
    return <DiffBlock filename={asString(block["filename"], "diff")} hunks={asString(block["hunks"])} />;
  }

  if (type === "keyvalue") {
    const items = asArray(block["items"]);
    return (
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] divide-y divide-[var(--border-subtle)]">
        {items.map((item, idx) => (
          <div key={idx} className="flex items-center justify-between gap-4 px-3 py-2 text-xs">
            <span className="text-[var(--text-muted)]">{asString(item["key"])}</span>
            <span className="font-mono text-[var(--text-primary)] text-right">{asString(item["value"])}</span>
          </div>
        ))}
      </div>
    );
  }

  if (type === "checklist") {
    const stateKey = asString(block["stateKey"], "checklist");
    const items = asArray(block["items"]);
    const savedMap = (uiState[stateKey] as Record<string, boolean> | undefined) ?? {};
    return (
      <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] divide-y divide-[var(--border-subtle)]">
        {items.map((item, idx) => {
          const itemId = asString(item["id"], String(idx));
          const checked = itemId in savedMap ? Boolean(savedMap[itemId]) : Boolean(item["checked"]);
          return (
            <button
              key={itemId}
              type="button"
              onClick={() => onStateChange({ [stateKey]: { ...savedMap, [itemId]: !checked } })}
              className="w-full flex items-start gap-2.5 px-3 py-2 text-left hover:bg-[var(--bg-hover)] transition-colors"
            >
              {checked ? (
                <CheckSquare className="h-3.5 w-3.5 mt-0.5 text-emerald-400 shrink-0" />
              ) : (
                <Square className="h-3.5 w-3.5 mt-0.5 text-[var(--text-muted)] shrink-0" />
              )}
              <div className="min-w-0">
                <div className={`text-xs ${checked ? "line-through text-[var(--text-muted)]" : "text-[var(--text-primary)]"}`}>
                  {asString(item["label"])}
                </div>
                {Boolean(item["detail"]) && (
                  <div className="text-[11px] text-[var(--text-muted)] mt-0.5">{asString(item["detail"])}</div>
                )}
              </div>
            </button>
          );
        })}
      </div>
    );
  }

  if (type === "options") {
    const stateKey = asString(block["stateKey"], "selectedOption");
    const options = asArray(block["options"]);
    const selected = asString(uiState[stateKey]);
    return (
      <div className="space-y-2">
        {Boolean(block["prompt"]) && (
          <div className="text-xs font-medium text-[var(--text-secondary)]">{asString(block["prompt"])}</div>
        )}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {options.map((opt, idx) => {
            const optId = asString(opt["id"], String(idx));
            const active = selected === optId || (!selected && Boolean(opt["recommended"]));
            return (
              <button
                key={optId}
                type="button"
                onClick={() => onStateChange({ [stateKey]: optId })}
                className={`rounded-lg border px-3 py-2.5 text-left transition-all ${
                  active
                    ? "border-[var(--text-primary)] bg-[var(--bg-active)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--text-primary)]">{asString(opt["label"])}</span>
                  <div className="flex items-center gap-1.5">
                    {Boolean(opt["recommended"]) && (
                      <span className="rounded px-1.5 py-0.5 text-[10px] font-medium bg-emerald-500/15 text-emerald-400">
                        Recommended
                      </span>
                    )}
                    {active && <Check className="h-3.5 w-3.5 text-[var(--text-primary)]" />}
                  </div>
                </div>
                {Boolean(opt["description"]) && (
                  <div className="mt-1 text-[11.5px] text-[var(--text-secondary)]">{asString(opt["description"])}</div>
                )}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  if (type === "tabs") {
    const stateKey = asString(block["stateKey"], "activeTab");
    const tabs = asArray(block["tabs"]);
    const activeId = asString(uiState[stateKey], asString(tabs[0]?.["id"]));
    const activeTab = tabs.find((t) => asString(t["id"]) === activeId) ?? tabs[0];
    return (
      <div className="space-y-2.5">
        <div className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
          {tabs.map((tab, idx) => {
            const id = asString(tab["id"], String(idx));
            const isActive = id === asString(activeTab?.["id"]);
            return (
              <button
                key={id}
                type="button"
                onClick={() => onStateChange({ [stateKey]: id })}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  isActive
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {asString(tab["label"])}
              </button>
            );
          })}
        </div>
        {activeTab && (
          <div className="space-y-2.5">
            {asArray(activeTab["blocks"]).map((child, idx) => (
              <RenderBlock key={idx} block={child} uiState={uiState} onStateChange={onStateChange} />
            ))}
          </div>
        )}
      </div>
    );
  }

  return null;
}

function normalizeSpec(raw: unknown): GenerativeUiSpec | null {
  let candidate = raw;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== "object") return null;
  const obj = candidate as Record<string, unknown>;
  if (!Array.isArray(obj["blocks"])) return null;
  return {
    title: typeof obj["title"] === "string" ? obj["title"] : undefined,
    subtitle: typeof obj["subtitle"] === "string" ? obj["subtitle"] : undefined,
    layout: obj["layout"] === "grid" ? "grid" : "stack",
    blocks: obj["blocks"] as Array<Record<string, unknown>>,
  };
}

export function GenerativeUI({ spec, html, uiState = {}, onStateChange }: Props) {
  const [localState, setLocalState] = useState<Record<string, unknown>>(uiState);
  const [expandedHtml, setExpandedHtml] = useState(false);

  const normalizedSpec = normalizeSpec(spec);
  const mergedState = { ...uiState, ...localState };
  const handleStateChange = (patch: Record<string, unknown>) => {
    setLocalState((prev) => ({ ...prev, ...patch }));
    onStateChange?.(patch);
  };

  if (!normalizedSpec && !html) return null;

  return (
    <div className="space-y-3">
      {normalizedSpec && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-3">
          {(normalizedSpec.title || normalizedSpec.subtitle) && (
            <div className="border-b border-[var(--border-subtle)] pb-2.5">
              {normalizedSpec.title && <div className="text-[13px] font-semibold text-[var(--text-primary)]">{normalizedSpec.title}</div>}
              {normalizedSpec.subtitle && <div className="text-xs text-[var(--text-secondary)] mt-0.5">{normalizedSpec.subtitle}</div>}
            </div>
          )}
          <div className={normalizedSpec.layout === "grid" ? "grid grid-cols-1 md:grid-cols-2 gap-3" : "space-y-3"}>
            {normalizedSpec.blocks.map((block, idx) => (
              <RenderBlock key={idx} block={block} uiState={mergedState} onStateChange={handleStateChange} />
            ))}
          </div>
        </div>
      )}

      {html && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5">
            <span className="text-[11px] font-mono text-[var(--text-muted)]">Sandboxed Preview</span>
            <button
              type="button"
              onClick={() => setExpandedHtml((v) => !v)}
              className="inline-flex items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {expandedHtml ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
              {expandedHtml ? "Compact" : "Expand"}
            </button>
          </div>
          <iframe
            title="Fleet Sandboxed Preview"
            sandbox="allow-scripts"
            srcDoc={html}
            className={`w-full border-0 bg-white dark:bg-[#0d0d10] transition-all ${expandedHtml ? "h-[460px]" : "h-[240px]"}`}
          />
        </div>
      )}
    </div>
  );
}
