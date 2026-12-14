import { useContext, createContext, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { library, additionalRules, examples } from "@openuidev/intelligent-ui-library";
import { createParser, generateSystemPrompt, type ElementNode } from "@openuidev/lang-core";
import { defineComponent } from "@openuidev/react-lang";
import { z } from "zod/v4";
import { actions } from "./actions.ts";
import { exampleShoppingList } from "./promptExamples.ts";

export const FleetOpenUiHost = createContext<{
  card?: (id: string) => ReactNode;
  saveSecret?: (scope: string, name: string, value: string) => Promise<unknown>;
  secretLink?: (scope: string, name: string) => string | undefined;
}>({});

const Video = defineComponent({
  name: "Video", description: "Playable Fleet attachment video (.webm or .mp4) with native controls.",
  props: z.object({ src: z.string(), caption: z.string().optional() }),
  component: ({ props }) => <figure data-section={props.caption ?? "Video"} className="overflow-hidden rounded-xl border border-[var(--border-subtle)]">
    <video src={props.src} controls playsInline preload="metadata" className="block h-auto max-h-72 w-full bg-black object-contain" />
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
  name: "CardEmbed", description: "Embed a live Fleet card by its tracked card ID.", props: z.object({ id: z.string() }),
  component: ({ props }) => useContext(FleetOpenUiHost).card?.(props.id) ?? null,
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
  components: { add: [Video, Diff, CardEmbed, SecretInput, SecretLink] },
  actions: { add: actions },
});

const parser = createParser(fleetOpenUiLibrary.toJSONSchema());
export const parseOpenUi = (code: string) => parser.parse(code.trim());
const hasRoot = ({ root, rootExpression }: ReturnType<typeof parseOpenUi>) => !!(root ?? rootExpression);
export const isOpenUiProgram = (code: string) => hasRoot(parseOpenUi(code));
export const openUiDeclaredState = (code: string): Record<string, unknown> => parseOpenUi(code).stateDeclarations ?? {};
export const markdownOpenUi = (text: string) => `root = Col([Markdown(${JSON.stringify(text)})])`;

const secretElements = (code: string | undefined, typeName: "SecretInput" | "SecretLink") => {
  const found: Record<string, unknown>[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === "object" && (value as ElementNode).type === "element") {
      const { props, typeName: type } = value as ElementNode;
      if (type === typeName) found.push(props);
      Object.values(props).forEach(visit);
    }
  };
  if (code) visit(parseOpenUi(code).root);
  return found;
};

export const openUiSecrets = (code: string | undefined, typeName: "SecretInput" | "SecretLink"): { scope: string; name: string }[] =>
  secretElements(code, typeName).flatMap(({ scope, name }) => typeof scope === "string" && typeof name === "string" ? [{ scope, name }] : []);

export function validateOpenUi(code: string): string | null {
  const parsed = parseOpenUi(code);
  const error = parsed.meta.errors[0]?.message;
  if (error) return `Invalid OpenUI program: ${error}`;
  if (!hasRoot(parsed)) return "OpenUI program must define a root component (e.g. root = Col([...])).";
  const inputs = secretElements(code, "SecretInput");
  if (inputs.length > 1) return "A card may contain one SecretInput. Create one card per secret.";
  return inputs.length && openUiSecrets(code, "SecretInput").length !== 1 ? "SecretInput scope and name must be literal strings." : null;
}

export function openUiText(code: string): string {
  const parts: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string" || typeof value === "number") {
      if (String(value).trim()) parts.push(String(value).trim());
    } else if (Array.isArray(value)) {
      value.forEach(collect);
    } else if (value && typeof value === "object" && (value as ElementNode).type === "element") {
      const { props, typeName } = value as ElementNode;
      if (typeName === "CardEmbed") { parts.push(String(props.id)); return; }
      for (const [key, prop] of Object.entries(props)) {
        if (/^(children|content|text|title|subtitle|label|caption|alt|headers|columns|rows|items|options|code|hunks|filename)$/u.test(key)) collect(prop);
      }
    }
  };
  collect(parseOpenUi(code).root);
  return parts.join("\n");
}

export const generateFleetOpenUiPrompt = () => generateSystemPrompt({
  library: fleetOpenUiLibrary.toSpec(),
  promptOptions: {
    bindings: true,
    additionalRules: [...additionalRules, 'For a plain reply, use root = Col([Markdown("...")]). Use CardEmbed(id) to place a live Fleet card within an answer.'],
    examples: [`Example 1: A guest stepper that rescales a shopping list, with a checklist and a copy button:\n\n${exampleShoppingList}`, ...examples.slice(1)],
  },
});
