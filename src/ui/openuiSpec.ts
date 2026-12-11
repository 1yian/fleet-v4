import { createLibrary, createParser, defineComponent, reactive, type DefinedComponent, type ElementNode } from "@openuidev/react-lang";
import { z } from "zod/v4";
import { htmlText } from "./htmlText.ts";

const s = z.string();
const num = z.number();
const bool = z.boolean();
const anyNode = z.any();
const nodeList = z.array(anyNode);
const toneEnum = z.enum(["neutral", "info", "good", "warn", "bad", "brand"]);
const sizeEnum = z.enum(["xs", "sm", "md", "lg", "xl"]);

export const FLEET_OPENUI_SCHEMAS = {
  Col: {
    description: "Vertical stack container for composing page sections and blocks",
    props: z.object({ children: nodeList, gap: num.optional(), align: z.enum(["start", "center", "end", "stretch"]).optional() }),
  },
  Row: {
    description: "Horizontal flex row for side-by-side layout, headers, or badge strips",
    props: z.object({ children: nodeList, gap: num.optional(), align: z.enum(["start", "center", "end", "baseline", "stretch"]).optional(), justify: z.enum(["start", "between", "end", "center"]).optional(), wrap: bool.optional() }),
  },
  Grid: {
    description: "Responsive multi-column grid for cards, comparisons, or media tiles",
    props: z.object({ children: nodeList, cols: num.optional(), gap: num.optional() }),
  },
  Card: {
    description: "Bordered surface container grouping related content with optional title and subtitle",
    props: z.object({ children: nodeList, title: s.optional(), subtitle: s.optional(), tone: toneEnum.optional() }),
  },
  Box: {
    description: "Lightweight spacing, border, or background wrapper",
    props: z.object({ children: nodeList, padding: num.optional(), border: bool.optional(), surface: z.enum(["transparent", "elevated", "surface", "soft"]).optional() }),
  },
  Divider: {
    description: "Subtle horizontal separator line with optional label",
    props: z.object({ label: s.optional() }),
  },
  Tabs: {
    description: "Tabbed view container switching between TabItem panels",
    props: z.object({ items: nodeList, defaultTab: s.optional() }),
  },
  TabItem: {
    description: "Single tab panel inside Tabs",
    props: z.object({ id: s, label: s, children: nodeList }),
  },
  Accordion: {
    description: "Collapsible sections container for progressive disclosure",
    props: z.object({ items: nodeList }),
  },
  AccordionItem: {
    description: "Single collapsible section inside Accordion",
    props: z.object({ title: s, subtitle: s.optional(), defaultOpen: bool.optional(), children: nodeList }),
  },
  Title: {
    description: "Section or page heading",
    props: z.object({ text: s, size: sizeEnum.optional() }),
  },
  Text: {
    description: "Body text paragraph with optional tone and emphasis",
    props: z.object({ text: s, size: sizeEnum.optional(), tone: z.enum(["primary", "secondary", "muted", "good", "warn", "bad", "brand"]).optional(), weight: z.enum(["normal", "medium", "semibold"]).optional() }),
  },
  Caption: {
    description: "Compact muted metadata label",
    props: z.object({ text: s }),
  },
  Badge: {
    description: "Compact pill for status, category, or quick fact",
    props: z.object({ label: s, tone: toneEnum.optional() }),
  },
  Callout: {
    description: "Highlighted recommendation, warning, risk, or takeaway banner",
    props: z.object({ title: s, body: s.optional(), tone: toneEnum.optional() }),
  },
  Markdown: {
    description: "Formatted markdown prose block",
    props: z.object({ content: s }),
  },
  List: {
    description: "Structured list of ListItem rows",
    props: z.object({ items: nodeList, ordered: bool.optional() }),
  },
  ListItem: {
    description: "Single row in List with optional detail and badge",
    props: z.object({ title: s, detail: s.optional(), badge: s.optional(), tone: toneEnum.optional() }),
  },
  Metrics: {
    description: "Grid of KPI Metric tiles",
    props: z.object({ items: nodeList, cols: num.optional() }),
  },
  Metric: {
    description: "Single KPI tile inside Metrics or standalone",
    props: z.object({ label: s, value: z.union([s, num]), delta: s.optional(), tone: toneEnum.optional() }),
  },
  Table: {
    description: "Structured comparison or data table with optional client-side filter",
    props: z.object({ columns: z.array(s), rows: z.array(z.array(z.union([s, num]))), searchable: bool.optional(), caption: s.optional() }),
  },
  Chart: {
    description: "Native SVG data chart supporting bar, horizontal-bar, line, area, or donut",
    props: z.object({
      kind: z.enum(["bar", "horizontal", "line", "area", "donut"]),
      title: s.optional(),
      items: z.array(z.object({ label: s, value: num, max: num.optional(), display: s.optional(), tone: toneEnum.optional() })),
    }),
  },
  Code: {
    description: "Monospace code snippet with optional title and language label",
    props: z.object({ code: s, language: s.optional(), title: s.optional() }),
  },
  Diff: {
    description: "Color-coded unified git diff viewer",
    props: z.object({ hunks: s, filename: s.optional() }),
  },
  Timeline: {
    description: "Ordered sequence of milestones, steps, or rollout phases",
    props: z.object({ items: nodeList }),
  },
  TimelineItem: {
    description: "Single phase or milestone in Timeline",
    props: z.object({ title: s, detail: s.optional(), status: z.enum(["done", "active", "pending", "blocked"]).optional(), meta: s.optional() }),
  },
  Image: {
    description: "Visual screenshot or image preview (use real local attachment URLs or data URIs)",
    props: z.object({ src: s, alt: s, caption: s.optional(), aspect: z.enum(["auto", "16:9", "4:3", "1:1"]).optional() }),
  },
  Video: {
    description: "Playable video clip preview with native controls (use real local attachment URLs)",
    props: z.object({ src: s, caption: s.optional() }),
  },
  Svg: {
    description: "Inline SVG illustration or architecture diagram (provide complete <svg viewBox=...> markup)",
    props: z.object({ markup: s, caption: s.optional(), height: num.optional() }),
  },
  OptionGroup: {
    description: "Interactive grid of selectable option cards bound to a $variable",
    props: z.object({
      value: reactive(s),
      options: z.array(z.object({ id: s, label: s, description: s.optional(), recommended: bool.optional(), badge: s.optional() })),
      prompt: s.optional(),
      cols: num.optional(),
    }),
  },
  SegmentedControl: {
    description: "Compact segmented toggle bound to a $variable for switching modes or filters",
    props: z.object({ value: reactive(s), options: z.array(s), label: s.optional() }),
  },
  Checkbox: {
    description: "Interactive checkbox bound to a boolean $variable",
    props: z.object({ checked: reactive(bool), label: s, description: s.optional() }),
  },
  Slider: {
    description: "Numeric range slider bound to a numeric $variable",
    props: z.object({ value: reactive(num), min: num, max: num, step: num.optional(), label: s.optional(), unit: s.optional() }),
  },
  Select: {
    description: "Dropdown selector bound to a string $variable",
    props: z.object({ value: reactive(s), options: z.array(s), label: s.optional() }),
  },
  TextInput: {
    description: "Single-line text field bound to a string $variable",
    props: z.object({ value: reactive(s), label: s.optional(), placeholder: s.optional() }),
  },
  Button: {
    description: "Interactive button executing an OpenUI action such as @Set, @Reset, or @ToAssistant",
    props: z.object({ label: s, action: z.any().optional(), variant: z.enum(["primary", "secondary", "ghost", "danger"]).optional(), size: z.enum(["xs", "sm", "md"]).optional() }),
  },
} as const;

