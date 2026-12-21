import { createParser, evaluateRoot, markReactive, type ElementNode, type EvalContext } from "@openuidev/lang-core";
import { displayCardRefs } from "../board/cardIds.ts";

const COMPONENT_PROPS: Record<string, readonly string[]> = {
  Col: ["children", "gap", "align"],
  Row: ["children", "gap", "align", "justify", "wrap"],
  Box: ["children", "direction", "gap", "padding", "background", "radius", "border", "width", "height", "flex", "align", "justify", "wrap"],
  Grid: ["children", "columns", "minChildWidth", "gap"],
  Card: ["children", "variant", "gap", "padding"],
  Carousel: ["children", "itemWidth", "gap"],
  Popover: ["trigger", "content"],
  Divider: [],
  Spacer: [],
  Title: ["text", "size", "color"],
  Text: ["text", "size", "color", "weight", "italic", "lineThrough", "tabularNums", "maxLines"],
  Caption: ["text", "color"],
  Label: ["text"],
  Badge: ["text", "color", "icon"],
  Link: ["text", "url"],
  List: ["items", "marker", "timeline"],
  ListItem: ["title", "description", "marker", "children"],
  Markdown: ["text"],
  Quote: ["text", "cite"],
  Code: ["code", "language"],
  Math: ["tex", "inline"],
  Button: ["label", "action", "variant", "color", "size", "icon", "disabled", "block"],
  IconButton: ["icon", "action", "label", "variant"],
  Pressable: ["children", "action", "selected", "padding", "background", "radius"],
  Input: ["value", "label", "type", "placeholder", "rules"],
  TextArea: ["value", "label", "placeholder", "rows", "rules"],
  Select: ["value", "options", "label", "placeholder", "rules"],
  SegmentedControl: ["value", "options", "block"],
  Slider: ["value", "min", "max", "step", "label", "unit", "marks"],
  Checkbox: ["checked", "label", "lineThrough", "rules"],
  RadioGroup: ["value", "options", "label", "variant", "rules"],
  DatePicker: ["value", "label", "min", "max", "rules"],
  Timer: ["seconds", "label"],
  Form: ["children"],
  Image: ["src", "alt", "aspectRatio", "radius", "fit"],
  Icon: ["name", "size", "color"],
  Table: ["columns", "rows"],
  Chart: ["type", "data", "x", "series", "format", "stacked", "height"],
  YouTube: ["video", "title"],
  Flashcard: ["front", "back", "hint"],
  Celebration: ["when"],
  HtmlView: ["html", "height", "title"],
  Video: ["src", "caption"],
  Diff: ["hunks", "filename"],
  CardEmbed: ["id"],
  SecretInput: ["scope", "name", "label"],
  SecretLink: ["scope", "name", "label"],
};

const CORE_FUNCTIONS: Record<string, (...args: unknown[]) => unknown> = {
  Join: (arr: unknown, sep = ", ") => (Array.isArray(arr) ? arr.join(String(sep)) : String(arr ?? "")),
  Upper: (s: unknown) => String(s ?? "").toUpperCase(),
  Lower: (s: unknown) => String(s ?? "").toLowerCase(),
  Trim: (s: unknown) => String(s ?? "").trim(),
  Default: (v: unknown, fb: unknown) => (v === undefined || v === null || v === "" ? fb : v),
  Plural: (n: unknown, one: unknown, many?: unknown) => (Number(n) === 1 ? String(one) : String(many ?? `${one}s`)),
  Percent: (n: unknown, total: unknown) => (Number(total) ? `${Math.round((Number(n) / Number(total)) * 100)}%` : "0%"),
  Clamp: (n: unknown, min: unknown, max: unknown) => Math.min(Number(max), Math.max(Number(min), Number(n))),
  Format: (n: unknown) => String(n ?? ""),
};

