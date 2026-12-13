import { generateFleetOpenUiPrompt } from "./openuiSpec.ts";

export const UI_GUIDE_TOPICS = ["openui", "canvas", "ui-sdk", "plan", "comparison", "merge-review", "diagram"] as const;
export type UiGuideTopic = (typeof UI_GUIDE_TOPICS)[number];

const INDEX_GUIDE = `# Fleet Visual UI & Canvas Guide

Make captain-facing cards, plans, proposals, comparisons, and merge reviews **primarily visual**.
When you attach OpenUI or an Interactive Canvas to a card, **that visual IS the entire card body** - do not write a prose wall in \`--summary\` / \`--recommendation\` / \`--consequences\` and bolt a widget underneath. Put the whole review (screenshots, diagrams, metrics, tradeoffs, risks, recommendation callout, interactive controls) directly in the visual surface.

The entire UI supports opt-in annotation via the **Annotate** toggle at the top of the card (off by default): when switched on, the captain can click any block, screenshot, row, or diagram node - or highlight any text - to stack multiple numbered annotations and send them directly to the visual's author (First Mate on mate-authored plans, or the worker directly on worker-authored prototypes) to iterate in place while keeping their interactive selections (\`uiState\`) intact.

1. **OpenUI (\`--openui\`)** - Declarative, reactive native Fleet components.
   Use for: clean visual plan cards, screenshot galleries, metrics, comparison tables, charts, diffs, timelines, checklists, and interactive option/scope pickers with \`$variables\`.
2. **Interactive Canvas (\`--tsx\`, \`--html\`, or \`--file\`)** - File-backed versioned (\`v1\`, \`v2\`, ...) sandboxed TSX/HTML pages with Fleet theme tokens and pre-bundled \`react\`, \`lucide-react\`, \`@ui-sdk/core\`, and \`@ui-sdk/react\`.
   Use for: rich plans, scratchpads, pan/zoom architecture diagrams, interactive prototypes, side-by-side mockups, drag-to-reorder roadmaps, resizable before/after comparisons, and bespoke visual reviews.

## Commands

- Create a persistent visual Plan / Decision Card and put it in front of the captain (\`--summary\` is optional when a visual is attached - omit it or keep it to a 1-line plain-text fallback):
  \`fleet card create --title "..." [--project <id>] --openui '...' [--actions '[...]'] --ask\`
  \`fleet card create --title "..." [--project <id>] --tsx '...' | --file <path> [--actions '[...]'] --ask\`
  In First Mate's reply, write \`[[card:<id>]]\` on its own line to render that card inline at that spot; omit it to keep the card above your reply.
- Revise a card's visual / Canvas in place (\`v1\` -> \`v2\` live reload, preserves captain \`uiState\` selections):
  \`fleet card update <card_id> --openui '<openui-lang>'\`
  \`fleet card update <card_id> --tsx '<tsx>' | --html '<html>' | --file <path> [--title "..."] [--summary "..."]\`
- Surface an existing card to the captain's Inbox (preserving a worker's visual/author when not replaced):
  \`fleet card ask <card_id> [--openui '...' | --file <path>] [--actions '[...]']\`
- Promote an approved Plan Card to a worker on the same card ID (locks the approved visual + \`uiState\` onto the card):
  \`fleet card dispatch <card_id> --project <id> [--mate <lane>] --body "## Spec\\n..."\`
- Inline read-only chat visual (no card, one-off only - never use for plans or ideas):
  \`fleet ui --openui '<openui-lang>'\`
- Worker visual attachment / prototype handoff:
  \`fleet-worker ui --openui '...' | --tsx '...' | --html '...' | --file <path>\`
  \`fleet-worker report --status needs-decision --summary "..." --file <path> --actions '[...]'\`

## Decision button & density hygiene

- Keep \`--actions\` to 2-3 short buttons (2-4 words each, e.g. \`"Build this"\`, \`"Park"\`, \`"Drop"\`, or \`"Approve"\`, \`"Decline"\`) and mark the recommended action \`"style": "primary", "isDefault": true\`.
- Never add a "Revise / Annotate" button to \`--actions\` - Fleet automatically adds **Send N annotations to First Mate** (or **to worker**) as soon as the captain pins feedback, keeping the card open in place.
- Persist interactive choices via OpenUI \`$variables\` or \`window.fleetCanvas?.setState({ ... })\` so captain picks survive \`v1 -> v2\` revisions and carry straight into \`fleet card dispatch\`.
- Keep layouts scannable and tight: use \`Tabs\` or \`Accordion\` (\`@ui-sdk/react/tabs\`, \`@ui-sdk/react/accordion\`) to organize secondary details instead of tall stacked walls.

## Playbooks (load on demand before authoring)

Run \`fleet ui guide <topic>\` (or \`fleet-worker ui guide <topic>\`):
- \`openui\`       - Complete OpenUI Lang syntax, Fleet's component catalog, \`$variables\`, and worked examples
- \`canvas\`       - TSX & HTML Canvas runtime, Fleet CSS tokens, \`window.fleetCanvas\`, revisions, and layout rules
- \`ui-sdk\`       - \`@ui-sdk/core\` & \`@ui-sdk/react\` behaviors (\`createReorder\`, \`createViewport\`, \`createResize\`, \`createSelection\`, \`createPopup\`)
- \`plan\`         - Architecture / product plan scratchpad playbook + worked TSX example
- \`comparison\`   - Options & tradeoff comparison playbook
- \`merge-review\` - PR / merge decision review playbook (diff, screenshots, risks, checklist)
- \`diagram\`      - Hand-authored inline SVG & pan/zoom architecture diagram playbook`;

