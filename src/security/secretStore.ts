import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SecretMeta { readonly scope: string; readonly name: string; readonly masked: string; readonly updatedAt: number; }
type SecretVault = Record<string, Record<string, { readonly value: string; readonly updatedAt: number }>>;
export const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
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

export class SecretStore {
  readonly secretsDir: string;
  readonly vaultPath: string;
  private readonly groqKeyPath: string;
  private vault: SecretVault = {};
  private groqKey: string | undefined;
  private revision = 0;
  private readonly epoch = crypto.randomUUID();

  constructor(fleetHome: string) {
    this.secretsDir = join(fleetHome, "secrets");
    this.vaultPath = join(this.secretsDir, "vault.json");
    this.groqKeyPath = join(this.secretsDir, "services.json");
    mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 });
    try { chmodSync(this.secretsDir, 0o700); } catch {}
    if (existsSync(this.vaultPath)) {
      try { const parsed = JSON.parse(readFileSync(this.vaultPath, "utf8")) as SecretVault; if (parsed && typeof parsed === "object") this.vault = parsed; } catch {}
    }
    if (existsSync(this.groqKeyPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.groqKeyPath, "utf8"));
        if (parsed && typeof parsed === "object" && "GROQ_API_KEY" in parsed && isGroqKey(parsed.GROQ_API_KEY)) this.groqKey = parsed.GROQ_API_KEY;
      } catch {}
    }
  }

  private persist() {
    const staged = `${this.vaultPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(staged, JSON.stringify(this.vault, null, 2), { mode: 0o600 });
      chmodSync(staged, 0o600);
      renameSync(staged, this.vaultPath);
    } catch (error) {
      rmSync(staged, { force: true });
      throw error;
    }
  }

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
    (this.vault[cleanScope] ??= {})[cleanName] = { value, updatedAt };
    this.persist();
    return { scope: cleanScope, name: cleanName, masked: maskSecret(value), updatedAt };
  }

  get(scope: string, name: string): string | undefined {
    const cleanScope = scope.trim() || "global", cleanName = name.trim();
    return this.vault[cleanScope]?.[cleanName]?.value;
  }

  has(scope: string, name: string): boolean {
    return this.get(scope, name) !== undefined;
  }

  delete(scope: string, name: string): boolean {
    if (!this.vault[scope] || !(name in this.vault[scope])) return false;
    delete this.vault[scope][name];
    this.persist();
    return true;
  }

  listMeta = (scope?: string): SecretMeta[] => (scope ? [scope] : Object.keys(this.vault))
    .flatMap((s) => Object.entries(this.vault[s] ?? {}).map(([name, e]) => ({ scope: s, name, masked: maskSecret(e.value), updatedAt: e.updatedAt })))
    .sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name));

  getEnvForRepo(repoId: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const bucket of [this.vault["global"], this.vault[repoId]]) for (const [name, e] of Object.entries(bucket ?? {})) env[name] = e.value;
    return env;
  }

  getAllRegisteredPairs = () => [
    ...Object.values(this.vault).flatMap((b) => Object.entries(b).filter(([, e]) => e.value.length >= 4).map(([name, e]) => ({ name, value: e.value }))),
    ...(this.groqKey ? [{ name: "GROQ_API_KEY", value: this.groqKey }] : []),
  ]
    .sort((a, b) => b.value.length - a.value.length);
}