const TUI_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  properties: Object.fromEntries(Object.keys(COMPONENT_PROPS).map((name) => [name, { $ref: `#/$defs/${name}` }])),
  $defs: Object.fromEntries(
    Object.entries(COMPONENT_PROPS).map(([name, propList]) => [
      name,
      {
        type: "object",
        properties: Object.fromEntries(propList.map((prop) => [prop, {}])),
      },
    ]),
  ),
  functions: Object.fromEntries(Object.keys(CORE_FUNCTIONS).map((name) => [name, { params: { type: "object", properties: {} } }])),
  actions: { CopyToClipboard: { params: { type: "object", properties: { text: { type: "string" } } } } },
};

const parser = createParser(TUI_SCHEMA as Parameters<typeof createParser>[0]);

const REACTIVE_VALUE_COMPONENTS = new Set(["RadioGroup", "Input", "TextArea", "Select", "SegmentedControl", "Slider", "DatePicker"]);
const reactiveMarker = {};
markReactive(reactiveMarker as never);

const TUI_COMPONENTS_LIB = Object.fromEntries(
  Object.keys(COMPONENT_PROPS).map((name) => {
    const shape: Record<string, unknown> = {};
    if (REACTIVE_VALUE_COMPONENTS.has(name)) shape["value"] = reactiveMarker;
    if (name === "Checkbox") shape["checked"] = reactiveMarker;
    return [name, { props: { shape } }];
  }),
);