const CANVAS_GUIDE = `# Fleet Interactive Canvas Guide (.tsx and .html)

Canvases are stored as versioned files (\`v1\`, \`v2\`, ...) per card and hot-reload live via SSE when updated.
Every Canvas runs in a sandboxed iframe with Fleet's light/dark CSS tokens, auto-height, and click/highlight annotation bridge automatically injected.

## Available imports (pre-bundled locally, no CDN needed)

In \`.tsx\` (and \`<script type="module">\` inside \`.html\`):
- \`react\` (default export + hooks; JSX is transpiled automatically)
- \`react-dom/client\`
- \`lucide-react\` (icons)
- \`@ui-sdk/core\` (all headless behaviors: \`createReorder\`, \`createViewport\`, \`createResize\`, \`createSelection\`, \`createPopup\`, \`definePrimitive\`, etc.)
- \`@ui-sdk/react/primitive\`, \`@ui-sdk/react/tabs\`, \`@ui-sdk/react/slider\`, \`@ui-sdk/react/select\`, \`@ui-sdk/react/checkbox\`, \`@ui-sdk/react/switch\`, \`@ui-sdk/react/accordion\`, \`@ui-sdk/react/collapsible\`, \`@ui-sdk/react/popover\`, \`@ui-sdk/react/resizable\`, \`@ui-sdk/react/segmented-control\`, \`@ui-sdk/react/combobox\`

## Fleet theme CSS tokens (always use these instead of hardcoded colors)

- Surfaces: \`var(--bg-canvas)\`, \`var(--bg-surface)\`, \`var(--bg-elevated)\`, \`var(--bg-hover)\`, \`var(--bg-active)\`
- Borders: \`var(--border-hairline)\`, \`var(--border-subtle)\`, \`var(--border-strong)\`
- Text: \`var(--text-primary)\`, \`var(--text-secondary)\`, \`var(--text-muted)\`
- Accents: \`var(--brand)\`, \`var(--brand-soft)\`, \`var(--ok)\`, \`var(--ok-soft)\`, \`var(--warn)\`, \`var(--warn-soft)\`, \`var(--danger)\`, \`var(--danger-soft)\`, \`var(--info)\`, \`var(--info-soft)\`

## Annotation & State Bridge (\`window.fleetCanvas\`)

- Add \`data-section="Human Readable Section Name"\` on major cards/sections so captain annotations carry clear section labels.
- On revisions (\`v2+\`), add \`data-revision="v2"\` on blocks you changed so the reviewer immediately spots what updated.
- Sync interactive React state back to Fleet with \`window.fleetCanvas?.setState({ key: value })\` and read initial state from \`window.fleetCanvas?.getState()\`. Standard HTML inputs/radios/checkboxes with \`name\` or \`data-fleet-state\` are captured automatically too.
- Never rely on external CDNs; keep all styling self-contained with CSS variables or inline styles. Prevent horizontal overflow (\`min-width: 0\` on flex/grid children, \`overflow-wrap: anywhere\`).

## Minimal TSX Canvas skeleton

\`\`\`tsx
import { useState } from "react";
import { Check, Layers } from "lucide-react";

export default function PlanCanvas() {
  const initial = (window as any).fleetCanvas?.getState?.() ?? {};
  const [tier, setTier] = useState<string>(initial.tier ?? "balanced");
  const pick = (next: string) => {
    setTier(next);
    (window as any).fleetCanvas?.setState?.({ tier: next });
  };
  return (
    <div style={{ display: "grid", gap: 16 }}>
      <header data-section="Overview" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>Rollout Plan</h1>
          <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>Click any block to pin annotations, or adjust options below.</p>
        </div>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "4px 10px", borderRadius: 999, background: "var(--brand-soft)", color: "var(--brand)", fontSize: 12, fontWeight: 500 }}>
          <Layers size={13} /> Interactive Canvas
        </span>
      </header>
      <section data-section="Strategy Picker" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
        {[
          { id: "fast", title: "Fast Cutover", desc: "Single PR, immediate switch." },
          { id: "balanced", title: "Two-Wave Rollout", desc: "Canvas + annotations first, OpenUI catalog second." },
        ].map((o) => {
          const active = tier === o.id;
          return (
            <button key={o.id} type="button" onClick={() => pick(o.id)} style={{ textAlign: "left", padding: 14, borderRadius: 12, cursor: "pointer", background: active ? "var(--brand-soft)" : "var(--bg-surface)", border: \`1px solid \${active ? "var(--brand)" : "var(--border-subtle)"}\`, color: "var(--text-primary)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 600, fontSize: 13.5 }}>
                <span>{o.title}</span>{active && <Check size={14} />}
              </div>
              <div style={{ marginTop: 4, fontSize: 12.5, color: "var(--text-secondary)" }}>{o.desc}</div>
            </button>
          );
        })}
      </section>
    </div>
  );
}
\`\`\``;

