import type { SecretStore } from "./secretStore.ts";

const GENERIC_PATTERNS: ReadonlyArray<[string, RegExp]> = [
  ["PRIVATE_KEY", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu],
  ["ANTHROPIC_KEY", /\bsk-ant-[A-Za-z0-9_-]{20,}\b/gu],
  ["OPENAI_KEY", /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,}\b/gu],
  ["GITHUB_TOKEN", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu],
  ["GITHUB_PAT", /\bgithub_pat_[A-Za-z0-9_]{30,}\b/gu],
  ["AWS_ACCESS_KEY", /\bAKIA[0-9A-Z]{16}\b/gu],
  ["SLACK_TOKEN", /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/gu],
  ["STRIPE_KEY", /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/gu],
  ["FLEET_TOKEN", /\bflt_[A-Za-z0-9_-]{20,}\b/gu],
];

export interface RedactionEvent { readonly count: number; readonly names: readonly string[]; }

export class SecretScrubber {
  private totalRedactions = 0;
  constructor(private readonly store: SecretStore, private readonly onRedact?: (event: RedactionEvent) => void) {}
  getStats = () => ({ totalRedactions: this.totalRedactions, registeredSecrets: this.store.getAllRegisteredPairs().length });
  private variantsOf = (value: string) => [...new Set([value, value.trim(), Buffer.from(value, "utf8").toString("base64"), encodeURIComponent(value)])].filter((v) => v.length >= 6);
  scrub(input: string): { readonly text: string; readonly redacted: number; readonly names: readonly string[] } {
    if (!input) return { text: input, redacted: 0, names: [] };
    let text = input, count = 0;
    const names = new Set<string>();
    for (const { name, value } of this.store.getAllRegisteredPairs()) {
      for (const variant of this.variantsOf(value)) {
        if (!text.includes(variant)) continue;
        const parts = text.split(variant);
        count += parts.length - 1;
        text = parts.join(`[REDACTED:${name}]`);
        names.add(name);
      }
    }
    for (const [name, regex] of GENERIC_PATTERNS) {
      regex.lastIndex = 0;
      text = text.replace(regex, () => { count++; names.add(name); return `[REDACTED:${name}]`; });
    }
    if (count > 0) { this.totalRedactions += count; this.onRedact?.({ count, names: [...names] }); }
    return { text, redacted: count, names: [...names] };
  }
  scrubParts(parts: readonly string[]): string[] {
    let text = parts.join("\n\n"), origin = Array.from({ length: text.length }, (_, i) => i), count = 0;
    const starts: number[] = [], names = new Set<string>();
    let offset = 0;
    for (const part of parts) { starts.push(offset); offset += part.length + 2; }
    const display = new Uint8Array(text.length);
    parts.forEach((part, i) => display.fill(1, starts[i]!, starts[i]! + part.length));
    const redact = (name: string, spans: ReadonlyArray<readonly [number, number]>) => {
      if (!spans.length) return;
      const marker = `[REDACTED:${name}]`, texts: string[] = [], origins: number[][] = [];
      let at = 0;
      for (const [start, end] of spans) {
        let anchor = origin[start]!;
        for (let k = start; k < end; k++) if (display[origin[k]!]) { anchor = origin[k]!; break; }
        texts.push(text.slice(at, start), marker);
        origins.push(origin.slice(at, start), Array.from({ length: marker.length }, () => anchor));
        at = end;
      }
      texts.push(text.slice(at));
      origins.push(origin.slice(at));
      text = texts.join("");
      origin = origins.flat();
      count += spans.length;
      names.add(name);
    };
    if (text) {
      for (const { name, value } of this.store.getAllRegisteredPairs()) {
        for (const variant of this.variantsOf(value)) {
          const spans: Array<readonly [number, number]> = [];
          for (let found = text.indexOf(variant); found >= 0; found = text.indexOf(variant, found + variant.length)) spans.push([found, found + variant.length]);
          redact(name, spans);
        }
      }
      for (const [name, regex] of GENERIC_PATTERNS) {
        regex.lastIndex = 0;
        redact(name, [...text.matchAll(regex)].map((m) => [m.index!, m.index! + m[0].length] as const));
      }
    }
    if (count > 0) { this.totalRedactions += count; this.onRedact?.({ count, names: [...names] }); }
    const out = parts.map(() => [] as string[]);
    let block = 0;
    for (let k = 0; k < text.length; k++) {
      const from = origin[k]!;
      while (block + 1 < parts.length && from >= starts[block + 1]!) block++;
      if (from < starts[block]! + parts[block]!.length) out[block]!.push(text[k]!);
    }
    return out.map((chars) => chars.join(""));
  }
  scrubText = (input: string) => this.scrub(input).text;
}