export interface RadioChoice {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export type OpenUiControl =
  | { readonly kind: "radio"; readonly id: string; readonly name: string; readonly label?: string; readonly items: readonly RadioChoice[] }
  | { readonly kind: "checkbox"; readonly id: string; readonly name: string; readonly label: string }
  | { readonly kind: "select"; readonly id: string; readonly name: string; readonly label?: string; readonly items: readonly RadioChoice[] }
  | { readonly kind: "input"; readonly id: string; readonly name: string; readonly label?: string; readonly placeholder?: string; readonly multiline: boolean }
  | { readonly kind: "button"; readonly id: string; readonly label: string; readonly variant: string; readonly message: string; readonly url?: string }
  | { readonly kind: "handoff"; readonly id: string; readonly label: string; readonly mediaKind: "video" | "image" | "secret" | "card"; readonly detail?: string };

export interface AnnotatableBlock {
  readonly id: string;
  readonly targetLabel: string;
  readonly selector: string;
  readonly quote: string;
}

export interface ParsedOpenUi {
  readonly root: ElementNode | null;
  readonly controls: readonly OpenUiControl[];
  readonly blocks: readonly AnnotatableBlock[];
  readonly defaults: Record<string, unknown>;
  readonly fallbackText: string;
  readonly hasMedia: boolean;
}

export function looksLikeOpenUi(text: string | undefined): boolean {
  const trimmed = (text ?? "").trim();
  return /^\s*(?:root|\$\w+)\s*=/u.test(trimmed);
}

function reactiveTarget(val: unknown): string | null {
  if (val && typeof val === "object" && "__reactive" in val && "target" in val && typeof (val as { target?: unknown }).target === "string") {
    return (val as { target: string }).target;
  }
  return null;
}

function normalizeOptions(raw: unknown): RadioChoice[] {
  if (!Array.isArray(raw)) return [];
  const out: RadioChoice[] = [];
  for (const item of raw) {
    if (typeof item === "string" || typeof item === "number") {
      out.push({ value: String(item), label: String(item) });
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const value = String(obj["value"] ?? obj["label"] ?? out.length);
      const label = String(obj["label"] ?? obj["value"] ?? value);
      const description = typeof obj["description"] === "string" ? obj["description"] : undefined;
      out.push({ value, label, description });
    }
  }
  return out;
}

function parseButtonAction(raw: unknown, fallbackLabel: string): { message: string; url?: string } {
  if (raw && typeof raw === "object") {
    const steps = (raw as { steps?: unknown }).steps;
    if (Array.isArray(steps)) {
      for (const step of steps) {
        if (!step || typeof step !== "object") continue;
        const s = step as Record<string, unknown>;
        if (s["type"] === "continue_conversation" && typeof s["message"] === "string") {
          return { message: s["message"] };
        }
        if (s["type"] === "open_url" && typeof s["url"] === "string") {
          return { message: "", url: s["url"] };
        }
      }
    }
  }
  return { message: fallbackLabel };
}

export function parseOpenUiBody(body: string | undefined, state: Record<string, unknown> = {}): ParsedOpenUi {
  const trimmed = (body ?? "").trim();
  if (!trimmed || !looksLikeOpenUi(trimmed)) {
    const plain = displayCardRefs(trimmed);
    const blocks: AnnotatableBlock[] = plain
      ? plain
          .split(/\n{2,}/u)
          .map((p) => p.trim())
          .filter(Boolean)
          .slice(0, 20)
          .map((p, i) => ({
            id: `blk_${i}`,
            targetLabel: p.slice(0, 48).replace(/\s+/gu, " "),
            selector: `section:${i}`,
            quote: p.slice(0, 140).replace(/\s+/gu, " "),
          }))
      : [];
    return { root: null, controls: [], blocks, defaults: {}, fallbackText: plain, hasMedia: false };
  }

  try {
    const parsed = parser.parse(trimmed);
    const declaredState = (parsed.stateDeclarations ?? {}) as Record<string, unknown>;
    const values: Record<string, unknown> = { ...declaredState, ...state };
    const functions = Object.fromEntries(Object.entries(CORE_FUNCTIONS).map(([name, fn]) => [name, { fn }]));
    const fakeLib = { components: TUI_COMPONENTS_LIB, functions };

    let root: ElementNode | null = null;
    try {
      root = evaluateRoot(parsed, {
        ctx: {
          getState: (name: string) => values[name],
          resolveRef: () => undefined,
          functions,
          actions: TUI_SCHEMA.actions,
        },
        library: fakeLib,
        store: null,
      } as unknown as EvalContext);
    } catch {
      root = parsed.root;
    }

    if (!root) {
      return { root: null, controls: [], blocks: [], defaults: declaredState, fallbackText: displayCardRefs(trimmed), hasMedia: false };
    }

    const controls: OpenUiControl[] = [];
    const blocks: AnnotatableBlock[] = [];
    const defaults: Record<string, unknown> = { ...declaredState };
    let hasMedia = false;

    const firstHeadingText = (node: unknown): string => {
      if (!node || typeof node !== "object") return "";
      if (Array.isArray(node)) {
        for (const item of node) {
          const found = firstHeadingText(item);
          if (found) return found;
        }
        return "";
      }
      if ((node as ElementNode).type !== "element") return "";
      const el = node as ElementNode;
      const pr = (el.props ?? {}) as Record<string, unknown>;
      if (el.typeName === "Title" && typeof pr["text"] === "string") return displayCardRefs(pr["text"]);
      if (el.typeName === "Text" && typeof pr["text"] === "string") return displayCardRefs(pr["text"]);
      if (el.typeName === "Markdown" && typeof pr["text"] === "string") return displayCardRefs(pr["text"]);
      if (el.typeName === "Badge" && typeof pr["text"] === "string") return displayCardRefs(pr["text"]);
      if (pr["children"]) return firstHeadingText(pr["children"]);
      return "";
    };

    const collectQuote = (node: unknown): string => {
      if (!node || typeof node !== "object") return "";
      if (Array.isArray(node)) return node.map(collectQuote).filter(Boolean).join(" ");
      if ((node as ElementNode).type !== "element") return "";
      const el = node as ElementNode;
      const pr = (el.props ?? {}) as Record<string, unknown>;
      const bits: string[] = [];
      for (const k of ["title", "text", "label", "caption", "description"]) {
        if (typeof pr[k] === "string" && pr[k].trim()) bits.push(displayCardRefs(pr[k].trim()));
      }
      if (pr["children"]) bits.push(collectQuote(pr["children"]));
      if (pr["items"]) bits.push(collectQuote(pr["items"]));
      return bits.filter(Boolean).join(" ").replace(/\s+/gu, " ").trim().slice(0, 140);
    };

    const addBlock = (targetLabel: string, selector: string, quote: string) => {
      const cleanLabel = targetLabel.replace(/\s+/gu, " ").trim().slice(0, 64) || `Block ${blocks.length + 1}`;
      blocks.push({
        id: `blk_${blocks.length}`,
        targetLabel: cleanLabel,
        selector,
        quote: quote.replace(/\s+/gu, " ").trim().slice(0, 140),
      });
    };

    const visit = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item);
        return;
      }
      if ((node as ElementNode).type !== "element") return;
      const el = node as ElementNode;
      const props = (el.props ?? {}) as Record<string, unknown>;