const UI_SDK_GUIDE = `# UI SDK on Fleet Canvas (@ui-sdk/core & @ui-sdk/react)

Use UI SDK inside TSX Canvases when a planning or review surface benefits from real direct-manipulation mechanics instead of fragile hand-rolled mouse/keyboard code.

## Bundled \`@ui-sdk/react/*\` headless components (exact verified exports)

- \`@ui-sdk/react/tabs\`: \`Tabs\`, \`TabsList\`, \`TabsTab\`, \`TabsPanel\`, \`TabsIndicator\`
- \`@ui-sdk/react/accordion\`: \`Accordion\`, \`AccordionItem\`, \`AccordionHeader\`, \`AccordionTrigger\`, \`AccordionPanel\`
- \`@ui-sdk/react/collapsible\`: \`Collapsible\`, \`CollapsibleTrigger\`, \`CollapsiblePanel\`
- \`@ui-sdk/react/segmented-control\`: \`SegmentedControl\`, \`SegmentedControlItem\`, \`SegmentedControlIndicator\`
- \`@ui-sdk/react/slider\`: \`Slider\`, \`SliderControl\`, \`SliderTrack\`, \`SliderIndicator\`, \`SliderThumb\`, \`SliderValue\`
- \`@ui-sdk/react/select\`: \`Select\`, \`SelectTrigger\`, \`SelectValue\`, \`SelectContent\`, \`SelectList\`, \`SelectItem\`, \`SelectItemText\`
- \`@ui-sdk/react/checkbox\`: \`Checkbox\`, \`CheckboxGroup\`, \`CheckboxIndicator\`
- \`@ui-sdk/react/switch\`: \`Switch\`, \`SwitchThumb\`
- \`@ui-sdk/react/popover\`: \`Popover\`, \`PopoverTrigger\`, \`PopoverContent\`, \`PopoverTitle\`, \`PopoverDescription\`, \`PopoverClose\`
- \`@ui-sdk/react/resizable\`: \`Resizable\`, \`ResizablePanel\`, \`ResizableHandle\`
- \`@ui-sdk/react/combobox\`: \`Combobox\`, \`ComboboxInput\`, \`ComboboxContent\`, \`ComboboxList\`, \`ComboboxItem\`

## High-value behaviors in \`@ui-sdk/core\`

- \`createReorder\`: Drag or keyboard-reorder plan steps, sprint priorities, or merge queue order.
- \`createViewport\`: Pan and zoom large SVG architecture diagrams or node maps.
- \`createResize\`: Resizable split panes (e.g., before/after screenshot comparison or spec vs diff).
- \`createSelection\`: Multi-select scope items with Shift/Cmd range selection.
- \`createRovingFocus\` + \`createTypeahead\`: Accessible keyboard navigation across large lists or cards.
- \`definePrimitive\` + \`createParts\` (from \`@ui-sdk/react/primitive\`): Compose custom interactive widgets with clean state & slots.

## Worked example: Reorderable plan priorities with \`@ui-sdk/core\`

\`\`\`tsx
import { useState } from "react";
import { createReorder } from "@ui-sdk/core";
import { GripVertical, ArrowUp, ArrowDown } from "lucide-react";

const INITIAL = [
  { id: "canvas", title: "File-backed TSX/HTML Canvas", note: "Versioned v1/v2 artifacts" },
  { id: "pins", title: "Click & text-highlight annotations", note: "Pinned review comments" },
  { id: "openui", title: "OpenUI declarative catalog", note: "Replace rigid 6-block spec" },
];

export default function PriorityScratchpad() {
  const [items, setItems] = useState(INITIAL);
  const reorder = createReorder({
    orientation: "vertical",
    ids: () => items.map((i) => i.id),
    onReorder: ({ from, to }) => {
      setItems((prev) => {
        const next = [...prev];
        const [moved] = next.splice(from, 1);
        if (moved) next.splice(to, 0, moved);
        (window as any).fleetCanvas?.setState?.({ priorityOrder: next.map((i) => i.id) });
        return next;
      });
    },
  });
  const move = (idx: number, dir: -1 | 1) => {
    const to = idx + dir;
    if (to < 0 || to >= items.length) return;
    setItems((prev) => {
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      if (moved) next.splice(to, 0, moved);
      (window as any).fleetCanvas?.setState?.({ priorityOrder: next.map((i) => i.id) });
      return next;
    });
  };
  return (
    <section data-section="Priority Order" style={{ display: "grid", gap: 8 }}>
      <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Drag or reorder execution priority</h2>
      {items.map((item, idx) => (
        <div key={item.id} data-reorder-id={item.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "10px 12px", borderRadius: 10, background: "var(--bg-surface)", border: "1px solid var(--border-subtle)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <GripVertical size={14} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>{idx + 1}. {item.title}</div>
              <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>{item.note}</div>
            </div>
          </div>
          <div style={{ display: "flex", gap: 4 }}>
            <button type="button" aria-label="Move up" onClick={() => move(idx, -1)} style={{ padding: 5, borderRadius: 6, border: "1px solid var(--border-subtle)", background: "var(--bg-elevated)", color: "var(--text-primary)", cursor: "pointer" }}><ArrowUp size={12} /></button>
            <button type="button" aria-label="Move down" onClick={() => move(idx, 1)} style={{ padding: 5, borderRadius: 6, border: "1px solid var(--border-subtle)", background: "var(--bg-elevated)", color: "var(--text-primary)", cursor: "pointer" }}><ArrowDown size={12} /></button>
          </div>
        </div>
      ))}
    </section>
  );
}
\`\`\``;

