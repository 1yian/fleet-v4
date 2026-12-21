import type { VisualAnnotation } from "../board/types.ts";
import type { ElementNode } from "@openuidev/lang-core";
import { cardKey, cardLabel, displayCardRefs } from "../board/cardIds.ts";
import { evaluatedRoot, markdownOpenUi, parseOpenUi } from "../ui/openIntelligentUi.tsx";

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
  | { readonly kind: "button"; readonly id: string; readonly label: string; readonly variant: string; readonly message?: string; readonly disabled: boolean }
  | { readonly kind: "handoff"; readonly id: string; readonly label: string; readonly mediaKind: "video" | "image" | "secret" | "card"; readonly detail?: string };

export type PinnedNote = { blockId: string; pin: VisualAnnotation };

export interface AnnotatableBlock {
  readonly id: string;
  readonly targetLabel: string;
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

function buttonMessage(action: unknown): string | undefined {
  const steps = (action as { steps?: unknown } | undefined)?.steps;
  if (!Array.isArray(steps) || steps.length !== 1) return;
  const step = steps[0];
  return step?.type === "continue_conversation" && typeof step.message === "string" ? step.message : undefined;
}

export function parseOpenUiBody(body: string | undefined, state: Record<string, unknown> = {}): ParsedOpenUi {
  const trimmed = (body ?? "").trim();
  try {
    const parsed = parseOpenUi(looksLikeOpenUi(trimmed) ? trimmed : markdownOpenUi(trimmed));
    const declaredState = parsed.stateDeclarations ?? {};
    const root = evaluatedRoot(parsed, state);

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

    const addBlock = (targetLabel: string, quote: string) => {
      const cleanLabel = targetLabel.replace(/\s+/gu, " ").trim().slice(0, 64) || `Block ${blocks.length + 1}`;
      blocks.push({
        id: `blk_${blocks.length}`,
        targetLabel: cleanLabel,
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

      if (el.typeName === "Markdown" || el.typeName === "Text" || el.typeName === "Title") {
        const label = displayCardRefs(String(props["text"] ?? ""));
        addBlock(label, label);
      } else if (el.typeName === "Card") {
        const heading = firstHeadingText(props["children"]) || `Card ${blocks.length + 1}`;
        addBlock(heading, collectQuote(props["children"]));
      } else if (el.typeName === "ListItem") {
        const title = typeof props["title"] === "string" ? displayCardRefs(props["title"]) : `Item ${blocks.length + 1}`;
        const desc = typeof props["description"] === "string" ? displayCardRefs(props["description"]) : "";
        addBlock(title, desc ? `${title} - ${desc}` : title);
      } else if (el.typeName === "Video") {
        const cap = typeof props["caption"] === "string" ? props["caption"] : String(props["src"] ?? "Video");
        addBlock(`Video: ${cap}`, cap);
      } else if (el.typeName === "Image") {
        const alt = typeof props["alt"] === "string" && props["alt"] ? props["alt"] : String(props["src"] ?? "Image");
        addBlock(`Image: ${alt}`, alt);
      } else if (el.typeName === "RadioGroup") {
        const lbl = typeof props["label"] === "string" ? props["label"] : "Decision options";
        addBlock(lbl, normalizeOptions(props["options"]).map((o) => o.label).join(" / "));
      } else if (el.typeName === "Diff") {
        const fn = typeof props["filename"] === "string" ? props["filename"] : "Diff";
        addBlock(`Diff: ${fn}`, fn);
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
        controls.push({
          kind: "button",
          id: `ctrl_${controls.length}`,
          label,
          variant: typeof props["variant"] === "string" ? props["variant"] : "primary",
          message: buttonMessage(props["action"]),
          disabled: props["disabled"] === true,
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
          label: cardLabel(cardKey(idVal)),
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
  return parts.join("\n");
}
