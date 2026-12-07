import type { SecretStore } from "./secretStore.ts";

const GENERIC_PATTERNS: ReadonlyArray<{ readonly name: string; readonly regex: RegExp }> = [
  { name: "PRIVATE_KEY", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu },
  { name: "ANTHROPIC_KEY", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/gu },
  { name: "OPENAI_KEY", regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,}\b/gu },
  { name: "GITHUB_TOKEN", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/gu },
  { name: "GITHUB_PAT", regex: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/gu },
  { name: "AWS_ACCESS_KEY", regex: /\bAKIA[0-9A-Z]{16}\b/gu },
  { name: "SLACK_TOKEN", regex: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/gu },
  { name: "STRIPE_KEY", regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/gu },
];

export interface RedactionEvent {
  readonly count: number;
  readonly names: readonly string[];
}

export class SecretScrubber {
  private readonly store: SecretStore;
  private totalRedactions = 0;
  private readonly onRedact?: (event: RedactionEvent) => void;

  constructor(store: SecretStore, onRedact?: (event: RedactionEvent) => void) {
    this.store = store;
    this.onRedact = onRedact;
  }

  getStats(): { readonly totalRedactions: number; readonly registeredSecrets: number } {
    return {
      totalRedactions: this.totalRedactions,
      registeredSecrets: this.store.getAllRegisteredPairs().length,
    };
  }

  scrub(input: string): { readonly text: string; readonly redacted: number; readonly names: readonly string[] } {
    if (!input) return { text: input, redacted: 0, names: [] };
    let text = input;
    let count = 0;
    const matchedNames = new Set<string>();

    for (const { name, value } of this.store.getAllRegisteredPairs()) {
      const variants = [
        value,
        value.trim(),
        Buffer.from(value, "utf8").toString("base64"),
        encodeURIComponent(value),
      ].filter((v, idx, arr) => v.length >= 6 && arr.indexOf(v) === idx);

      for (const variant of variants) {
        if (text.includes(variant)) {
          const parts = text.split(variant);
          count += parts.length - 1;
          text = parts.join(`[REDACTED:${name}]`);
          matchedNames.add(name);
        }
      }
    }

    for (const { name, regex } of GENERIC_PATTERNS) {
      regex.lastIndex = 0;
      text = text.replace(regex, () => {
        count += 1;
        matchedNames.add(name);
        return `[REDACTED:${name}]`;
      });
    }

    if (count > 0) {
      this.totalRedactions += count;
      this.onRedact?.({ count, names: [...matchedNames] });
    }
    return { text, redacted: count, names: [...matchedNames] };
  }

  scrubText(input: string): string {
    return this.scrub(input).text;
  }
}
