# Generative UI Guide (Loaded On Demand)

Prose and UI coexist. Emit UI only when visual structure (metrics, comparisons, diffs, option selectors, checklists, timelines, interactive HTML prototypes) is clearer than prose.

Call `emit_ui` with either:
1. `spec` (declarative component tree rendered natively with Fleet styling):
   - Root object: `{ title?, subtitle?, layout?: "stack" | "grid", blocks: Block[], actions?: Action[] }`
   - Block types:
     - `{ type: "metrics", items: [{ label, value, delta?, tone?: "neutral"|"good"|"warn"|"bad" }] }`
     - `{ type: "table", columns: string[], rows: string[][], searchable?: boolean }`
     - `{ type: "tabs", stateKey: string, tabs: [{ id, label, blocks: Block[] }] }`
     - `{ type: "checklist", stateKey?: string, items: [{ id, label, checked: boolean, detail? }] }`
     - `{ type: "callout", tone: "info"|"good"|"warn"|"bad", title, body }`
     - `{ type: "code", language?, title?, code }`
     - `{ type: "diff", filename, hunks: string }`
     - `{ type: "keyvalue", items: [{ key, value }] }`
     - `{ type: "options", stateKey: string, prompt?, options: [{ id, label, description?, recommended?: boolean }] }`
     - `{ type: "chart", title?, items: [{ label, value, max?, display? }] }`
2. `html` (sandboxed HTML/SVG/CSS/JS iframe escape hatch for bespoke diagrams or interactive previews; keep self-contained, responsive, and respect dark/light neutral styling).

Client-side interactions (`tabs`, `checklist`, `options`, `table` filter) work instantaneously with zero extra model turns and persist to Card `ui_state`.
