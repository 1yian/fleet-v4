import { useState, type ReactNode } from "react";
import { Check, ChevronDown, Search } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { createLibrary, defineComponent, useStateField, useTriggerAction, type DefinedComponent } from "@openuidev/react-lang";
import { FLEET_OPENUI_GROUPS, FLEET_OPENUI_SCHEMAS } from "../../../src/ui/openuiSpec.ts";

const TONE_TEXT: Record<string, string> = {
  neutral: "text-[var(--text-secondary)]",
  primary: "text-[var(--text-primary)]",
  secondary: "text-[var(--text-secondary)]",
  muted: "text-[var(--text-muted)]",
  info: "text-[var(--info)]",
  good: "text-[var(--ok)]",
  warn: "text-[var(--warn)]",
  bad: "text-[var(--danger)]",
  brand: "text-[var(--brand)]",
};

const TONE_BADGE: Record<string, string> = {
  neutral: "bg-[var(--bg-elevated)] text-[var(--text-secondary)] border-[var(--border-subtle)]",
  info: "bg-[var(--info-soft)] text-[var(--info)] border-transparent",
  good: "bg-[var(--ok-soft)] text-[var(--ok)] border-transparent",
  warn: "bg-[var(--warn-soft)] text-[var(--warn)] border-transparent",
  bad: "bg-[var(--danger-soft)] text-[var(--danger)] border-transparent",
  brand: "bg-[var(--brand-soft)] text-[var(--brand)] border-transparent",
};

const TONE_CALLOUT: Record<string, string> = {
  neutral: "border-[var(--border-strong)] bg-[var(--bg-elevated)]/70",
  info: "border-[var(--info)] bg-[var(--info-soft)]",
  good: "border-[var(--ok)] bg-[var(--ok-soft)]",
  warn: "border-[var(--warn)] bg-[var(--warn-soft)]",
  bad: "border-[var(--danger)] bg-[var(--danger-soft)]",
  brand: "border-[var(--brand)] bg-[var(--brand-soft)]",
};

const CHART_COLORS = ["var(--brand)", "var(--ok)", "var(--info)", "var(--warn)", "var(--danger)", "var(--text-secondary)"];
const TONE_FILL: Record<string, string> = { brand: "var(--brand)", good: "var(--ok)", info: "var(--info)", warn: "var(--warn)", bad: "var(--danger)", neutral: "var(--text-secondary)" };
const TITLE_SIZE: Record<string, string> = { xs: "text-[12.5px]", sm: "text-[13.5px]", md: "text-[15px]", lg: "text-[17px]", xl: "text-[20px]" };
const TEXT_SIZE: Record<string, string> = { xs: "text-[11.5px]", sm: "text-[13px]", md: "text-[14px]", lg: "text-[15.5px]", xl: "text-[17px]" };
const ALIGN_MAP: Record<string, string> = { start: "items-start", center: "items-center", end: "items-end", baseline: "items-baseline", stretch: "items-stretch" };
const JUSTIFY_MAP: Record<string, string> = { start: "justify-start", between: "justify-between", end: "justify-end", center: "justify-center" };

const Col = defineComponent({
  name: "Col",
  ...FLEET_OPENUI_SCHEMAS.Col,
  component: ({ props, renderNode, bindSource }) => (
    <div {...bindSource?.()} className={`flex flex-col min-w-0 ${ALIGN_MAP[props.align ?? "stretch"] ?? "items-stretch"}`} style={{ gap: (props.gap ?? 3) * 4 }}>
      {renderNode(props.children)}
    </div>
  ),
});

const Row = defineComponent({
  name: "Row",
  ...FLEET_OPENUI_SCHEMAS.Row,
  component: ({ props, renderNode, bindSource }) => (
    <div {...bindSource?.()} className={`flex min-w-0 ${props.wrap ? "flex-wrap" : ""} ${ALIGN_MAP[props.align ?? "center"] ?? "items-center"} ${JUSTIFY_MAP[props.justify ?? "start"] ?? "justify-start"}`} style={{ gap: (props.gap ?? 2) * 4 }}>
      {renderNode(props.children)}
    </div>
  ),
});

