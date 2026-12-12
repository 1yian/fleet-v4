import { createLibrary, createParser, defineComponent, reactive, type ElementNode } from "@openuidev/react-lang";
import { z } from "zod/v4";
import { htmlText } from "./htmlText.ts";

const s = z.string();
const num = z.number();
const bool = z.boolean();
const nodeList = z.array(z.any());
const tone = z.enum(["neutral", "info", "good", "warn", "bad", "brand"]).optional();
const size = z.enum(["xs", "sm", "md", "lg", "xl"]).optional();
const optionalText = s.optional();
const optionalNumber = num.optional();
const optionalFlag = bool.optional();
const cell = z.union([s, num]);
const choiceProps = { value: reactive(s), options: z.array(s), label: optionalText };

function spec<T extends z.ZodRawShape>(description: string, fields: T) {
  return { description, props: z.object(fields) } as const;
}

export const FLEET_OPENUI_SCHEMAS = {
  Col: spec("Vertical stack container for composing page sections and blocks", {
    children: nodeList, gap: optionalNumber,
    align: z.enum(["start", "center", "end", "stretch"]).optional(),
  }),
  Row: spec("Horizontal flex row for side-by-side layout, headers, or badge strips", {
    children: nodeList, gap: optionalNumber,
    align: z.enum(["start", "center", "end", "baseline", "stretch"]).optional(),
    justify: z.enum(["start", "between", "end", "center"]).optional(), wrap: optionalFlag,
  }),
  Grid: spec("Responsive multi-column grid for cards, comparisons, or media tiles", { children: nodeList, cols: optionalNumber, gap: optionalNumber }),
  Card: spec("Bordered surface container grouping related content with optional title and subtitle", {
    children: nodeList, title: optionalText, subtitle: optionalText, tone,
  }),
  Box: spec("Lightweight spacing, border, or background wrapper", {
    children: nodeList, padding: optionalNumber, border: optionalFlag,
    surface: z.enum(["transparent", "elevated", "surface", "soft"]).optional(),
  }),
  Divider: spec("Subtle horizontal separator line with optional label", { label: optionalText }),
  Tabs: spec("Tabbed view container switching between TabItem panels", { items: nodeList, defaultTab: optionalText }),
  TabItem: spec("Single tab panel inside Tabs", { id: s, label: s, children: nodeList }),
  Accordion: spec("Collapsible sections container for progressive disclosure", { items: nodeList }),
  AccordionItem: spec("Single collapsible section inside Accordion", { title: s, subtitle: optionalText, defaultOpen: optionalFlag, children: nodeList }),
  Title: spec("Section or page heading", { text: s, size }),
  Text: spec("Body text paragraph with optional tone and emphasis", {
    text: s, size,
    tone: z.enum(["primary", "secondary", "muted", "good", "warn", "bad", "brand"]).optional(),
    weight: z.enum(["normal", "medium", "semibold"]).optional(),
  }),
  Caption: spec("Compact muted metadata label", { text: s }),
  Badge: spec("Compact pill for status, category, or quick fact", { label: s, tone }),
  Callout: spec("Highlighted recommendation, warning, risk, or takeaway banner", { title: s, body: optionalText, tone }),
  Markdown: spec("Formatted markdown prose block", { content: s }),
  List: spec("Structured list of ListItem rows", { items: nodeList, ordered: optionalFlag }),
  ListItem: spec("Single row in List with optional detail and badge", { title: s, detail: optionalText, badge: optionalText, tone }),
  Metrics: spec("Grid of KPI Metric tiles", { items: nodeList, cols: optionalNumber }),
  Metric: spec("Single KPI tile inside Metrics or standalone", { label: s, value: cell, delta: optionalText, tone }),
  Table: spec("Structured comparison or data table with optional client-side filter", {
    columns: z.array(s), rows: z.array(z.array(cell)), searchable: optionalFlag, caption: optionalText,
  }),
  Chart: spec("Native SVG data chart supporting bar, horizontal-bar, line, area, or donut", {
    kind: z.enum(["bar", "horizontal", "line", "area", "donut"]),
    title: optionalText,
    items: z.array(z.object({ label: s, value: num, max: optionalNumber, display: optionalText, tone })),
  }),
  Code: spec("Monospace code snippet with optional title and language label", { code: s, language: optionalText, title: optionalText }),
  Diff: spec("Color-coded unified git diff viewer", { hunks: s, filename: optionalText }),
  Timeline: spec("Ordered sequence of milestones, steps, or rollout phases", { items: nodeList }),
  TimelineItem: spec("Single phase or milestone in Timeline", {
    title: s, detail: optionalText,
    status: z.enum(["done", "active", "pending", "blocked"]).optional(), meta: optionalText,
  }),
  Image: spec("Visual screenshot or image preview (use real local attachment URLs or data URIs)", {
    src: s, alt: s, caption: optionalText,
    aspect: z.enum(["auto", "16:9", "4:3", "1:1"]).optional(),
  }),
  Video: spec("Playable video clip preview with native controls (use real local attachment URLs)", { src: s, caption: optionalText }),
  Svg: spec("Inline SVG illustration or architecture diagram (provide complete <svg viewBox=...> markup)", {
    markup: s, caption: optionalText, height: optionalNumber,
  }),
  OptionGroup: spec("Interactive grid of selectable option cards bound to a $variable", {
    value: reactive(s),
    options: z.array(z.object({ id: s, label: s, description: optionalText, recommended: optionalFlag, badge: optionalText })),
    prompt: optionalText,
    cols: optionalNumber,
  }),
  SegmentedControl: spec("Compact segmented toggle bound to a $variable for switching modes or filters", choiceProps),
  Checkbox: spec("Interactive checkbox bound to a boolean $variable", { checked: reactive(bool), label: s, description: optionalText }),
  Slider: spec("Numeric range slider bound to a numeric $variable", {
    value: reactive(num), min: num, max: num, step: optionalNumber, label: optionalText, unit: optionalText,
  }),
  Select: spec("Dropdown selector bound to a string $variable", choiceProps),
  TextInput: spec("Single-line text field bound to a string $variable", { value: reactive(s), label: optionalText, placeholder: optionalText }),
  Button: spec("Interactive button executing an OpenUI action such as @Set, @Reset, or @ToAssistant", {
    label: s, action: z.any().optional(),
    variant: z.enum(["primary", "secondary", "ghost", "danger"]).optional(), size: z.enum(["xs", "sm", "md"]).optional(),
  }),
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

const serverComponents = Object.entries(FLEET_OPENUI_SCHEMAS).map(
  ([name, schema]) => defineComponent<z.ZodObject>({ name, ...schema, component: () => null }),
);

export const serverOpenUiLibrary = createLibrary({
  components: serverComponents,
  componentGroups: FLEET_OPENUI_GROUPS,
  root: "Col",
});

const openUiParser = createParser(serverOpenUiLibrary.toJSONSchema());

export const openUiDeclaredState = (code: string): Record<string, unknown> => openUiParser.parse(code.trim()).stateDeclarations ?? {};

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
