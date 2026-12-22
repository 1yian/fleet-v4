import { cardKey, cardLabel, displayCardRefs } from "../board/cardIds.ts";
import { useContext, createContext, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { library, additionalRules, examples } from "@openuidev/intelligent-ui-library";
import { createParser, evaluateRoot, generateSystemPrompt, type ElementNode, type EvalContext } from "@openuidev/lang-core";
import { defineComponent } from "@openuidev/react-lang";
import { z } from "zod/v4";
import { SECRET_NAME_RE } from "../security/secretName.ts";
import { actions } from "./actions.ts";
import { exampleShoppingList } from "./promptExamples.ts";

export const FleetOpenUiHost = createContext<{
  card?: (id: string) => ReactNode;
  markdown?: (text: string) => ReactNode;
  saveSecret?: (scope: string, name: string, value: string) => Promise<unknown>;
  secretLink?: (scope: string, name: string) => string | undefined;
}>({});

const Markdown = library.components.Markdown!;
const FleetMarkdown: typeof Markdown = {
  ...Markdown,
  component: (input) => {
    const text = displayCardRefs(String(input.props.text ?? ""));
    const renderMarkdown = useContext(FleetOpenUiHost).markdown;
    if (renderMarkdown) return <div className="openui-intelligent-markdown min-w-0">{renderMarkdown(text)}</div>;
    return <Markdown.component {...input} props={{ ...input.props, text }} />;
  },
};

const Image = library.components.Image!;
const attachmentImagePath = /^\/api\/attachments\/[\w-]+(?:\/[\w-][\w.-]*)?$/u;
const photoRadius: Record<string, string> = {
  sm: "var(--openui-intelligent-radius-sm, 6px)", md: "var(--openui-intelligent-radius-md, 10px)",
  lg: "var(--openui-intelligent-radius-lg, 12px)", xl: "var(--openui-intelligent-radius-xl, 14px)", full: "999px",
};
const AttachmentPhoto: typeof Image.component = (input) => {
  const { src, alt, aspectRatio, radius, fit } = input.props;
  const [state, setState] = useState<"loaded" | "empty">();
  if (state === "empty") return <Image.component {...input} props={{ ...input.props, src: "" }} />;
  const style = {
    aspectRatio: typeof aspectRatio === "number" && aspectRatio > 0.2 && aspectRatio < 5 ? aspectRatio : 1.5,
    borderRadius: typeof radius === "number" ? Math.max(0, radius) : photoRadius[radius ?? "lg"],
  };
  return <div className={`openui-intelligent-photo relative grid w-full min-w-0 overflow-hidden bg-[var(--openui-intelligent-photo-empty)] ${fit === "contain" ? "openui-intelligent-photo--fit-contain" : ""}`} data-state={state} style={style}>
    <img className={`openui-intelligent-photo-image absolute inset-0 h-full w-full ${fit === "contain" ? "object-contain" : "object-cover"} ${state ? "opacity-100" : "opacity-0"} motion-safe:transition-opacity`}
      alt={typeof alt === "string" ? alt.trim() : ""} loading="lazy" referrerPolicy="same-origin" src={src}
      onLoad={() => setState("loaded")} onError={() => setState("empty")} />
  </div>;
};
const FleetImage: typeof Image = {
  ...Image,
  component: (input) => {
    const { src } = input.props;
    if (typeof src !== "string" || !attachmentImagePath.test(src) || !globalThis.location?.origin) return <Image.component {...input} />;
    return <AttachmentPhoto key={src} {...input} props={{ ...input.props, src: new URL(src, location.origin).href }} />;
  },
};

const Video = defineComponent({
  name: "Video", description: "Playable Fleet attachment video (.webm or .mp4) with native controls.",
  props: z.object({ src: z.string(), caption: z.string().optional() }),
  component: ({ props }) => <figure data-section={props.caption ?? "Video"} className="overflow-hidden rounded-xl border border-[var(--border-subtle)]">
    <video src={props.src} controls playsInline preload="metadata" className="block h-auto max-h-96 w-full bg-black object-contain" />
    {props.caption && <figcaption className="px-3 py-2 text-xs text-[var(--text-muted)]">{props.caption}</figcaption>}
  </figure>,
});

const Diff = defineComponent({
  name: "Diff", description: "Color-coded unified git diff.", props: z.object({ hunks: z.string(), filename: z.string().optional() }),
  component: ({ props }) => <div data-section={props.filename ?? "Diff"} className="min-w-0 overflow-hidden rounded-xl border border-[var(--border-subtle)]">
    <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-xs">{props.filename ?? "diff"}</div>
    <pre className="max-h-72 overflow-auto p-2 font-mono text-xs leading-relaxed">
      {props.hunks.split("\n").map((line, i) => <span key={i} className={`block ${line.startsWith("+") && !line.startsWith("+++") ? "bg-[var(--ok-soft)] text-[var(--ok)]" : line.startsWith("-") && !line.startsWith("---") ? "bg-[var(--danger-soft)] text-[var(--danger)]" : line.startsWith("@@") ? "text-[var(--info)]" : "text-[var(--text-secondary)]"}`}>{line || " "}</span>)}
    </pre>
  </div>,
});

const CardEmbed = defineComponent({
  name: "CardEmbed", description: 'Embed a live Fleet card by ID, e.g. CardEmbed("#42").', props: z.object({ id: z.union([z.string(), z.number().int()]) }),
  component: ({ props }) => useContext(FleetOpenUiHost).card?.(cardKey(props.id)) ?? null,
});

const secretProps = () => z.object({ scope: z.string(), name: z.string(), label: z.string().optional() });
const SecretInput = defineComponent({
  name: "SecretInput", description: "Write-only scoped secret paste. The value is never included in chat, actions, or OpenUI state.", props: secretProps(),
  component: ({ props: { scope, name, label = name } }) => {
    const { saveSecret } = useContext(FleetOpenUiHost);
    const [value, setValue] = useState("");
    const [status, setStatus] = useState("");
    if (!saveSecret) return null;
    return <div className="space-y-2" data-section={label}>
      <label className="block text-sm">{label}<input type="password" autoComplete="new-password" value={value} onChange={(event) => setValue(event.target.value)} className="mt-1 block w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2" /></label>
      <button type="button" disabled={!value || status === "Saving"} className="rounded-lg bg-[var(--accent-bg)] px-3 py-2 text-sm text-[var(--accent-fg)] disabled:opacity-50" onClick={() => {
        setStatus("Saving");
        void saveSecret(scope, name, value).then(() => { setValue(""); setStatus("Secret saved"); }, () => setStatus("Could not save secret"));
      }}>Save secret</button>
      {status && <p role="status" className="text-xs">{status}</p>}
    </div>;
  },
});

const SecretLink = defineComponent({
  name: "SecretLink", description: "Open an http(s) URL stored as a scoped Fleet secret without exposing it to the assistant.", props: secretProps(),
  component: ({ props: { scope, name, label = "Open link" } }) => {
    const action = useContext(FleetOpenUiHost).secretLink?.(scope, name);
    const id = useId();
    return action ? <>
      {createPortal(<form id={id} method="POST" action={action} target="_blank" rel="noopener" />, document.body)}
      <button type="submit" form={id} className="rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-sm hover:bg-[var(--bg-hover)]">{label}</button>
    </> : null;
  },
});

export const fleetOpenUiLibrary = library.extend({
  components: { add: [Video, Diff, CardEmbed, SecretInput, SecretLink], override: [FleetImage, FleetMarkdown] },
  actions: { add: actions },
});

const schema = fleetOpenUiLibrary.toJSONSchema();
const parser = createParser(schema);
export const parseOpenUi = (code: string) => parser.parse(code.trim());
type Parsed = ReturnType<typeof parseOpenUi>;

const programError = (parsed: Parsed): string | null => {
  const error = parsed.meta.errors[0]?.message;
  if (error) return `Invalid OpenUI program: ${error}`;
  if (!(parsed.root ?? parsed.rootExpression)) return "OpenUI program must define a root component (e.g. root = Col([...])).";
  if (parsed.meta.incomplete) return "OpenUI program is incomplete. Close every bracket and finish every statement.";
  if (parsed.meta.unresolved.length) return `OpenUI program uses undefined names: ${parsed.meta.unresolved.join(", ")}.`;
  return evaluatedRoot(parsed, {}) ? null : "OpenUI program renders nothing at first. Make the initial root a component.";
};

export const isOpenUiProgram = (code: string) => !programError(parseOpenUi(code));
export const looksLikeOpenUi = (text: string) => /^\s*(?:root|\$\w+)\s*=/u.test(text) || Boolean(parseOpenUi(text).rootExpression);
export const openUiDeclaredState = (code: string): Record<string, unknown> => parseOpenUi(code).stateDeclarations ?? {};
export const markdownOpenUi = (text: string) => `root = Col([Markdown(${JSON.stringify(text)})])`;

const repairChatQuotes = (code: string) => {
  if (!/^\s*root\s*=\s*(?:Col\s*\(\s*\[|Markdown\s*\(|Text\s*\()/u.test(code)) return;
  const repaired = code.replace(/(\b(?:Markdown|Text)\s*\(\s*")((?:\\.|[^\\])*?)("\s*\)(?=\s*(?:,|\]|$)))/gsu,
    (_, start, body: string, end) => start + body.replace(/\\.|"/gsu, (part) => part === '"' ? '\\"' : part) + end);
  if (repaired === code) return;
  const structure = repaired.replace(/"(?:\\.|[^"\\])*"/gsu, "");
  if (/^(?:root|Col|Markdown|Text|CardEmbed|[\s=()[\],\d])+$/u.test(structure) && isOpenUiProgram(repaired)) return repaired;
};

export function chatOpenUi(code: string): string | undefined {
  if (!isOpenUiProgram(code)) return repairChatQuotes(code);
  if (/^root = Col\(\[Markdown\("root\s*=/u.test(code)) {
    const inner = openUiText(code);
    if (markdownOpenUi(inner) === code && !isOpenUiProgram(inner)) return repairChatQuotes(inner) ?? code;
  }
  return code;
}

const SECRET_TYPES = ["SecretInput", "SecretLink"] as const;
type SecretType = typeof SECRET_TYPES[number];
const secretType = (value: unknown): value is SecretType => SECRET_TYPES.includes(value as SecretType);

const secretControls = (parsed: Parsed) => {
  const found: { type: SecretType; props: Record<string, unknown>; fixed: boolean }[] = [];
  const seen = new Set<object>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    const node = value as Record<string, unknown>;
    if (node["type"] === "element" && secretType(node["typeName"])) found.push({ type: node["typeName"], props: node["props"] as Record<string, unknown>, fixed: true });
    else if (node["k"] === "Comp" && secretType(node["name"])) found.push({ type: node["name"], props: (node["mappedProps"] ?? {}) as Record<string, unknown>, fixed: false });
    Object.values(node).forEach(visit);
  };
  visit(parsed.root);
  visit(parsed.rootExpression);
  return found;
};

const secretTarget = ({ scope, name }: Record<string, unknown>) =>
  typeof scope === "string" && typeof name === "string" && scope !== "" && scope === scope.trim() && scope !== "." && scope !== ".." && !/[/\\]/u.test(scope) && SECRET_NAME_RE.test(name) ? { scope, name } : null;

export const openUiSecrets = (code: string | undefined, type: SecretType): { scope: string; name: string }[] =>
  (code ? secretControls(parseOpenUi(code)) : []).flatMap((control) => {
    const target = control.type === type && control.fixed ? secretTarget(control.props) : null;
    return target ? [target] : [];
  });

export const sameSecretRequest = (before: string | undefined, after: string | undefined) =>
  JSON.stringify(openUiSecrets(before, "SecretInput")) === JSON.stringify(openUiSecrets(after, "SecretInput"));

export function validateOpenUi(code: string): string | null {
  const parsed = parseOpenUi(code);
  const error = programError(parsed);
  if (error) return error;
  const controls = secretControls(parsed);
  if (controls.some((control) => !control.fixed)) return "SecretInput and SecretLink cannot be conditional or computed. Place them directly in the card.";
  const invalid = controls.find((control) => !secretTarget(control.props));
  if (invalid) return `${invalid.type} needs a literal non-empty scope and a valid secret name (letters, digits and underscores).`;
  return controls.filter((control) => control.type === "SecretInput").length > 1 ? "A card may contain one SecretInput. Create one card per secret." : null;
}

export const evaluatedRoot = (parsed: Parsed, state: Record<string, unknown>): ElementNode | null => {
  const values = { ...parsed.stateDeclarations, ...state };
  const functions = Object.fromEntries(Object.entries(schema.functions ?? {}).flatMap(([name, spec]) => {
    const fn = fleetOpenUiLibrary.functions?.[name]?.fn;
    return fn ? [[name, { ...spec, fn }]] : [];
  }));
  try {
    return evaluateRoot(parsed, { ctx: { getState: (name: string) => values[name], resolveRef: () => undefined, functions, actions: schema.actions }, library: fleetOpenUiLibrary, store: null } as unknown as EvalContext);
  } catch {
    return parsed.root;
  }
};

export const evaluateOpenUi = (
  code: string,
  state: Record<string, unknown> = {},
): { readonly root: ElementNode | null; readonly values: Record<string, unknown> } => {
  const parsed = parseOpenUi(code);
  return { root: evaluatedRoot(parsed, state), values: { ...parsed.stateDeclarations, ...state } };
};

const uiText = (code: string, state: Record<string, unknown>, plan: boolean, includeEmbeds = true): string => {
  const parts: string[] = [];
  const collect = (value: unknown, literal = false) => {
    if (typeof value === "string" || typeof value === "number") {
      const text = String(value).trim();
      if (text) parts.push(plan && !literal ? displayCardRefs(text) : text);
    } else if (Array.isArray(value)) {
      value.forEach((item) => collect(item, literal));
    } else if (value && typeof value === "object" && (value as ElementNode).type === "element") {
      const { props, typeName } = value as ElementNode;
      if (typeName === "CardEmbed") { if (includeEmbeds) parts.push(cardLabel(cardKey(String(props.id)))); return; }
      if (plan && typeName === "Table") {
        const cellText = (cell: unknown) => { const start = parts.length; collect(cell); return parts.splice(start).join(" "); };
        for (const row of [props.columns, ...(Array.isArray(props.rows) ? props.rows : [])]) {
          const cells = (Array.isArray(row) ? row : [row]).map(cellText);
          if (cells.some(Boolean)) parts.push(cells.join(" | "));
        }
        return;
      }
      for (const [key, prop] of Object.entries(props)) {
        if (/^(children|content|text|title|subtitle|label|caption|alt|headers|columns|rows|items|options)$/u.test(key)) collect(prop);
        else if (/^(code|hunks|filename)$/u.test(key) || (plan && key === "src")) collect(prop, true);
      }
    }
  };
  collect(evaluatedRoot(parseOpenUi(code), state));
  return parts.join("\n");
};

export const openUiText = (code: string, state: Record<string, unknown> = {}, includeEmbeds = true): string => uiText(code, state, false, includeEmbeds);
export const openUiPlanText = (code: string, state: Record<string, unknown>): string => uiText(code, state, true);

export const generateFleetOpenUiPrompt = () => generateSystemPrompt({
  library: fleetOpenUiLibrary.toSpec(),
  promptOptions: {
    bindings: true,
    additionalRules: [
      ...additionalRules,
      'For a plain reply, use root = Col([Markdown("...")]). Use CardEmbed("#42") to place a live Fleet card within an answer.',
      'For multi-line key-value pairs, use List(ListItem) or Table instead of Row([Caption, Text]); for prose drafts, use Card([Markdown(...)]) with a CopyToClipboard button instead of Code.',
    ],
    examples: [`Example 1: A guest stepper that rescales a shopping list, with a checklist and a copy button:\n\n${exampleShoppingList}`, ...examples.slice(1)],
  },
});