const Grid = defineComponent({
  name: "Grid",
  ...FLEET_OPENUI_SCHEMAS.Grid,
  component: ({ props, renderNode, bindSource }) => {
    const cols = Math.max(1, Math.min(4, props.cols ?? 2));
    const cls = cols === 1 ? "grid-cols-1" : cols === 2 ? "grid-cols-1 sm:grid-cols-2" : cols === 3 ? "grid-cols-1 sm:grid-cols-3" : "grid-cols-2 sm:grid-cols-4";
    return (
      <div {...bindSource?.()} className={`grid min-w-0 ${cls}`} style={{ gap: (props.gap ?? 3) * 4 }}>
        {renderNode(props.children)}
      </div>
    );
  },
});

const Card = defineComponent({
  name: "Card",
  ...FLEET_OPENUI_SCHEMAS.Card,
  component: ({ props, renderNode, bindSource }) => (
    <section {...bindSource?.()} data-section={props.title} className="min-w-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 space-y-2.5">
      {(props.title || props.subtitle) && (
        <div className="border-b border-[var(--border-hairline)] pb-2">
          {props.title && <h4 className={`text-[13.5px] font-semibold tracking-tight ${props.tone ? (TONE_TEXT[props.tone] ?? "text-[var(--text-primary)]") : "text-[var(--text-primary)]"}`}>{props.title}</h4>}
          {props.subtitle && <p className="mt-0.5 text-[12px] text-[var(--text-secondary)]">{props.subtitle}</p>}
        </div>
      )}
      <div className="space-y-2.5 min-w-0">{renderNode(props.children)}</div>
    </section>
  ),
});

const Box = defineComponent({
  name: "Box",
  ...FLEET_OPENUI_SCHEMAS.Box,
  component: ({ props, renderNode, bindSource }) => {
    const bg = props.surface === "elevated" ? "bg-[var(--bg-elevated)]" : props.surface === "surface" ? "bg-[var(--bg-surface)]" : props.surface === "soft" ? "bg-[var(--bg-inset)]" : "";
    return (
      <div {...bindSource?.()} className={`min-w-0 rounded-lg ${bg} ${props.border ? "border border-[var(--border-subtle)]" : ""}`} style={{ padding: props.padding !== undefined ? props.padding * 4 : undefined }}>
        {renderNode(props.children)}
      </div>
    );
  },
});

const Divider = defineComponent({
  name: "Divider",
  ...FLEET_OPENUI_SCHEMAS.Divider,
  component: ({ props, bindSource }) => (
    <div {...bindSource?.()} className="flex items-center gap-2 py-0.5">
      <div className="h-px flex-1 bg-[var(--border-hairline)]" />
      {props.label && <span className="text-[11px] font-medium text-[var(--text-muted)] uppercase tracking-wider">{props.label}</span>}
      {props.label && <div className="h-px flex-1 bg-[var(--border-hairline)]" />}
    </div>
  ),
});

const TabItem = defineComponent({
  name: "TabItem",
  ...FLEET_OPENUI_SCHEMAS.TabItem,
  component: ({ props, renderNode, bindSource }) => <div {...bindSource?.()} className="space-y-2.5 min-w-0">{renderNode(props.children)}</div>,
});

