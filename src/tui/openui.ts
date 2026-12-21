import { createParser, evaluateRoot, markReactive, type ElementNode, type EvalContext } from "@openuidev/lang-core";
import { cardKey, cardLabel, displayCardRefs } from "../board/cardIds.ts";
import {
  BOLD,
  DIM,
  ITALIC,
  PALETTE,
  RESET,
  UNDERLINE,
  badge,
  fillLine,
  joinColumns,
  oscLink,
  padRight,
  renderInlineMarkdown,
  renderMarkdownBlock,
  renderTableLines,
  truncateAnsi,
  visWidth,
  wrapPlain,
  wrapRichText,
} from "./ansi.ts";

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
  Svg: ["children", "viewBox", "label", "width", "height"],
  Circle: ["cx", "cy", "r", "fill", "stroke", "strokeWidth", "opacity"],
  Ellipse: ["cx", "cy", "rx", "ry", "fill", "stroke", "strokeWidth", "opacity"],
  Rect: ["x", "y", "width", "height", "fill", "stroke", "strokeWidth", "opacity", "rx"],
  Line: ["x1", "y1", "x2", "y2", "stroke", "strokeWidth", "opacity"],
  Path: ["d", "fill", "stroke", "strokeWidth", "opacity"],
  Polyline: ["points", "fill", "stroke", "strokeWidth", "opacity"],
  Polygon: ["points", "fill", "stroke", "strokeWidth", "opacity"],
  SvgText: ["text", "x", "y", "size", "fill", "anchor", "weight"],
  G: ["children", "transform", "opacity"],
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

export interface RadioOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
}

export type InteractiveControl =
  | { readonly id: string; readonly kind: "radio"; readonly stateKey: string; readonly label: string; readonly options: RadioOption[] }
  | { readonly id: string; readonly kind: "input"; readonly stateKey: string; readonly label: string; readonly placeholder: string; readonly multiline: boolean }
  | { readonly id: string; readonly kind: "checkbox"; readonly stateKey: string; readonly label: string }
  | { readonly id: string; readonly kind: "select"; readonly stateKey: string; readonly label: string; readonly options: RadioOption[] }
  | { readonly id: string; readonly kind: "button"; readonly label: string; readonly message: string; readonly url?: string; readonly color?: string; readonly disabled?: boolean };

export interface EvaluatedOpenUi {
  readonly root: ElementNode | null;
  readonly declaredState: Record<string, unknown>;
  readonly controls: InteractiveControl[];
  readonly hasMedia: boolean;
  readonly hasSecret: boolean;
  readonly videoCount: number;
  readonly error?: string;
}

function reactiveTarget(val: unknown): string | null {
  if (val && typeof val === "object" && "__reactive" in val && "target" in val && typeof (val as { target?: unknown }).target === "string") {
    return (val as { target: string }).target;
  }
  return null;
}

function normalizeOptions(raw: unknown): RadioOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): RadioOption[] => {
    if (typeof item === "string" || typeof item === "number") {
      return [{ value: String(item), label: String(item) }];
    }
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const value = String(obj["value"] ?? obj["label"] ?? "");
      const label = String(obj["label"] ?? obj["value"] ?? "");
      const description = typeof obj["description"] === "string" ? obj["description"] : undefined;
      return [{ value, label, description }];
    }
    return [];
  });
}

function parseButtonAction(raw: unknown): { message: string; url?: string } {
  if (raw && typeof raw === "object") {
    const steps = (raw as { steps?: unknown }).steps;
    if (Array.isArray(steps)) {
      for (const step of steps) {
        if (!step || typeof step !== "object") continue;
        const s = step as Record<string, unknown>;
        if (s["type"] === "continue_conversation" && typeof s["message"] === "string") return { message: s["message"] };
        if (s["type"] === "open_url" && typeof s["url"] === "string") return { message: "", url: s["url"] };
      }
    }
  }
  return { message: "Submit" };
}

export function looksLikeOpenUi(text: string): boolean {
  const trimmed = text.trim();
  return /^\s*(?:root|\$\w+)\s*=/u.test(trimmed);
}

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

