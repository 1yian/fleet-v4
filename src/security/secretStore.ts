import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SECRET_NAME_RE } from "./secretName.ts";

export interface SecretMeta { readonly scope: string; readonly name: string; readonly masked: string; readonly updatedAt: number; }
type SecretEntry = { readonly value: string; readonly updatedAt: number };
type SecretVault = Record<string, Record<string, SecretEntry>>;
const maskSecret = (v: string) => (v.length <= 4 ? "••••" : `••••${v.slice(-4)}`);
const isGroqKey = (value: unknown): value is string => typeof value === "string" && value.length <= 512 && /^gsk_[A-Za-z0-9._~+/-]+=*$/u.test(value);

export function parseSecretHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

const own = <T>(record: Record<string, T>, key: string): T | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);
const put = <T>(record: Record<string, T>, key: string, value: T) => { Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true }); };

export class SecretStore {
  readonly secretsDir: string;
  readonly vaultPath: string;
  private readonly sourcesPath: string;
  private readonly groqKeyPath: string;
  private vault: SecretVault = {};
  private sourceVault = new Map<string, SecretEntry>();
  private readonly retired = new Map<string, string>();
  private groqKey: string | undefined;
  private revision = 0;
  private readonly epoch = crypto.randomUUID();

  constructor(fleetHome: string) {
    this.secretsDir = join(fleetHome, "secrets");
    this.vaultPath = join(this.secretsDir, "vault.json");
    this.sourcesPath = join(this.secretsDir, "sources.json");
    this.groqKeyPath = join(this.secretsDir, "services.json");
    mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 });
    try { chmodSync(this.secretsDir, 0o700); } catch {}
    if (existsSync(this.vaultPath)) {
      try { const parsed = JSON.parse(readFileSync(this.vaultPath, "utf8")) as SecretVault; if (parsed && typeof parsed === "object") this.vault = parsed; } catch {}
    }
    if (existsSync(this.sourcesPath)) {
      try { const parsed = JSON.parse(readFileSync(this.sourcesPath, "utf8")) as Record<string, SecretEntry>; if (parsed && typeof parsed === "object") this.sourceVault = new Map(Object.entries(parsed)); } catch {}
    }
    if (existsSync(this.groqKeyPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.groqKeyPath, "utf8"));
        if (parsed && typeof parsed === "object" && "GROQ_API_KEY" in parsed && isGroqKey(parsed.GROQ_API_KEY)) this.groqKey = parsed.GROQ_API_KEY;
      } catch {}
    }
  }

  private persist() {
    writeFileSync(this.vaultPath, JSON.stringify(this.vault, null, 2), { mode: 0o600 });
    try { chmodSync(this.vaultPath, 0o600); } catch {}
  }

  private persistSources() {
    writeFileSync(this.sourcesPath, JSON.stringify(Object.fromEntries(this.sourceVault), null, 2), { mode: 0o600 });
    try { chmodSync(this.sourcesPath, 0o600); } catch {}
  }

  private retire(name: string, value: string) { this.retired.set(value, name); }

  setSource(name: string, value: string): SecretMeta {
    const cleanName = name.trim();
    if (!SECRET_NAME_RE.test(cleanName)) throw new Error(`Invalid secret name: ${cleanName}`);
    if (value.trim().length < 6 || value.includes("\0")) throw new Error("Use at least 6 characters for a source secret so Fleet can redact it.");
    const previous = this.sourceVault.get(cleanName), updatedAt = Date.now();
    if (previous && previous.value !== value) this.retire(cleanName, previous.value);
    this.sourceVault.set(cleanName, { value, updatedAt });
    this.persistSources();
    return { scope: "sources", name: cleanName, masked: maskSecret(value), updatedAt };
  }

  hasSource = (name: string) => this.sourceVault.has(name);

  deleteSource(name: string): boolean {
    const previous = this.sourceVault.get(name);
    if (!previous) return false;
    this.retire(name, previous.value);
    this.sourceVault.delete(name);
    this.persistSources();
    return true;
  }

  listSourceMeta = (): SecretMeta[] => [...this.sourceVault].map(([name, e]) => ({ scope: "sources", name, masked: maskSecret(e.value), updatedAt: e.updatedAt })).sort((a, b) => a.name.localeCompare(b.name));

  getSourceEnv = (): Record<string, string> => Object.fromEntries([...this.sourceVault].map(([name, e]) => [name, e.value]));

  setGroqKey(value: string | undefined) {
    if (value !== undefined && !isGroqKey(value)) throw Error("Enter a valid Groq API key beginning with gsk_.");
    const staged = `${this.groqKeyPath}.${process.pid}.tmp`;
    try {
      writeFileSync(staged, JSON.stringify({ GROQ_API_KEY: value }, null, 2), { mode: 0o600 });
      chmodSync(staged, 0o600);
      renameSync(staged, this.groqKeyPath);
    } catch (error) {
      rmSync(staged, { force: true });
      throw error;
    }
    this.groqKey = value;
    this.revision++;
  }

  getGroqKey = () => this.groqKey;

  getGroqKeyRevision = () => `${this.epoch}:${this.revision}`;

  set(scope: string, name: string, value: string): SecretMeta {
    const cleanScope = scope.trim() || "global", cleanName = name.trim();
    if (!SECRET_NAME_RE.test(cleanName)) throw new Error(`Invalid secret name: ${cleanName}`);
    const updatedAt = Date.now();
    const bucket = own(this.vault, cleanScope) ?? {};
    const previous = own(bucket, cleanName);
    if (previous && previous.value !== value) this.retire(cleanName, previous.value);
    put(bucket, cleanName, { value, updatedAt });
    put(this.vault, cleanScope, bucket);
    this.persist();
    return { scope: cleanScope, name: cleanName, masked: maskSecret(value), updatedAt };
  }

  get(scope: string, name: string): string | undefined {
    const cleanScope = scope.trim() || "global", cleanName = name.trim();
    return own(own(this.vault, cleanScope) ?? {}, cleanName)?.value;
  }

  delete(scope: string, name: string): boolean {
    const bucket = own(this.vault, scope);
    if (!bucket || !Object.hasOwn(bucket, name)) return false;
    this.retire(name, bucket[name]!.value);
    delete bucket[name];
    this.persist();
    return true;
  }

  listMeta = (scope?: string): SecretMeta[] => (scope ? [scope] : Object.keys(this.vault))
    .flatMap((s) => Object.entries(own(this.vault, s) ?? {}).map(([name, e]) => ({ scope: s, name, masked: maskSecret(e.value), updatedAt: e.updatedAt })))
    .sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name));

  getEnvForScope(scope: string): Record<string, string> {
    return Object.fromEntries(Object.entries(own(this.vault, scope) ?? {}).map(([name, entry]) => [name, entry.value]));
  }

  getEnvForRepo = (repoId: string): Record<string, string> => ({ ...this.getEnvForScope("global"), ...this.getEnvForScope(repoId) });

  getAllRegisteredPairs = () => [
    ...Object.values(this.vault).flatMap((b) => Object.entries(b).filter(([, e]) => e.value.length >= 4).map(([name, e]) => ({ name, value: e.value }))),
    ...[...this.sourceVault].map(([name, e]) => ({ name, value: e.value })),
    ...[...this.retired].filter(([value]) => value.length >= 4).map(([value, name]) => ({ name, value })),
    ...(this.groqKey ? [{ name: "GROQ_API_KEY", value: this.groqKey }] : []),
  ]
    .sort((a, b) => b.value.length - a.value.length);
}