const PLAN_GUIDE = `# Playbook: Architecture & Product Plans

Use when proposing a multi-step build, refactor, or product change before dispatching workers.

## Visual structure
1. **Goal & Non-goals banner** (\`data-section="Goal & Scope"\`): crisp 2-column contrast showing what's in scope vs explicitly out of scope.
2. **Architecture flow diagram**: hand-authored inline SVG showing actors, boundaries, and data flow (not walls of bullets).
3. **Interactive scope / milestone controls**: checkboxes or option toggles bound to \`$variables\` (OpenUI) or \`window.fleetCanvas.setState(...)\` (TSX Canvas) so the captain can toggle parts on/off before approving.
4. **Risks & open questions**: compact callouts highlighting decisions that need judgment.

Prefer OpenUI for concise 1-screen plans; use TSX Canvas when the plan includes an interactive diagram, draggable priority order, or custom visual mockup.`;

const COMPARISON_GUIDE = `# Playbook: Options & Tradeoff Comparisons

Use when the captain needs to choose between 2-4 competing approaches.

## Visual structure
1. **Recommendation callout up top**: name your pick and the single decisive reason first.
2. **Comparison matrix**: tight rows on the dimensions that actually decide the choice (complexity, blast radius, reversibility, UX) with short scannable cells - never paragraph-long table cells.
3. **Interactive selection cards**: \`OptionGroup\` in OpenUI or selectable cards in TSX Canvas bound to state, so the captain picks a direction and pins objections right on specific tradeoffs.`;