export function evaluateOpenUiProgram(code: string, state: Record<string, unknown> = {}): EvaluatedOpenUi {
  try {
    const parsed = parser.parse(code.trim());
    const declaredState = (parsed.stateDeclarations ?? {}) as Record<string, unknown>;
    const values: Record<string, unknown> = { ...declaredState, ...state };
    const functions = Object.fromEntries(
      Object.entries(CORE_FUNCTIONS).map(([name, fn]) => [name, { fn }]),
    );
    const fakeLib = {
      components: TUI_COMPONENTS_LIB,
      functions,
    };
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

    const controls: InteractiveControl[] = [];
    let hasMedia = false;
    let hasSecret = false;
    let videoCount = 0;

    const visit = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach(visit);
        return;
      }
      if ((node as ElementNode).type !== "element") return;
      const el = node as ElementNode;
      const props = el.props as Record<string, unknown>;
      if (el.typeName === "Video") { hasMedia = true; videoCount += 1; }
      if (el.typeName === "Image" || el.typeName === "Chart") hasMedia = true;
      if (el.typeName === "SecretInput" || el.typeName === "SecretLink") hasSecret = true;

      if (el.typeName === "RadioGroup") {
        const key = reactiveTarget(props["value"]) ?? `$radio_${controls.length}`;
        controls.push({
          id: `ctrl-${controls.length}`,
          kind: "radio",
          stateKey: key,
          label: typeof props["label"] === "string" ? props["label"] : "Select option",
          options: normalizeOptions(props["options"]),
        });
      } else if (el.typeName === "Input" || el.typeName === "TextArea") {
        const key = reactiveTarget(props["value"]) ?? `$input_${controls.length}`;
        controls.push({
          id: `ctrl-${controls.length}`,
          kind: "input",
          stateKey: key,
          label: typeof props["label"] === "string" ? props["label"] : "Input",
          placeholder: typeof props["placeholder"] === "string" ? props["placeholder"] : "",
          multiline: el.typeName === "TextArea",
        });
      } else if (el.typeName === "Checkbox") {
        const key = reactiveTarget(props["checked"]) ?? `$check_${controls.length}`;
        controls.push({
          id: `ctrl-${controls.length}`,
          kind: "checkbox",
          stateKey: key,
          label: typeof props["label"] === "string" ? props["label"] : "Toggle",
        });
      } else if (el.typeName === "Select" || el.typeName === "SegmentedControl") {
        const key = reactiveTarget(props["value"]) ?? `$select_${controls.length}`;
        controls.push({
          id: `ctrl-${controls.length}`,
          kind: "select",
          stateKey: key,
          label: typeof props["label"] === "string" ? props["label"] : "Choice",
          options: normalizeOptions(props["options"]),
        });
      } else if (el.typeName === "Button") {
        const parsedAction = parseButtonAction(props["action"]);
        controls.push({
          id: `ctrl-${controls.length}`,
          kind: "button",
          label: typeof props["label"] === "string" ? props["label"] : "Submit",
          message: parsedAction.message,
          url: parsedAction.url,
          color: typeof props["color"] === "string" ? props["color"] : undefined,
          disabled: Boolean(props["disabled"]),
        });
      }

      for (const [k, v] of Object.entries(props)) {
        if (k === "children" || k === "items" || k === "content" || k === "trigger") visit(v);
      }
    };
    visit(root);

    return { root, declaredState, controls, hasMedia, hasSecret, videoCount };
  } catch (err) {
    return {
      root: null,
      declaredState: {},
      controls: [],
      hasMedia: false,
      hasSecret: false,
      videoCount: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface RenderOpenUiOptions {
  readonly width: number;
  readonly state: Record<string, unknown>;
  readonly focusedControlIndex?: number;
  readonly editingControl?: boolean;
  readonly interactive?: boolean;
  readonly cardLookup?: (id: string) => { readonly title: string; readonly status: string } | undefined;
}

export interface RenderedOpenUi {
  readonly lines: string[];
  readonly controlLineOffsets: number[];
}

function isEl(v: unknown): v is ElementNode {
  return Boolean(v && typeof v === "object" && (v as ElementNode).type === "element");
}

function plainText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return displayCardRefs(String(node));
  if (Array.isArray(node)) return node.map(plainText).filter(Boolean).join(" ");
  if (!isEl(node)) return "";
  const p = node.props as Record<string, unknown>;
  if (node.typeName === "Link") return `${String(p["text"] ?? p["url"] ?? "")}`;
  if (node.typeName === "Badge") return `[${String(p["text"] ?? "")}]`;
  if (typeof p["text"] === "string") return displayCardRefs(p["text"]);
  if (typeof p["label"] === "string") return displayCardRefs(p["label"]);
  if (p["children"]) return plainText(p["children"]);
  return "";
}

function renderInlineEl(node: ElementNode): string {
  const p = node.props as Record<string, unknown>;
  switch (node.typeName) {
    case "Badge":
      return badge(displayCardRefs(String(p["text"] ?? "")), typeof p["color"] === "string" ? p["color"] : undefined);
    case "Caption":
      return `${PALETTE.fgMuted}${displayCardRefs(String(p["text"] ?? ""))}${RESET}`;
    case "Label":
      return `${BOLD}${PALETTE.fgSecondary}${displayCardRefs(String(p["text"] ?? ""))}${RESET}`;
    case "Text": {
      const color = p["color"] === "muted" ? PALETTE.fgMuted : p["color"] === "secondary" ? PALETTE.fgSecondary : PALETTE.fgText;
      return renderInlineMarkdown(displayCardRefs(String(p["text"] ?? "")), color);
    }
    case "Title":
      return `${BOLD}${PALETTE.fgWhite}${displayCardRefs(String(p["text"] ?? ""))}${RESET}`;
    case "Link": {
      const label = displayCardRefs(String(p["text"] ?? p["url"] ?? "Link"));
      const url = String(p["url"] ?? "");
      return url ? oscLink(url, `${UNDERLINE}${PALETTE.fgAccent}${label}${RESET}`) : `${PALETTE.fgAccent}${label}${RESET}`;
    }
    default:
      return `${PALETTE.fgText}${plainText(node)}${RESET}`;
  }
}

export function renderOpenUiToLines(evaluated: EvaluatedOpenUi, opts: RenderOpenUiOptions): RenderedOpenUi {
  const controlLineOffsets: number[] = [];
  let ctrlIdx = 0;

  if (!evaluated.root) {
    return {
      lines: evaluated.error ? [`${PALETTE.fgDanger}OpenUI parse error: ${evaluated.error}${RESET}`] : [],
      controlLineOffsets,
    };
  }

  const state = { ...evaluated.declaredState, ...opts.state };
  const focusedIdx = opts.interactive ? (opts.focusedControlIndex ?? -1) : -1;

  const renderNode = (node: unknown, width: number, baseOffset: number): string[] => {
    const w = Math.max(16, width);
    if (typeof node === "string" || typeof node === "number") {
      return wrapRichText(displayCardRefs(String(node)), w, PALETTE.fgText);
    }
    if (Array.isArray(node)) {
      const out: string[] = [];
      for (const child of node) {
        const sub = renderNode(child, w, baseOffset + out.length);
        out.push(...sub);
      }
      return out;
    }
    if (!isEl(node)) return [];

    const p = node.props as Record<string, unknown>;
    switch (node.typeName) {
      case "Col":
      case "Box":
      case "Form": {
        const children = Array.isArray(p["children"]) ? p["children"] : p["children"] ? [p["children"]] : [];
        const gap = node.typeName === "Form" ? 1 : Number(p["gap"] ?? 1) > 0 ? 1 : 0;
        const out: string[] = [];
        children.forEach((child, idx) => {
          const sub = renderNode(child, w, baseOffset + out.length);
          if (!sub.length) return;
          if (out.length && gap > 0 && idx > 0 && out[out.length - 1] !== "") out.push("");
          out.push(...sub);
        });
        return out;
      }

      case "Grid": {
        const children = Array.isArray(p["children"]) ? p["children"] : [];
        const out: string[] = [];
        children.forEach((child, idx) => {
          if (idx > 0 && out.length) out.push("");
          out.push(...renderNode(child, w, baseOffset + out.length));
        });
        return out;
      }

      case "Card": {
        const children = Array.isArray(p["children"]) ? p["children"] : [];
        const innerW = Math.max(12, w - 4);
        const body: string[] = [];
        children.forEach((child, idx) => {
          const sub = renderNode(child, innerW, baseOffset + 1 + body.length);
          if (!sub.length) return;
          if (body.length && idx > 0 && body[body.length - 1] !== "") body.push("");
          body.push(...sub);
        });
        const cardBg = p["variant"] === "soft" ? PALETTE.bgSurface : PALETTE.bgCanvas;
        const out: string[] = [`${PALETTE.fgBorder}╭${"─".repeat(Math.max(2, w - 2))}╮${RESET}`];
        for (const line of body) {
          out.push(`${PALETTE.fgBorder}│${RESET}${fillLine(` ${line} `, w - 2, cardBg)}${PALETTE.fgBorder}│${RESET}`);
        }
        out.push(`${PALETTE.fgBorder}╰${"─".repeat(Math.max(2, w - 2))}╯${RESET}`);
        return out;
      }

      case "Row": {
        const children = Array.isArray(p["children"]) ? p["children"] : [];
        const spacerIdx = children.findIndex((c) => isEl(c) && c.typeName === "Spacer");
        if (spacerIdx >= 0) {
          const leftEls = children.slice(0, spacerIdx).filter(isEl);
          const rightEls = children.slice(spacerIdx + 1).filter(isEl);
          const leftStr = leftEls.map(renderInlineEl).join(" ");
          const rightPlain = rightEls.map(plainText).join(" ");
          const rightStyled = rightEls.map(renderInlineEl).join(" ");
          const lw = visWidth(leftStr);
          if (lw + 2 + visWidth(rightStyled) <= w) {
            return [joinColumns(leftStr, rightStyled, w)];
          }
          if (lw > 18) {
            return [
              `${BOLD}${PALETTE.fgSecondary}${leftEls.map(plainText).join(" ")}${RESET}`,
              ...wrapRichText(rightPlain, Math.max(12, w - 2), PALETTE.fgText).map((wl) => `  ${wl}`),
            ];
          }
          const keyW = Math.min(Math.max(lw, 14), Math.floor(w * 0.3));
          const valW = Math.max(12, w - keyW - 2);
          const wrapped = wrapRichText(rightPlain, valW, PALETTE.fgText);
          return wrapped.map((wl, i) =>
            i === 0 ? `${padRight(leftStr, keyW)}  ${wl}` : `${" ".repeat(keyW + 2)}${wl}`,
          );
        }

        const items = children.filter(isEl).map(renderInlineEl);
        if (!items.length) return [];
        const lines: string[] = [];
        let cur = "";
        let curW = 0;
        for (const item of items) {
          const iw = visWidth(item);
          if (curW > 0 && curW + 1 + iw > w) {
            lines.push(cur);
            cur = item;
            curW = iw;
          } else {
            cur = curW > 0 ? `${cur} ${item}` : item;
            curW = curW > 0 ? curW + 1 + iw : iw;
          }
        }
        if (cur) lines.push(cur);
        return lines;
      }

      case "Divider":
        return [`${PALETTE.fgBorder}${"─".repeat(w)}${RESET}`];

      case "Spacer":
        return [""];

      case "Title": {
        const txt = displayCardRefs(String(p["text"] ?? ""));
        const sz = String(p["size"] ?? "md");
        const color = sz === "xl" || sz === "lg" ? `${BOLD}${PALETTE.fgWhite}` : `${BOLD}${PALETTE.fgAccentSoft}`;
        return wrapPlain(txt, w).map((l) => `${color}${l}${RESET}`);
      }

      case "Text": {
        const txt = displayCardRefs(String(p["text"] ?? ""));
        const color = p["color"] === "muted" ? PALETTE.fgMuted : p["color"] === "secondary" ? PALETTE.fgSecondary : PALETTE.fgText;
        return wrapRichText(txt, w, color);
      }

      case "Caption":
        return wrapPlain(displayCardRefs(String(p["text"] ?? "")), w).map((l) => `${PALETTE.fgMuted}${l}${RESET}`);

      case "Label":
        return wrapPlain(displayCardRefs(String(p["text"] ?? "")), w).map((l) => `${BOLD}${PALETTE.fgSecondary}${l}${RESET}`);

      case "Badge":
        return [badge(displayCardRefs(String(p["text"] ?? "")), typeof p["color"] === "string" ? p["color"] : undefined)];

      case "Link": {
        const label = displayCardRefs(String(p["text"] ?? p["url"] ?? "Link"));
        const url = String(p["url"] ?? "");
        const rendered = url ? oscLink(url, `${UNDERLINE}${PALETTE.fgAccent}${label}${RESET}`) : `${PALETTE.fgAccent}${label}${RESET}`;
        return [rendered];
      }

      case "Markdown":
        return renderMarkdownBlock(displayCardRefs(String(p["text"] ?? "")), w, PALETTE.fgText);

      case "Quote": {
        const lines = wrapRichText(displayCardRefs(String(p["text"] ?? "")), w - 3, PALETTE.fgSecondary).map(
          (l) => `${PALETTE.fgAccent}▎${RESET} ${ITALIC}${l}${RESET}`,
        );
        if (typeof p["cite"] === "string" && p["cite"]) {
          lines.push(`${PALETTE.fgMuted}  - ${p["cite"]}${RESET}`);
        }
        return lines;
      }

      case "Code": {
        const lang = typeof p["language"] === "string" ? p["language"] : "";
        return renderMarkdownBlock(`\`\`\`${lang}\n${String(p["code"] ?? "")}\n\`\`\``, w);
      }

      case "List": {
        const items = Array.isArray(p["items"]) ? p["items"] : [];
        const markerMode = String(p["marker"] ?? "bullet");
        const out: string[] = [];
        items.forEach((item, idx) => {
          if (!isEl(item)) {
            out.push(...wrapRichText(`• ${plainText(item)}`, w, PALETTE.fgText));
            return;
          }
          const ip = item.props as Record<string, unknown>;
          const bullet = markerMode === "none" ? "" : markerMode === "number" ? `${idx + 1}. ` : "• ";
          const title = typeof ip["title"] === "string" ? displayCardRefs(ip["title"]) : "";
          const desc = typeof ip["description"] === "string" ? displayCardRefs(ip["description"]) : "";
          const indent = bullet ? " ".repeat(visWidth(bullet)) : "";
          if (title) {
            const firstLines = wrapPlain(title, Math.max(10, w - visWidth(bullet)));
            firstLines.forEach((fl, li) => {
              out.push(li === 0 ? `${PALETTE.fgAccent}${bullet}${RESET}${BOLD}${PALETTE.fgWhite}${fl}${RESET}` : `${indent}${BOLD}${PALETTE.fgWhite}${fl}${RESET}`);
            });
          }
          if (desc) {
            const descLines = wrapRichText(desc, Math.max(10, w - indent.length), PALETTE.fgSecondary);
            descLines.forEach((dl) => out.push(`${indent}${dl}`));
          }
          if (idx < items.length - 1) out.push("");
        });
        return out;
      }

      case "Table": {
        const cols = Array.isArray(p["columns"]) ? p["columns"].map(plainText) : [];
        const rows = Array.isArray(p["rows"])
          ? p["rows"].map((r) => (Array.isArray(r) ? r.map(plainText) : [plainText(r)]))
          : [];
        return renderTableLines(cols, rows, w);
      }

      case "Video":
      case "Image": {
        const isVideo = node.typeName === "Video";
        const caption = String(p["caption"] ?? p["alt"] ?? p["src"] ?? (isVideo ? "Recording" : "Image"));
        const icon = isVideo ? "▶ VIDEO" : "▣ IMAGE";
        const left = `${PALETTE.bgBadgePurple}${PALETTE.fgPurple} ${icon} ${RESET} ${BOLD}${PALETTE.fgText}${caption}${RESET}`;
        const right = `${PALETTE.fgAccent}[o] Open in Web UI${RESET}`;
        return [
          `${PALETTE.fgBorderStrong}┌${"─".repeat(Math.max(2, w - 2))}┐${RESET}`,
          `${PALETTE.fgBorderStrong}│${RESET}${fillLine(` ${joinColumns(left, right, Math.max(10, w - 4))} `, w - 2, PALETTE.bgElevated)}${PALETTE.fgBorderStrong}│${RESET}`,
          `${PALETTE.fgBorderStrong}└${"─".repeat(Math.max(2, w - 2))}┘${RESET}`,
        ];
      }

      case "Diff": {
        const filename = String(p["filename"] ?? "diff");
        const hunks = String(p["hunks"] ?? "").split("\n").slice(0, 36);
        const out: string[] = [
          `${PALETTE.fgBorder}╭─ ${BOLD}${PALETTE.fgAccentSoft}${filename}${RESET} ${PALETTE.fgBorder}${"─".repeat(Math.max(1, w - visWidth(filename) - 5))}╮${RESET}`,
        ];
        for (const hl of hunks) {
          const lineBg = hl.startsWith("+") && !hl.startsWith("+++")
            ? PALETTE.bgDiffAdd
            : hl.startsWith("-") && !hl.startsWith("---")
              ? PALETTE.bgDiffDel
              : PALETTE.bgCanvas;
          const lineFg = hl.startsWith("+") && !hl.startsWith("+++")
            ? PALETTE.fgOk
            : hl.startsWith("-") && !hl.startsWith("---")
              ? PALETTE.fgDanger
              : hl.startsWith("@@")
                ? PALETTE.fgAccent
                : PALETTE.fgSecondary;
          out.push(`${PALETTE.fgBorder}│${RESET}${fillLine(` ${lineFg}${hl}${RESET}`, w - 2, lineBg)}${PALETTE.fgBorder}│${RESET}`);
        }
        out.push(`${PALETTE.fgBorder}╰${"─".repeat(Math.max(2, w - 2))}╯${RESET}`);
        return out;
      }

      case "CardEmbed": {
        const cid = cardKey(String(p["id"] ?? ""));
        const info = opts.cardLookup?.(cid);
        const label = cardLabel(cid);
        const title = info ? displayCardRefs(info.title) : `Card ${label}`;
        const status = info ? badge(info.status, info.status === "Waiting on captain" ? "warning" : info.status === "Running" ? "info" : "neutral") : "";
        const left = `${PALETTE.fgAccent}◆ ${BOLD}${label}${RESET} ${PALETTE.fgText}${title}${RESET}`;
        return [
          `${PALETTE.fgBorderFocus}╭${"─".repeat(Math.max(2, w - 2))}╮${RESET}`,
          `${PALETTE.fgBorderFocus}│${RESET}${fillLine(` ${joinColumns(left, status, Math.max(10, w - 4))} `, w - 2, PALETTE.bgSurface)}${PALETTE.fgBorderFocus}│${RESET}`,
          `${PALETTE.fgBorderFocus}╰${"─".repeat(Math.max(2, w - 2))}╯${RESET}`,
        ];
      }

      case "SecretInput":
      case "SecretLink": {
        const label = String(p["label"] ?? p["name"] ?? "Secret");
        const scope = String(p["scope"] ?? "");
        const left = `${PALETTE.fgWarn}🔒 ${BOLD}${label}${RESET} ${PALETTE.fgMuted}(${scope})${RESET}`;
        const right = `${PALETTE.fgAccent}[o] Secure entry in Web UI${RESET}`;
        return [
          `${PALETTE.fgWarn}┌${"─".repeat(Math.max(2, w - 2))}┐${RESET}`,
          `${PALETTE.fgWarn}│${RESET}${fillLine(` ${joinColumns(left, right, Math.max(10, w - 4))} `, w - 2, PALETTE.bgElevated)}${PALETTE.fgWarn}│${RESET}`,
          `${PALETTE.fgWarn}└${"─".repeat(Math.max(2, w - 2))}┘${RESET}`,
        ];
      }

      case "RadioGroup": {
        const myIdx = ctrlIdx++;
        controlLineOffsets[myIdx] = baseOffset;
        const focused = myIdx === focusedIdx;
        const key = reactiveTarget(p["value"]) ?? `$radio_${myIdx}`;
        const selectedVal = String(state[key] ?? "");
        const label = typeof p["label"] === "string" ? p["label"] : "Select option";
        const options = normalizeOptions(p["options"]);
        const out: string[] = [];
        const focusTag = focused ? ` ${PALETTE.bgBadgeInfo}${PALETTE.fgAccentSoft} ↑/↓ pick · Tab next ${RESET}` : "";
        out.push(`${focused ? `${BOLD}${PALETTE.fgAccent}` : `${BOLD}${PALETTE.fgText}`}${label}${RESET}${focusTag}`);
        const innerW = Math.max(12, w - 4);
        options.forEach((opt) => {
          const isSelected = opt.value === selectedVal;
          const borderColor = focused && isSelected ? PALETTE.fgBorderFocus : isSelected ? PALETTE.fgAccent : PALETTE.fgBorder;
          const rowBg = isSelected ? PALETTE.bgSelected : PALETTE.bgSurface;
          const radioGlyph = isSelected ? `${PALETTE.fgAccent}◉${RESET}` : `${PALETTE.fgMuted}○${RESET}`;
          const titleLines = wrapPlain(displayCardRefs(opt.label), Math.max(10, innerW - 3));
          out.push(`${borderColor}╭${"─".repeat(Math.max(2, w - 2))}╮${RESET}`);
          titleLines.forEach((tl, ti) => {
            const prefix = ti === 0 ? `${radioGlyph} ` : "  ";
            const styled = isSelected ? `${BOLD}${PALETTE.fgWhite}${tl}${RESET}` : `${PALETTE.fgText}${tl}${RESET}`;
            out.push(`${borderColor}│${RESET}${fillLine(` ${prefix}${styled}`, w - 2, rowBg)}${borderColor}│${RESET}`);
          });
          if (opt.description) {
            for (const dl of wrapRichText(displayCardRefs(opt.description), Math.max(10, innerW - 3), PALETTE.fgSecondary)) {
              out.push(`${borderColor}│${RESET}${fillLine(`   ${dl}`, w - 2, rowBg)}${borderColor}│${RESET}`);
            }
          }
          out.push(`${borderColor}╰${"─".repeat(Math.max(2, w - 2))}╯${RESET}`);
        });
        return out;
      }

      case "Input":
      case "TextArea": {
        const myIdx = ctrlIdx++;
        controlLineOffsets[myIdx] = baseOffset;
        const focused = myIdx === focusedIdx;
        const editing = focused && Boolean(opts.editingControl);
        const key = reactiveTarget(p["value"]) ?? `$input_${myIdx}`;
        const curVal = String(state[key] ?? "");
        const label = typeof p["label"] === "string" ? p["label"] : "Input";
        const placeholder = typeof p["placeholder"] === "string" ? p["placeholder"] : "";
        const bc = editing ? PALETTE.fgOk : focused ? PALETTE.fgBorderFocus : PALETTE.fgBorder;
        const hint = editing
          ? ` ${PALETTE.bgBadgeOk}${PALETTE.fgOk} TYPING · Esc done ${RESET}`
          : focused
            ? ` ${PALETTE.bgBadgeInfo}${PALETTE.fgAccentSoft} Enter to type · Tab next ${RESET}`
            : "";
        const out: string[] = [
          `${focused ? `${BOLD}${PALETTE.fgAccent}` : `${BOLD}${PALETTE.fgSecondary}`}${label}${RESET}${hint}`,
          `${bc}╭${"─".repeat(Math.max(2, w - 2))}╮${RESET}`,
        ];
        const innerW = Math.max(10, w - 4);
        if (curVal) {
          const shown = editing ? `${curVal}█` : curVal;
          for (const line of wrapPlain(shown, innerW)) {
            out.push(`${bc}│${RESET}${fillLine(` ${PALETTE.fgWhite}${line}${RESET}`, w - 2, PALETTE.bgInput)}${bc}│${RESET}`);
          }
        } else {
          const ph = editing ? `${PALETTE.fgWhite}█${RESET} ${DIM}${PALETTE.fgMuted}${placeholder}${RESET}` : `${DIM}${PALETTE.fgMuted}${placeholder || "Empty"}${RESET}`;
          out.push(`${bc}│${RESET}${fillLine(` ${truncateAnsi(ph, innerW)}`, w - 2, PALETTE.bgInput)}${bc}│${RESET}`);
        }
        out.push(`${bc}╰${"─".repeat(Math.max(2, w - 2))}╯${RESET}`);
        return out;
      }

      case "Checkbox": {
        const myIdx = ctrlIdx++;
        controlLineOffsets[myIdx] = baseOffset;
        const focused = myIdx === focusedIdx;
        const key = reactiveTarget(p["checked"]) ?? `$check_${myIdx}`;
        const checked = Boolean(state[key]);
        const label = typeof p["label"] === "string" ? p["label"] : "Toggle";
        const box = checked ? `${PALETTE.fgOk}[✓]${RESET}` : `${PALETTE.fgMuted}[ ]${RESET}`;
        const bar = focused ? `${PALETTE.fgAccent}▎ ${RESET}` : "  ";
        return [`${bar}${box} ${focused ? `${BOLD}${PALETTE.fgWhite}` : PALETTE.fgText}${label}${RESET}`];
      }

      case "Select":
      case "SegmentedControl": {
        const myIdx = ctrlIdx++;
        controlLineOffsets[myIdx] = baseOffset;
        const focused = myIdx === focusedIdx;
        const key = reactiveTarget(p["value"]) ?? `$select_${myIdx}`;
        const selectedVal = String(state[key] ?? "");
        const options = normalizeOptions(p["options"]);
        const label = typeof p["label"] === "string" ? p["label"] : "";
        const pills = options.map((opt) =>
          opt.value === selectedVal
            ? `${PALETTE.bgButtonPrimary}${BOLD}${PALETTE.fgDark} ${opt.label} ${RESET}`
            : `${PALETTE.bgBadgeNeutral}${PALETTE.fgSecondary} ${opt.label} ${RESET}`,
        );
        const out: string[] = [];
        if (label) out.push(`${focused ? `${BOLD}${PALETTE.fgAccent}` : `${BOLD}${PALETTE.fgSecondary}`}${label}${RESET}`);
        out.push(`${focused ? `${PALETTE.fgAccent}▎ ${RESET}` : ""}${pills.join(" ")}`);
        return out;
      }

      case "Button": {
        const myIdx = ctrlIdx++;
        controlLineOffsets[myIdx] = baseOffset;
        const focused = myIdx === focusedIdx;
        const label = String(p["label"] ?? "Submit");
        const isPrimary = p["color"] === "primary" || p["variant"] === "solid" || !p["variant"];
        const btnBg = isPrimary
          ? focused ? PALETTE.bgButtonPrimaryFocus : PALETTE.bgButtonPrimary
          : focused ? PALETTE.bgSelected : PALETTE.bgButtonSecondary;
        const btnFg = isPrimary ? `${BOLD}${PALETTE.fgDark}` : `${BOLD}${PALETTE.fgText}`;
        const glyph = focused ? "▶ " : "";
        const hint = focused ? `  ${PALETTE.fgAccent}↵ Enter to submit${RESET}` : "";
        return [`${btnBg}${btnFg}  ${glyph}${label}  ${RESET}${hint}`];
      }

      default: {
        const txt = plainText(node);
        return txt ? wrapRichText(txt, w, PALETTE.fgSecondary) : [];
      }
    }
  };

  const lines = renderNode(evaluated.root, opts.width, 0);
  return { lines, controlLineOffsets };
}
