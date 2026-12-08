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

export interface RedactionEvent {
  readonly count: number;
  readonly names: readonly string[];
}

export class SecretScrubber {
  private totalRedactions = 0;

  constructor(
    private readonly store: SecretStore,
    private readonly onRedact?: (event: RedactionEvent) => void,
  ) {}

  getStats(): { readonly totalRedactions: number; readonly registeredSecrets: number } {
    return { totalRedactions: this.totalRedactions, registeredSecrets: this.store.getAllRegisteredPairs().length };
  }

  scrub(input: string): { readonly text: string; readonly redacted: number; readonly names: readonly string[] } {
    if (!input) return { text: input, redacted: 0, names: [] };
    let text = input;
    let count = 0;
    const names = new Set<string>();

    for (const { name, value } of this.store.getAllRegisteredPairs()) {
      const variants = [...new Set([value, value.trim(), Buffer.from(value, "utf8").toString("base64"), encodeURIComponent(value)])].filter((v) => v.length >= 6);
      for (const variant of variants) {
        if (text.includes(variant)) {
          const parts = text.split(variant);
          count += parts.length - 1;
          text = parts.join(`[REDACTED:${name}]`);
          names.add(name);
        }
      }
    }
    for (const [name, regex] of GENERIC_PATTERNS) {
      regex.lastIndex = 0;
      text = text.replace(regex, () => {
        count += 1;
        names.add(name);
        return `[REDACTED:${name}]`;
      });
    }
    if (count > 0) {
      this.totalRedactions += count;
      this.onRedact?.({ count, names: [...names] });
    }
    return { text, redacted: count, names: [...names] };
  }

  scrubText(input: string): string {
    return this.scrub(input).text;
  }
}