export type FleetOpenUiName = keyof typeof FLEET_OPENUI_SCHEMAS;

export const FLEET_OPENUI_GROUPS = [
  { name: "Layout", components: ["Col", "Row", "Grid", "Card", "Box", "Divider", "Tabs", "TabItem", "Accordion", "AccordionItem"] },
  { name: "Typography & Lists", components: ["Title", "Text", "Caption", "Badge", "Callout", "Markdown", "List", "ListItem"] },
  { name: "Data & Engineering", components: ["Metrics", "Metric", "Table", "Chart", "Code", "Diff", "Timeline", "TimelineItem", "Image", "Video", "Svg"] },
  { name: "Interactive ($variables)", components: ["OptionGroup", "SegmentedControl", "Checkbox", "Slider", "Select", "TextInput", "Button"] },
];

export const FLEET_OPENUI_RULES = [
  "Your OpenUI program IS the entire card body - make it primarily visual, not a wall of prose. Lead with screenshots (Image), diagrams (Svg), KPI strips (Metrics), comparison matrices (Table), Diff blocks, Timelines, and interactive pickers (OptionGroup, SegmentedControl, Checkbox, Slider, Select).",
  "Never repeat the card title or duplicate a prose summary inside OpenUI, and do not pass redundant prose paragraphs in --summary/--recommendation/--consequences when your OpenUI already shows them via Callout, Badges, and visual blocks.",
  "Compose like an editorial review page: arrange visual blocks side by side with Row and Grid, use Badges for quick facts, Callout for recommendations/risks, and short scannable captions instead of paragraphs.",
  "Every block is annotatable once the captain switches on the Annotate toggle at the top of the card - give distinct sections clear titles or structure so the captain can click screenshots, rows, callouts, or phrases to stack multiple annotations and send them all together as a decision.",
  "Keep interactive exploration local with $variables (OptionGroup, SegmentedControl, Checkbox, Slider, Select) so the captain can compare options or toggle scope before deciding.",
  "Never invent external media URLs. Use Image and Video only for real Fleet attachment URLs or captures from this session.",
  "Wrap every program in `root = Col([...])` (or Card/Grid). Every identifier must be defined on its own line.",
];