const Tabs = defineComponent({
  name: "Tabs",
  ...FLEET_OPENUI_SCHEMAS.Tabs,
  component: ({ props, renderNode, bindSource }) => {
    const items = (Array.isArray(props.items) ? props.items : []) as Array<{ props?: { id?: string; label?: string; children?: unknown } }>;
    const firstId = items[0]?.props?.id ?? "0";
    const [active, setActive] = useState(props.defaultTab ?? firstId);
    const current = items.find((it, i) => (it?.props?.id ?? String(i)) === active) ?? items[0];
    return (
      <div {...bindSource?.()} className="space-y-2.5 min-w-0">
        <div role="tablist" className="inline-flex flex-wrap gap-1 rounded-lg bg-[var(--bg-elevated)] p-1 border border-[var(--border-hairline)]">
          {items.map((it, i) => {
            const id = it?.props?.id ?? String(i), label = it?.props?.label ?? `Tab ${i + 1}`, selected = id === (current?.props?.id ?? String(items.indexOf(current!)));
            return (
              <button key={id} role="tab" type="button" aria-selected={selected} onClick={() => setActive(id)} className={`rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer ${selected ? "bg-[var(--bg-segment-thumb)] text-[var(--text-primary)] shadow-xs" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}>
                {label}
              </button>
            );
          })}
        </div>
        {current && <div role="tabpanel" className="min-w-0">{renderNode(current)}</div>}
      </div>
    );
  },
});

const AccordionItem = defineComponent({
  name: "AccordionItem",
  ...FLEET_OPENUI_SCHEMAS.AccordionItem,
  component: ({ props, renderNode, bindSource }) => {
    const [open, setOpen] = useState(Boolean(props.defaultOpen));
    return (
      <div {...bindSource?.()} data-section={props.title} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
        <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-left hover:bg-[var(--bg-hover)] cursor-pointer">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--text-primary)]">{props.title}</div>
            {props.subtitle && <div className="text-[11.5px] text-[var(--text-muted)]">{props.subtitle}</div>}
          </div>
          <ChevronDown className={`h-4 w-4 text-[var(--text-muted)] transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
        {open && <div className="border-t border-[var(--border-hairline)] px-3.5 py-3 space-y-2 min-w-0">{renderNode(props.children)}</div>}
      </div>
    );
  },
});

const Accordion = defineComponent({
  name: "Accordion",
  ...FLEET_OPENUI_SCHEMAS.Accordion,
  component: ({ props, renderNode, bindSource }) => <div {...bindSource?.()} className="space-y-2 min-w-0">{renderNode(props.items)}</div>,
});

const Title = defineComponent({
  name: "Title",
  ...FLEET_OPENUI_SCHEMAS.Title,
  component: ({ props, bindSource }) => <h3 {...bindSource?.()} className={`font-semibold tracking-tight text-[var(--text-primary)] [overflow-wrap:anywhere] ${TITLE_SIZE[props.size ?? "md"] ?? TITLE_SIZE.md}`}>{props.text}</h3>,
});

const Text = defineComponent({
  name: "Text",
  ...FLEET_OPENUI_SCHEMAS.Text,
  component: ({ props, bindSource }) => {
    const weight = props.weight === "semibold" ? "font-semibold" : props.weight === "medium" ? "font-medium" : "font-normal";
    return <p {...bindSource?.()} className={`leading-relaxed [overflow-wrap:anywhere] ${TEXT_SIZE[props.size ?? "sm"] ?? TEXT_SIZE.sm} ${TONE_TEXT[props.tone ?? "primary"] ?? TONE_TEXT.primary} ${weight}`}>{props.text}</p>;
  },
});

const Caption = defineComponent({
  name: "Caption",
  ...FLEET_OPENUI_SCHEMAS.Caption,
  component: ({ props, bindSource }) => <div {...bindSource?.()} className="text-[11.5px] font-medium text-[var(--text-muted)]">{props.text}</div>,
});

const Badge = defineComponent({
  name: "Badge",
  ...FLEET_OPENUI_SCHEMAS.Badge,
  component: ({ props, bindSource }) => (
    <span {...bindSource?.()} className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11.5px] font-medium whitespace-nowrap ${TONE_BADGE[props.tone ?? "neutral"] ?? TONE_BADGE.neutral}`}>
      {props.label}
    </span>
  ),
});

const Callout = defineComponent({
  name: "Callout",
  ...FLEET_OPENUI_SCHEMAS.Callout,
  component: ({ props, bindSource }) => (
    <div {...bindSource?.()} data-section={props.title} className={`rounded-xl border-l-2 px-3.5 py-2.5 ${TONE_CALLOUT[props.tone ?? "brand"] ?? TONE_CALLOUT.brand}`}>
      <div className={`text-[13px] font-semibold ${TONE_TEXT[props.tone ?? "brand"] ?? "text-[var(--text-primary)]"}`}>{props.title}</div>
      {props.body && <p className="mt-1 text-[13px] text-[var(--text-secondary)] leading-relaxed">{props.body}</p>}
    </div>
  ),
});

const Markdown = defineComponent({
  name: "Markdown",
  ...FLEET_OPENUI_SCHEMAS.Markdown,
  component: ({ props, bindSource }) => (
    <div {...bindSource?.()} className="prose-sm text-[13.5px] text-[var(--text-primary)] leading-relaxed space-y-2 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_code]:font-mono [&_code]:text-[12px] [&_code]:bg-[var(--bg-elevated)] [&_code]:px-1 [&_code]:rounded">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{props.content}</ReactMarkdown>
    </div>
  ),
});

const ListItem = defineComponent({
  name: "ListItem",
  ...FLEET_OPENUI_SCHEMAS.ListItem,
  component: ({ props, bindSource }) => (
    <li {...bindSource?.()} className="flex items-start justify-between gap-3 py-1.5 border-b last:border-b-0 border-[var(--border-hairline)]">
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-[var(--text-primary)]">{props.title}</div>
        {props.detail && <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">{props.detail}</div>}
      </div>
      {props.badge && <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium ${TONE_BADGE[props.tone ?? "neutral"] ?? TONE_BADGE.neutral}`}>{props.badge}</span>}
    </li>
  ),
});

const List = defineComponent({
  name: "List",
  ...FLEET_OPENUI_SCHEMAS.List,
  component: ({ props, renderNode, bindSource }) => {
    const Tag = props.ordered ? "ol" : "ul";
    return <Tag {...bindSource?.()} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 divide-y divide-[var(--border-hairline)]">{renderNode(props.items)}</Tag>;
  },
});

const Metric = defineComponent({
  name: "Metric",
  ...FLEET_OPENUI_SCHEMAS.Metric,
  component: ({ props, bindSource }) => (
    <div {...bindSource?.()} data-section={props.label} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5 min-w-0">
      <div className="text-[11px] font-medium text-[var(--text-muted)] truncate">{props.label}</div>
      <div className={`mt-1 text-[17px] font-semibold tracking-tight tabular-nums ${TONE_TEXT[props.tone ?? "primary"] ?? "text-[var(--text-primary)]"}`}>{String(props.value)}</div>
      {props.delta && <div className="mt-0.5 text-[11px] text-[var(--text-secondary)] tabular-nums">{props.delta}</div>}
    </div>
  ),
});

const Metrics = defineComponent({
  name: "Metrics",
  ...FLEET_OPENUI_SCHEMAS.Metrics,
  component: ({ props, renderNode, bindSource }) => {
    const n = Array.isArray(props.items) ? props.items.length : 1;
    const cols = props.cols ?? Math.min(4, Math.max(1, n));
    const cls = cols <= 1 ? "grid-cols-1" : cols === 2 ? "grid-cols-1 sm:grid-cols-2" : cols === 3 ? "grid-cols-1 sm:grid-cols-3" : "grid-cols-2 sm:grid-cols-4";
    return <div {...bindSource?.()} className={`grid gap-2 ${cls}`}>{renderNode(props.items)}</div>;
  },
});

function SearchableTableView({ columns, rows, searchable, caption }: { columns: string[]; rows: Array<Array<string | number>>; searchable?: boolean; caption?: string }) {
  const [query, setQuery] = useState(""), q = query.trim().toLowerCase();
  const filtered = q ? rows.filter((r) => r.some((c) => String(c).toLowerCase().includes(q))) : rows;
  return (
    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
      {(searchable || rows.length > 6 || caption) && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-1.5 bg-[var(--bg-elevated)]">
          {caption ? <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">{caption}</span> : <Search className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />}
          {(searchable || rows.length > 6) && (
            <div className="flex items-center gap-1.5 flex-1 max-w-xs ml-auto">
              {caption && <Search className="h-3.5 w-3.5 text-[var(--text-muted)] shrink-0" />}
              <input aria-label="Filter rows" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter rows..." className="w-full bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none" />
              <span className="text-[11px] text-[var(--text-muted)] tabular-nums shrink-0">{filtered.length}/{rows.length}</span>
            </div>
          )}
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs border-collapse">
          <thead><tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50">{columns.map((c, i) => <th key={i} className="px-3 py-2 font-medium text-[var(--text-secondary)] whitespace-nowrap">{c}</th>)}</tr></thead>
          <tbody>
            {filtered.map((row, r) => <tr key={r} className="border-b last:border-b-0 border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] transition-colors">{row.map((cell, c) => <td key={c} className="px-3 py-2 text-[var(--text-primary)] tabular-nums">{String(cell)}</td>)}</tr>)}
            {filtered.length === 0 && <tr><td colSpan={Math.max(1, columns.length)} className="px-3 py-4 text-center text-[var(--text-muted)]">No matching rows</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const Table = defineComponent({
  name: "Table",
  ...FLEET_OPENUI_SCHEMAS.Table,
  component: ({ props, bindSource }) => <div {...bindSource?.()} data-section={props.caption ?? "Comparison Table"}><SearchableTableView columns={props.columns} rows={props.rows} searchable={props.searchable} caption={props.caption} /></div>,
});

const Chart = defineComponent({
  name: "Chart",
  ...FLEET_OPENUI_SCHEMAS.Chart,
  component: ({ props, bindSource }) => {
    const items = props.items ?? [];
    const maxVal = Math.max(1, ...items.map((it) => it.max ?? it.value));
    if (props.kind === "horizontal") {
      return (
        <div {...bindSource?.()} data-section={props.title ?? "Chart"} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2.5">
          {props.title && <div className="text-xs font-medium text-[var(--text-secondary)]">{props.title}</div>}
          <div className="space-y-2">
            {items.map((it, i) => (
              <div key={i} className="space-y-1">
                <div className="flex items-center justify-between text-xs"><span className="text-[var(--text-primary)]">{it.label}</span><span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">{it.display ?? String(it.value)}</span></div>
                <div className="h-1.5 w-full rounded-full bg-[var(--border-subtle)] overflow-hidden"><div className="h-full rounded-full transition-all duration-300" style={{ width: `${Math.max(2, Math.min(100, (it.value / maxVal) * 100))}%`, background: it.tone ? (TONE_FILL[it.tone] ?? CHART_COLORS[0]) : CHART_COLORS[i % CHART_COLORS.length] }} /></div>
              </div>
            ))}
          </div>
        </div>
      );
    }
    if (props.kind === "donut") {
      const total = Math.max(1, items.reduce((sum, it) => sum + Math.max(0, it.value), 0));
      let offset = 0;
      const r = 36, c = 2 * Math.PI * r;
      return (
        <div {...bindSource?.()} data-section={props.title ?? "Chart"} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2">
          {props.title && <div className="text-xs font-medium text-[var(--text-secondary)]">{props.title}</div>}
          <div className="flex flex-wrap items-center gap-4">
            <svg width="104" height="104" viewBox="0 0 100 100" className="shrink-0">
              {items.map((it, i) => {
                const frac = Math.max(0, it.value) / total, dash = frac * c, cur = offset;
                offset += dash;
                return <circle key={i} cx="50" cy="50" r={r} fill="none" stroke={it.tone ? (TONE_FILL[it.tone] ?? CHART_COLORS[i % CHART_COLORS.length]) : CHART_COLORS[i % CHART_COLORS.length]} strokeWidth="14" strokeDasharray={`${dash} ${c}`} strokeDashoffset={-cur} transform="rotate(-90 50 50)" />;
              })}
            </svg>
            <div className="space-y-1.5 min-w-0 flex-1">
              {items.map((it, i) => (
                <div key={i} className="flex items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 min-w-0"><span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ background: it.tone ? (TONE_FILL[it.tone] ?? CHART_COLORS[i % CHART_COLORS.length]) : CHART_COLORS[i % CHART_COLORS.length] }} /><span className="truncate text-[var(--text-primary)]">{it.label}</span></span>
                  <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">{it.display ?? String(it.value)}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      );
    }
    const w = 360, h = 130, pad = 20, innerW = w - pad * 2, innerH = h - pad * 2;
    const step = items.length > 1 ? innerW / (items.length - 1) : innerW;
    const pts = items.map((it, i) => ({ x: pad + (items.length > 1 ? i * step : innerW / 2), y: pad + innerH - (Math.max(0, it.value) / maxVal) * innerH, it }));
    const path = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    return (
      <div {...bindSource?.()} data-section={props.title ?? "Chart"} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 space-y-2">
        {props.title && <div className="text-xs font-medium text-[var(--text-secondary)]">{props.title}</div>}
        <svg viewBox={`0 0 ${w} ${h + 18}`} className="w-full h-auto">
          {props.kind === "bar" ? pts.map((p, i) => {
            const bw = Math.min(34, Math.max(12, innerW / Math.max(1, items.length) - 8));
            const bh = Math.max(2, pad + innerH - p.y);
            return <g key={i}><rect x={p.x - bw / 2} y={p.y} width={bw} height={bh} rx="4" fill={p.it.tone ? (TONE_FILL[p.it.tone] ?? CHART_COLORS[0]) : CHART_COLORS[i % CHART_COLORS.length]} /><text x={p.x} y={h + 10} textAnchor="middle" fill="var(--text-muted)" fontSize="10">{p.it.label.slice(0, 10)}</text></g>;
          }) : (
            <>
              {props.kind === "area" && pts.length > 1 && <path d={`${path} L${pts.at(-1)!.x},${pad + innerH} L${pts[0]!.x},${pad + innerH} Z`} fill="var(--brand-soft)" />}
              <path d={path} fill="none" stroke="var(--brand)" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" />
              {pts.map((p, i) => <g key={i}><circle cx={p.x} cy={p.y} r="3.5" fill="var(--brand)" /><text x={p.x} y={h + 10} textAnchor="middle" fill="var(--text-muted)" fontSize="10">{p.it.label.slice(0, 10)}</text></g>)}
            </>
          )}
        </svg>
      </div>
    );
  },
});

const Code = defineComponent({
  name: "Code",
  ...FLEET_OPENUI_SCHEMAS.Code,
  component: ({ props, bindSource }) => (
    <div {...bindSource?.()} data-section={props.title ?? "Code"} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
      {(props.title || props.language) && <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[11px] font-mono text-[var(--text-muted)]"><span>{props.title ?? props.language}</span>{props.language && <span>{props.language}</span>}</div>}
      <pre className="p-3 text-xs font-mono text-[var(--text-primary)] overflow-x-auto max-h-72">{props.code}</pre>
    </div>
  ),
});

const Diff = defineComponent({
  name: "Diff",
  ...FLEET_OPENUI_SCHEMAS.Diff,
  component: ({ props, bindSource }) => (
    <div {...bindSource?.()} data-section={props.filename ?? "Diff"} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
      <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[11px] font-mono text-[var(--text-secondary)]">{props.filename ?? "diff"}</div>
      <pre className="p-2.5 text-[11.5px] leading-relaxed font-mono overflow-x-auto max-h-72">
        {props.hunks.split("\n").map((l, i) => <span key={i} className={l.startsWith("+") && !l.startsWith("+++") ? "bg-[var(--ok-soft)] text-[var(--ok)] block px-1 -mx-1" : l.startsWith("-") && !l.startsWith("---") ? "bg-[var(--danger-soft)] text-[var(--danger)] block px-1 -mx-1" : l.startsWith("@@") ? "text-[var(--info)] block px-1 -mx-1" : "text-[var(--text-secondary)] block"}>{l || " "}</span>)}
      </pre>
    </div>
  ),
});

const TimelineItem = defineComponent({
  name: "TimelineItem",
  ...FLEET_OPENUI_SCHEMAS.TimelineItem,
  component: ({ props, bindSource }) => {
    const dot = props.status === "done" ? "bg-[var(--ok)]" : props.status === "active" ? "bg-[var(--brand)]" : props.status === "blocked" ? "bg-[var(--danger)]" : "bg-[var(--border-strong)]";
    return (
      <li {...bindSource?.()} data-section={props.title} className="relative pl-5 pb-3 last:pb-0">
        <span className={`absolute left-0 top-1.5 h-2.5 w-2.5 rounded-full ${dot}`} />
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[13px] font-medium text-[var(--text-primary)]">{props.title}</span>
          {props.meta && <span className="text-[11px] font-mono text-[var(--text-muted)] shrink-0">{props.meta}</span>}
        </div>
        {props.detail && <p className="mt-0.5 text-[12px] text-[var(--text-secondary)]">{props.detail}</p>}
      </li>
    );
  },
});

const Timeline = defineComponent({
  name: "Timeline",
  ...FLEET_OPENUI_SCHEMAS.Timeline,
  component: ({ props, renderNode, bindSource }) => (
    <ol {...bindSource?.()} className="relative before:absolute before:left-[4.5px] before:top-2 before:bottom-2 before:w-px before:bg-[var(--border-subtle)] space-y-0.5">
      {renderNode(props.items)}
    </ol>
  ),
});

const Image = defineComponent({
  name: "Image",
  ...FLEET_OPENUI_SCHEMAS.Image,
  component: ({ props, bindSource }) => {
    const aspect = props.aspect === "16:9" ? "aspect-video" : props.aspect === "4:3" ? "aspect-[4/3]" : props.aspect === "1:1" ? "aspect-square" : "";
    return (
      <figure {...bindSource?.()} data-section={props.caption ?? props.alt} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
        <img src={props.src} alt={props.alt} className={`w-full object-cover ${aspect}`} />
        {props.caption && <figcaption className="px-3 py-1.5 text-[11.5px] text-[var(--text-muted)] border-t border-[var(--border-hairline)]">{props.caption}</figcaption>}
      </figure>
    );
  },
});

const Video = defineComponent({
  name: "Video",
  ...FLEET_OPENUI_SCHEMAS.Video,
  component: ({ props, bindSource }) => (
    <figure {...bindSource?.()} data-section={props.caption ?? "Video"} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden">
      <video
        src={props.src}
        poster={props.poster}
        controls
        playsInline
        preload="metadata"
        muted={props.muted}
        loop={props.loop}
        className="block w-full h-auto max-w-full bg-black"
      />
      {props.caption && <figcaption className="px-3 py-1.5 text-[11.5px] text-[var(--text-muted)] border-t border-[var(--border-hairline)]">{props.caption}</figcaption>}
    </figure>
  ),
});

const Svg = defineComponent({
  name: "Svg",
  ...FLEET_OPENUI_SCHEMAS.Svg,
  component: ({ props, bindSource }) => {
    const safe = /<script|on[a-z]+\s*=/iu.test(props.markup) ? "" : props.markup;
    return (
      <figure {...bindSource?.()} data-section={props.caption ?? "Diagram"} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 overflow-hidden">
        {safe ? <div className="w-full overflow-x-auto [&_svg]:w-full [&_svg]:h-auto" style={{ maxHeight: props.height ?? 420 }} dangerouslySetInnerHTML={{ __html: safe }} /> : <div className="text-xs text-[var(--danger)]">Blocked unsafe SVG markup</div>}
        {props.caption && <figcaption className="mt-2 text-[11.5px] text-[var(--text-muted)] text-center">{props.caption}</figcaption>}
      </figure>
    );
  },
});

const OptionGroup = defineComponent({
  name: "OptionGroup",
  ...FLEET_OPENUI_SCHEMAS.OptionGroup,
  component: ({ props, bindSource }) => {
    const field = useStateField("option", props.value);
    const cols = props.cols === 1 ? "grid-cols-1" : props.cols === 3 ? "grid-cols-1 sm:grid-cols-3" : "grid-cols-1 sm:grid-cols-2";
    const selected = typeof field.value === "string" ? field.value : "";
    return (
      <div {...bindSource?.()} data-section={props.prompt ?? "Options"} className="space-y-2">
        {props.prompt && <div className="text-xs font-medium text-[var(--text-secondary)]">{props.prompt}</div>}
        <div className={`grid ${cols} gap-2`}>
          {props.options.map((opt) => {
            const active = selected === opt.id || (!selected && Boolean(opt.recommended));
            return (
              <button key={opt.id} type="button" onClick={() => field.setValue(opt.id)} className={`rounded-xl border px-3 py-2.5 text-left transition-all cursor-pointer ${active ? "border-[var(--brand)] bg-[var(--brand-soft)]" : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] hover:border-[var(--border-strong)]"}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[var(--text-primary)]">{opt.label}</span>
                  <div className="flex items-center gap-1.5">
                    {opt.badge && <span className="rounded px-1.5 py-0.5 text-[10px] font-medium bg-[var(--bg-surface)] text-[var(--text-secondary)]">{opt.badge}</span>}
                    {opt.recommended && <span className="rounded px-1.5 py-0.5 text-[10px] font-medium bg-[var(--ok-soft)] text-[var(--ok)]">Recommended</span>}
                    {active && <Check className="h-3.5 w-3.5 text-[var(--brand)]" />}
                  </div>
                </div>
                {opt.description && <div className="mt-1 text-[11.5px] text-[var(--text-secondary)]">{opt.description}</div>}
              </button>
            );
          })}
        </div>
      </div>
    );
  },
});

const SegmentedControl = defineComponent({
  name: "SegmentedControl",
  ...FLEET_OPENUI_SCHEMAS.SegmentedControl,
  component: ({ props, bindSource }) => {
    const field = useStateField("segment", props.value);
    const val = typeof field.value === "string" ? field.value : props.options[0] ?? "";
    return (
      <div {...bindSource?.()} className="flex flex-wrap items-center justify-between gap-2">
        {props.label && <span className="text-xs font-medium text-[var(--text-secondary)]">{props.label}</span>}
        <div className="inline-flex rounded-lg bg-[var(--bg-elevated)] p-0.5 border border-[var(--border-hairline)]">
          {props.options.map((opt) => (
            <button key={opt} type="button" onClick={() => field.setValue(opt)} className={`rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer ${val === opt ? "bg-[var(--bg-segment-thumb)] text-[var(--text-primary)] shadow-xs" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}>
              {opt}
            </button>
          ))}
        </div>
      </div>
    );
  },
});

const Checkbox = defineComponent({
  name: "Checkbox",
  ...FLEET_OPENUI_SCHEMAS.Checkbox,
  component: ({ props, bindSource }) => {
    const field = useStateField("checkbox", props.checked);
    const checked = Boolean(field.value);
    return (
      <label {...bindSource?.()} className="flex items-start gap-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2 cursor-pointer hover:border-[var(--border-strong)]">
        <input type="checkbox" checked={checked} onChange={(e) => field.setValue(e.target.checked)} className="mt-0.5 accent-[var(--brand)]" />
        <span className="min-w-0">
          <span className="block text-[12.5px] font-medium text-[var(--text-primary)]">{props.label}</span>
          {props.description && <span className="block text-[11.5px] text-[var(--text-secondary)]">{props.description}</span>}
        </span>
      </label>
    );
  },
});

const Slider = defineComponent({
  name: "Slider",
  ...FLEET_OPENUI_SCHEMAS.Slider,
  component: ({ props, bindSource }) => {
    const field = useStateField("slider", props.value);
    const val = typeof field.value === "number" ? field.value : props.min;
    return (
      <div {...bindSource?.()} className="space-y-1">
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium text-[var(--text-secondary)]">{props.label ?? "Value"}</span>
          <span className="font-mono text-[var(--text-primary)] tabular-nums">{val}{props.unit ? ` ${props.unit}` : ""}</span>
        </div>
        <input type="range" min={props.min} max={props.max} step={props.step ?? 1} value={val} onChange={(e) => field.setValue(Number(e.target.value))} className="w-full accent-[var(--brand)] cursor-pointer" />
      </div>
    );
  },
});

const Select = defineComponent({
  name: "Select",
  ...FLEET_OPENUI_SCHEMAS.Select,
  component: ({ props, bindSource }) => {
    const field = useStateField("select", props.value);
    const val = typeof field.value === "string" ? field.value : props.options[0] ?? "";
    return (
      <label {...bindSource?.()} className="flex flex-col gap-1 text-xs">
        {props.label && <span className="font-medium text-[var(--text-secondary)]">{props.label}</span>}
        <select value={val} onChange={(e) => field.setValue(e.target.value)} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] focus:outline-none focus:border-[var(--border-strong)]">
          {props.options.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
        </select>
      </label>
    );
  },
});

const TextInput = defineComponent({
  name: "TextInput",
  ...FLEET_OPENUI_SCHEMAS.TextInput,
  component: ({ props, bindSource }) => {
    const field = useStateField("text", props.value);
    const val = typeof field.value === "string" ? field.value : "";
    return (
      <label {...bindSource?.()} className="flex flex-col gap-1 text-xs">
        {props.label && <span className="font-medium text-[var(--text-secondary)]">{props.label}</span>}
        <input type="text" value={val} placeholder={props.placeholder} onChange={(e) => field.setValue(e.target.value)} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--border-strong)]" />
      </label>
    );
  },
});

const Button = defineComponent({
  name: "Button",
  ...FLEET_OPENUI_SCHEMAS.Button,
  component: ({ props, bindSource }) => {
    const trigger = useTriggerAction();
    const cls = props.variant === "primary"
      ? "bg-[var(--accent-bg)] text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]"
      : props.variant === "danger"
        ? "border border-[var(--border-strong)] text-[var(--danger)] hover:bg-[var(--danger-soft)]"
        : props.variant === "ghost"
          ? "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          : "border border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]";
    const pad = props.size === "xs" ? "px-2 py-1 text-[11.5px]" : props.size === "md" ? "px-3.5 py-2 text-[13px]" : "px-3 py-1.5 text-[12.5px]";
    return (
      <button {...bindSource?.()} type="button" onClick={() => void trigger(props.label, undefined, props.action)} className={`inline-flex items-center justify-center rounded-lg font-medium transition-colors cursor-pointer ${cls} ${pad}`}>
        {props.label}
      </button>
    );
  },
});

const fleetComponents: DefinedComponent[] = [
  Col, Row, Grid, Card, Box, Divider, Tabs, TabItem, Accordion, AccordionItem,
  Title, Text, Caption, Badge, Callout, Markdown, List, ListItem,
  Metrics, Metric, Table, Chart, Code, Diff, Timeline, TimelineItem, Image, Video, Svg,
  OptionGroup, SegmentedControl, Checkbox, Slider, Select, TextInput, Button,
] as unknown as DefinedComponent[];

export const fleetOpenUiLibrary = createLibrary({
  components: fleetComponents,
  componentGroups: FLEET_OPENUI_GROUPS,
  root: "Col",
});

export type OpenUiChildRenderer = (node: unknown) => ReactNode;
