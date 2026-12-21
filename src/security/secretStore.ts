import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SECRET_NAME_RE } from "./secretName.ts";

export interface SecretMeta { readonly scope: string; readonly name: string; readonly masked: string; readonly updatedAt: number; }
type SecretEntry = { readonly value: string; readonly updatedAt: number };
type SecretVault = Record<string, Record<string, SecretEntry>>;
const maskSecret = (v: string) => (v.length <= 4 ? "••••" : `••••${v.slice(-4)}`);
const isGroqKey = (value: unknown): value is string => typeof value === "string" && value.length <= 512 && /^gsk_[A-Za-z0-9._~+/-]+=*$/u.test(value);
const isDiscordToken = (value: unknown): value is string => typeof value === "string" && value.length >= 20 && value.length <= 512 && !/\s/u.test(value) && !LONE_SURROGATE.test(value);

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

export class SecretInputError extends Error {}
const RESERVED_ENV_NAME = /^(?:PATH|FLEET_.*)$/u;
function writeAtomic(path: string, content: string) {
  const staged = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(staged, content, { mode: 0o600 });
    chmodSync(staged, 0o600);
    renameSync(staged, path);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }
}
const LONE_SURROGATE = /\p{Surrogate}/u;
const own = <T>(record: Record<string, T>, key: string): T | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);
const put = <T>(record: Record<string, T>, key: string, value: T) => { Object.defineProperty(record, key, { value, enumerable: true, writable: true, configurable: true }); };

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function loadVault(path: string): SecretVault {
  const vault: SecretVault = {};
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch {}
  if (!isRecord(parsed)) {
    console.warn("Ignoring unreadable or invalid vault.json");
    return vault;
  }
  let skipped = 0;
  for (const [scope, entries] of Object.entries(parsed)) {
    if (!isRecord(entries)) { skipped++; continue; }
    const bucket: Record<string, SecretEntry> = {};
    for (const [name, entry] of Object.entries(entries)) {
      if (!SECRET_NAME_RE.test(name) || !isRecord(entry) || typeof entry.value !== "string" || LONE_SURROGATE.test(entry.value)
        || typeof entry.updatedAt !== "number" || !Number.isFinite(entry.updatedAt)) {
        skipped++;
        continue;
      }
      put(bucket, name, { value: entry.value, updatedAt: entry.updatedAt });
    }
    put(vault, scope, bucket);
  }
  if (skipped) console.warn(`vault.json: skipped ${skipped} malformed scopes or secret entries`);
  return vault;
}

export class SecretStore {
  readonly secretsDir: string;
  readonly vaultPath: string;
  private readonly sourcesPath: string;
  private readonly servicesPath: string;
  private vault: SecretVault = {};
  private sourceVault = new Map<string, SecretEntry>();
  private readonly leases = new Set<ReadonlyArray<{ readonly name: string; readonly value: string }>>();
  private groqKey: string | undefined;
  private discordToken: string | undefined;
  private revision = 0;
  private readonly epoch = crypto.randomUUID();