export const FLEET_OPENUI_EXAMPLES = [
  `Example 1 (Tradeoff comparison with interactive option picker):
root = Col([head, summary, comparison, picker])
$choice = "option-a"
head = Row([Title("Merge coordination strategy", "lg"), Badge("Recommendation", "brand")], 2, "center", "between", true)
summary = Text("Compare removing project locks in favor of parent-mate merge sequencing.", "sm", "secondary")
comparison = Table(["Approach", "Contention", "Ordering", "Code surface"], [["Mate ready-to-merge", "None", "Semantic (parent mate)", "Small"], ["SQLite merge lock", "Blocks parallel workers", "First-come lock", "Extra table + CLI"]], false)
picker = OptionGroup($choice, [{id: "option-a", label: "Mate-authorized ready-to-merge", description: "Workers report ready-to-merge; parent mate merges or sequences rebases.", recommended: true}, {id: "option-b", label: "Direct worker merge", description: "Workers rebase and merge directly without locks."}], "Choose direction", 2)`,
  `Example 2 (Interactive scope & rollout plan):
root = Col([Title("Canvas & OpenUI rollout", "lg"), stats, phases, scope])
$includeUiSdk = true
$rollout = "Both waves"
stats = Metrics([Metric("Waves", 2, "Canvas + OpenUI", "brand"), Metric("Legacy blocks removed", 6, "Replaced by OpenUI", "good")], 2)
phases = Timeline([TimelineItem("Wave 1: TSX/HTML Canvas", "File-backed v1/v2 artifacts, @ui-sdk/react, click/highlight annotations.", "active", "First"), TimelineItem("Wave 2: OpenUI catalog", "Replace rigid 6-block spec with reactive OpenUI Lang.", "pending", "Second")])
scope = Card([SegmentedControl($rollout, ["Wave 1 only", "Both waves"], "Delivery"), Checkbox($includeUiSdk, "Bundle @ui-sdk/core and @ui-sdk/react inside Canvas", "Enables drag-reorder, pan/zoom viewport, resize, and selection primitives.")], "Scope controls")`,
];