      if (el.typeName === "Card") {
        const heading = firstHeadingText(props["children"]) || `Card ${blocks.length + 1}`;
        addBlock(heading, `card:${blocks.length}`, collectQuote(props["children"]));
      } else if (el.typeName === "ListItem") {
        const title = typeof props["title"] === "string" ? displayCardRefs(props["title"]) : `Item ${blocks.length + 1}`;
        const desc = typeof props["description"] === "string" ? displayCardRefs(props["description"]) : "";
        addBlock(title, `list-item:${blocks.length}`, desc ? `${title} - ${desc}` : title);
      } else if (el.typeName === "Video") {
        const cap = typeof props["caption"] === "string" ? props["caption"] : String(props["src"] ?? "Video");
        addBlock(`Video: ${cap}`, `video:${blocks.length}`, cap);
      } else if (el.typeName === "Image") {
        const alt = typeof props["alt"] === "string" && props["alt"] ? props["alt"] : String(props["src"] ?? "Image");
        addBlock(`Image: ${alt}`, `image:${blocks.length}`, alt);
      } else if (el.typeName === "RadioGroup") {
        const lbl = typeof props["label"] === "string" ? props["label"] : "Decision options";
        addBlock(lbl, `radio:${blocks.length}`, normalizeOptions(props["options"]).map((o) => o.label).join(" / "));
      } else if (el.typeName === "Diff") {
        const fn = typeof props["filename"] === "string" ? props["filename"] : "Diff";
        addBlock(`Diff: ${fn}`, `diff:${blocks.length}`, fn);
      }

      if (el.typeName === "RadioGroup") {
        const name = reactiveTarget(props["value"]) ?? `$radio_${controls.length}`;
        const items = normalizeOptions(props["options"]);
        controls.push({
          kind: "radio",
          id: `ctrl_${controls.length}`,
          name,
          label: typeof props["label"] === "string" ? props["label"] : undefined,
          items,
        });
        if (defaults[name] === undefined && items[0]) defaults[name] = items[0].value;
        return;
      }

      if (el.typeName === "Select" || el.typeName === "SegmentedControl") {
        const name = reactiveTarget(props["value"]) ?? `$select_${controls.length}`;
        const items = normalizeOptions(props["options"]);
        controls.push({
          kind: "select",
          id: `ctrl_${controls.length}`,
          name,
          label: typeof props["label"] === "string" ? props["label"] : undefined,
          items,
        });
        if (defaults[name] === undefined && items[0]) defaults[name] = items[0].value;
        return;
      }

      if (el.typeName === "Checkbox") {
        const name = reactiveTarget(props["checked"]) ?? `$check_${controls.length}`;
        controls.push({
          kind: "checkbox",
          id: `ctrl_${controls.length}`,
          name,
          label: typeof props["label"] === "string" ? props["label"] : "Toggle",
        });
        if (defaults[name] === undefined) defaults[name] = false;
        return;
      }

