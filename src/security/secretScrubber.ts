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
  private run(input: string, origin?: number[]): { readonly text: string; readonly redacted: number; readonly names: readonly string[] } {
    if (!input) return { text: input, redacted: 0, names: [] };
    let text = input, count = 0;
    const names = new Set<string>();
    const redact = (name: string, spans: ReadonlyArray<readonly [number, number]>) => {
      if (!spans.length) return;
      const marker = `[REDACTED:${name}]`;
      for (let i = spans.length - 1; i >= 0; i--) {
        const [start, end] = spans[i]!;
        text = text.slice(0, start) + marker + text.slice(end);
        origin?.splice(start, end - start, ...Array.from({ length: marker.length }, () => origin[start]!));
      }
      count += spans.length;
      names.add(name);
    };
    for (const { name, value } of this.store.getAllRegisteredPairs()) {
      for (const variant of [...new Set([value, value.trim(), Buffer.from(value, "utf8").toString("base64"), encodeURIComponent(value)])].filter((v) => v.length >= 6)) {
        const spans: Array<readonly [number, number]> = [];
        for (let at = text.indexOf(variant); at >= 0; at = text.indexOf(variant, at + variant.length)) spans.push([at, at + variant.length]);
        redact(name, spans);
      }
    }
    for (const [name, regex] of GENERIC_PATTERNS) {
      regex.lastIndex = 0;
      redact(name, [...text.matchAll(regex)].map((m) => [m.index!, m.index! + m[0].length] as const));
    }
    if (count > 0) { this.totalRedactions += count; this.onRedact?.({ count, names: [...names] }); }
    return { text, redacted: count, names: [...names] };
  }
  scrub(input: string) { return this.run(input); }
  scrubParts(parts: readonly string[]): string[] {
    const joined = parts.join("\n\n"), origin = Array.from({ length: joined.length }, (_, i) => i), starts: number[] = [];
    let offset = 0;
    for (const part of parts) { starts.push(offset); offset += part.length + 2; }
    const out = parts.map(() => [] as string[]);
    let block = 0;
    const { text } = this.run(joined, origin);
    for (let k = 0; k < text.length; k++) {
      const at = origin[k]!;
      while (block + 1 < parts.length && at >= starts[block + 1]!) block++;
      if (at < starts[block]! + parts[block]!.length) out[block]!.push(text[k]!);
    }
    return out.map((chars) => chars.join(""));
  }
  scrubText = (input: string) => this.scrub(input).text;
}