const serverComponents: DefinedComponent[] = (Object.entries(FLEET_OPENUI_SCHEMAS) as Array<[FleetOpenUiName, (typeof FLEET_OPENUI_SCHEMAS)[FleetOpenUiName]]>).map(
  ([name, def]) => defineComponent({ name, props: def.props, description: def.description, component: () => null }) as DefinedComponent,
);

export const serverOpenUiLibrary = createLibrary({
  components: serverComponents,
  componentGroups: FLEET_OPENUI_GROUPS,
  root: "Col",
});

const openUiParser = createParser(serverOpenUiLibrary.toJSONSchema());

export function validateOpenUi(code: string): string | null {
  const trimmed = code.trim();
  if (!trimmed) return "OpenUI program cannot be empty.";
  const parsed = openUiParser.parse(trimmed);
  if (!parsed.root) {
    const first = parsed.meta.errors[0]?.message;
    return first ? `Invalid OpenUI program: ${first}` : "OpenUI program must define a root component (e.g. `root = Col([...])`).";
  }
  const fatal = parsed.meta.errors[0];
  if (fatal) return `Invalid OpenUI program: ${fatal.message}`;
  return null;
}

const displayProps: Record<FleetOpenUiName, readonly string[]> = {
  Col: ["children"], Row: ["children"], Grid: ["children"], Card: ["title", "subtitle", "children"], Box: ["children"],
  Divider: ["label"], Tabs: ["items"], TabItem: ["label", "children"], Accordion: ["items"], AccordionItem: ["title", "subtitle", "children"],
  Title: ["text"], Text: ["text"], Caption: ["text"], Badge: ["label"], Callout: ["title", "body"], Markdown: ["content"],
  List: ["items"], ListItem: ["title", "detail", "badge"], Metrics: ["items"], Metric: ["label", "value", "delta"],
  Table: ["caption", "columns", "rows"], Chart: ["title"], Code: ["title", "language", "code"], Diff: ["filename", "hunks"],
  Timeline: ["items"], TimelineItem: ["title", "detail", "meta"], Image: ["caption"], Video: ["caption"], Svg: ["caption"],
  OptionGroup: ["prompt"], SegmentedControl: ["label", "options"], Checkbox: ["label", "description"], Slider: ["label", "unit"],
  Select: ["label", "options"], TextInput: ["label", "placeholder"], Button: ["label"],
};

export function openUiText(code: string): string {
  const parts: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string" || typeof value === "number") {
      const text = String(value).trim();
      if (text) parts.push(text);
    } else if (Array.isArray(value)) {
      value.forEach(collect);
    } else if (value && typeof value === "object" && (value as ElementNode).type === "element") {
      const { typeName, props } = value as ElementNode;
      if (!Object.hasOwn(displayProps, typeName)) return;
      for (const prop of displayProps[typeName as FleetOpenUiName]) collect(props[prop]);
      if (typeName === "OptionGroup" && Array.isArray(props.options)) {
        for (const option of props.options) if (option && typeof option === "object") collect([option.label, option.description, option.badge]);
      }
      if (typeName === "Chart" && Array.isArray(props.items)) {
        for (const item of props.items) if (item && typeof item === "object") collect([item.label, item.display ?? item.value]);
      }
      if (typeName === "Svg" && typeof props.markup === "string" && !/<script|on[a-z]+\s*=/iu.test(props.markup)) collect(htmlText(props.markup));
    }
  };
  collect(openUiParser.parse(code).root);
  return parts.join("\n");
}

export function generateFleetOpenUiPrompt(): string {
  return serverOpenUiLibrary.prompt({
    bindings: true,
    additionalRules: FLEET_OPENUI_RULES,
    examples: FLEET_OPENUI_EXAMPLES,
  });
}