      if (el.typeName === "Input" || el.typeName === "TextArea") {
        const name = reactiveTarget(props["value"]) ?? `$input_${controls.length}`;
        controls.push({
          kind: "input",
          id: `ctrl_${controls.length}`,
          name,
          label: typeof props["label"] === "string" ? props["label"] : undefined,
          placeholder: typeof props["placeholder"] === "string" ? props["placeholder"] : undefined,
          multiline: el.typeName === "TextArea",
        });
        if (defaults[name] === undefined) defaults[name] = "";
        return;
      }

      if (el.typeName === "Button") {
        const label = typeof props["label"] === "string" ? props["label"] : "Submit";
        const act = parseButtonAction(props["action"], label);
        controls.push({
          kind: "button",
          id: `ctrl_${controls.length}`,
          label,
          variant: typeof props["variant"] === "string" ? props["variant"] : "primary",
          message: act.message,
          url: act.url,
        });
        return;
      }

      if (el.typeName === "Video") {
        hasMedia = true;
        const caption = typeof props["caption"] === "string" ? props["caption"] : String(props["src"] ?? "Video");
        controls.push({
          kind: "handoff",
          id: `ctrl_${controls.length}`,
          label: caption,
          mediaKind: "video",
          detail: typeof props["src"] === "string" ? props["src"] : undefined,
        });
        return;
      }

      if (el.typeName === "Image") {
        hasMedia = true;
        const label = typeof props["alt"] === "string" && props["alt"] ? props["alt"] : String(props["src"] ?? "Image");
        controls.push({
          kind: "handoff",
          id: `ctrl_${controls.length}`,
          label,
          mediaKind: "image",
          detail: typeof props["src"] === "string" ? props["src"] : undefined,
        });
        return;
      }

      if (el.typeName === "SecretInput" || el.typeName === "SecretLink") {
        hasMedia = true;
        const label = typeof props["label"] === "string" ? props["label"] : String(props["name"] ?? "Secret");
        controls.push({
          kind: "handoff",
          id: `ctrl_${controls.length}`,
          label,
          mediaKind: "secret",
          detail: typeof props["scope"] === "string" ? props["scope"] : undefined,
        });
        return;
      }

      if (el.typeName === "CardEmbed") {
        const idVal = String(props["id"] ?? "");
        controls.push({
          kind: "handoff",
          id: `ctrl_${controls.length}`,
          label: idVal.startsWith("#") ? idVal : `#${idVal}`,
          mediaKind: "card",
          detail: idVal,
        });
        return;
      }

      for (const val of Object.values(props)) visit(val);
    };

    visit(root);
    return { root, controls, blocks, defaults, fallbackText: displayCardRefs(trimmed), hasMedia };
  } catch {
    return { root: null, controls: [], blocks: [], defaults: {}, fallbackText: displayCardRefs(trimmed), hasMedia: false };
  }
}

export function buildSubmissionReply(
  controls: readonly OpenUiControl[],
  state: Record<string, unknown>,
  buttonLabel?: string,
  extraReply?: string,
): string {
  const parts: string[] = [];
  if (buttonLabel) parts.push(buttonLabel);
  for (const ctrl of controls) {
    if (ctrl.kind === "radio" || ctrl.kind === "select") {
      const val = state[ctrl.name];
      if (typeof val === "string" && val) {
        const match = ctrl.items.find((i) => i.value === val);
        parts.push(`${ctrl.label ?? ctrl.name.replace(/^\$/u, "")}: ${match ? match.label : val}`);
      }
    } else if (ctrl.kind === "checkbox") {
      if (state[ctrl.name]) parts.push(`${ctrl.label}: yes`);
    } else if (ctrl.kind === "input") {
      const val = state[ctrl.name];
      if (typeof val === "string" && val.trim()) {
        parts.push(`${ctrl.label ?? ctrl.name.replace(/^\$/u, "")}: ${val.trim()}`);
      }
    }
  }
  if (extraReply?.trim()) parts.push(extraReply.trim());
  return parts.join("\n") || buttonLabel || "Approved";
}