const MERGE_REVIEW_GUIDE = `# Playbook: Merge Review & PR Decisions

Use when surfacing a \`ready-to-merge\` branch or risky PR for visual review.

## Visual structure
1. **Summary strip**: PR link, branch, commit SHA, files changed, and verification pass/fail badges (\`lint\`, \`typecheck\`, \`E2E\`, \`no-mistakes\`).
2. **Visual proof first**: real before/after screenshots (attached via card attachments and referenced by URL) or rendered UI preview.
3. **Key diff highlights**: focused \`Diff\` blocks for behavioral/contract changes - skip lockfiles and boilerplate.
4. **Risk & rollback notes**: short callout of what could break and how to revert cleanly.`;

const DIAGRAM_GUIDE = `# Playbook: Inline SVG & Architecture Diagrams

Use hand-authored inline SVG (via OpenUI \`Svg\` or directly inside a TSX/HTML Canvas) whenever explaining flows, lifecycles, state machines, or component boundaries.

## Rules for legible diagrams
- Always set an explicit \`viewBox\` and responsive \`width="100%"\`, \`height="auto"\`.
- Use Fleet CSS variables (\`var(--bg-surface)\`, \`var(--border-strong)\`, \`var(--text-primary)\`, \`var(--brand)\`, \`var(--ok)\`) inside SVG fills/strokes so diagrams adapt cleanly to both light and dark themes.
- Keep node labels short (2-4 words), generous padding, clean orthogonal or softly curved connectors with arrow markers, and clear left-to-right or top-to-bottom reading flow.
- For large system maps in TSX Canvas, wrap the SVG in \`createViewport\` from \`@ui-sdk/core\` to provide smooth pan/zoom controls.`;

export function getUiGuide(topic?: string): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string } {
  const clean = topic?.trim().toLowerCase();
  if (!clean) return { ok: true, text: INDEX_GUIDE };
  switch (clean) {
    case "openui": return { ok: true, text: generateFleetOpenUiPrompt() };
    case "canvas": return { ok: true, text: CANVAS_GUIDE };
    case "ui-sdk": return { ok: true, text: UI_SDK_GUIDE };
    case "plan": return { ok: true, text: PLAN_GUIDE };
    case "comparison": return { ok: true, text: COMPARISON_GUIDE };
    case "merge-review": return { ok: true, text: MERGE_REVIEW_GUIDE };
    case "diagram": return { ok: true, text: DIAGRAM_GUIDE };
    default: return { ok: false, error: `Unknown UI guide topic '${topic}'. Available topics: ${UI_GUIDE_TOPICS.join(", ")}.` };
  }
}