  constructor(fleetHome: string) {
    this.secretsDir = join(fleetHome, "secrets");
    this.vaultPath = join(this.secretsDir, "vault.json");
    this.sourcesPath = join(this.secretsDir, "sources.json");
    this.servicesPath = join(this.secretsDir, "services.json");
    mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 });
    try { chmodSync(this.secretsDir, 0o700); } catch {}
    if (existsSync(this.vaultPath)) this.vault = loadVault(this.vaultPath);
    if (existsSync(this.sourcesPath)) {
      try { const parsed = JSON.parse(readFileSync(this.sourcesPath, "utf8")) as Record<string, SecretEntry>; if (parsed && typeof parsed === "object") this.sourceVault = new Map(Object.entries(parsed)); } catch {}
    }
    if (existsSync(this.servicesPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.servicesPath, "utf8"));
        if (parsed && typeof parsed === "object") {
          if ("GROQ_API_KEY" in parsed && isGroqKey(parsed.GROQ_API_KEY)) this.groqKey = parsed.GROQ_API_KEY;
          if ("DISCORD_BOT_TOKEN" in parsed && isDiscordToken(parsed.DISCORD_BOT_TOKEN)) this.discordToken = parsed.DISCORD_BOT_TOKEN;
        }
      } catch {}
    }
  }

  private persist() { writeAtomic(this.vaultPath, JSON.stringify(this.vault, null, 2)); }

  private commitSources(next: Map<string, SecretEntry>) {
    writeAtomic(this.sourcesPath, JSON.stringify(Object.fromEntries(next), null, 2));
    this.sourceVault = next;
  }

  lease(env: Record<string, string>): () => void {
    const pairs = Object.entries(env).map(([name, value]) => ({ name, value }));
    this.leases.add(pairs);
    return () => { this.leases.delete(pairs); };
  }

  setSource(name: string, value: string): SecretMeta {
    const cleanName = name.trim();
    if (!SECRET_NAME_RE.test(cleanName)) throw new SecretInputError(`Invalid secret name: ${cleanName}`);
    if (RESERVED_ENV_NAME.test(cleanName)) throw new SecretInputError(`${cleanName} is reserved by Fleet. Choose a different name.`);
    if (value.trim().length < 6 || value.includes("\0")) throw new SecretInputError("Use at least 6 characters for a source secret so Fleet can redact it.");
    if (LONE_SURROGATE.test(value)) throw new SecretInputError("Secret values must be valid Unicode text.");
    const updatedAt = Date.now();
    this.commitSources(new Map(this.sourceVault).set(cleanName, { value, updatedAt }));
    return { scope: "sources", name: cleanName, masked: maskSecret(value), updatedAt };
  }

  deleteSource(name: string): boolean {
    if (!this.sourceVault.has(name)) return false;
    const next = new Map(this.sourceVault);
    next.delete(name);
    this.commitSources(next);
    return true;
  }

  listSourceMeta = (linked: readonly string[]): SecretMeta[] => [...this.sourceVault].filter(([name]) => linked.includes(name)).map(([name, e]) => ({ scope: "sources", name, masked: maskSecret(e.value), updatedAt: e.updatedAt })).sort((a, b) => a.name.localeCompare(b.name));

  getSourceEnv = (linked: readonly string[]): Record<string, string> => Object.fromEntries(linked.flatMap((name) => { const entry = this.sourceVault.get(name); return entry ? [[name, entry.value]] : []; }));

  private persistServices(groqKey: string | undefined, discordToken: string | undefined) {
    writeAtomic(this.servicesPath, JSON.stringify({ GROQ_API_KEY: groqKey, DISCORD_BOT_TOKEN: discordToken }, null, 2));
  }

  setGroqKey(value: string | undefined) {
    if (value !== undefined && !isGroqKey(value)) throw Error("Enter a valid Groq API key beginning with gsk_.");
    this.persistServices(value, this.discordToken);
    this.groqKey = value;
    this.revision++;
  }

  getGroqKey = () => this.groqKey;

  getGroqKeyRevision = () => `${this.epoch}:${this.revision}`;

  setDiscordToken(value: string | undefined) {
    const clean = value?.trim() || undefined;
    if (clean !== undefined && !isDiscordToken(clean)) throw new SecretInputError("Enter a valid Discord bot token.");
    this.persistServices(this.groqKey, clean);
    this.discordToken = clean;
  }

  getDiscordToken = () => this.discordToken;

  set(scope: string, name: string, value: string): SecretMeta {
    const cleanScope = scope.trim() || "global", cleanName = name.trim();
    if (!SECRET_NAME_RE.test(cleanName)) throw new Error(`Invalid secret name: ${cleanName}`);
    if (LONE_SURROGATE.test(value)) throw new Error("Secret values must be valid Unicode text.");
    const updatedAt = Date.now();
    const bucket = own(this.vault, cleanScope) ?? {};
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
    ...[...this.leases].flat().filter(({ value }) => value.length >= 4),
    ...(this.groqKey ? [{ name: "GROQ_API_KEY", value: this.groqKey }] : []),
    ...(this.discordToken ? [{ name: "DISCORD_BOT_TOKEN", value: this.discordToken }] : []),
  ]
    .sort((a, b) => b.value.length - a.value.length);
}
