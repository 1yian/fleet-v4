import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SecretMeta { readonly scope: string; readonly name: string; readonly masked: string; readonly updatedAt: number; }
type SecretVault = Record<string, Record<string, { readonly value: string; readonly updatedAt: number }>>;
const maskSecret = (v: string) => (v.length <= 4 ? "••••" : `••••${v.slice(-4)}`);
const token = /^[A-Za-z0-9._~+/-]+=*$/u;
const isServiceToken = (name: string, value: unknown): value is string => typeof value === "string" && value.length <= 512 && (name === "GROQ_API_KEY" ? value.startsWith("gsk_") && token.test(value.slice(4)) : token.test(value));

export class SecretStore {
  readonly secretsDir: string;
  readonly vaultPath: string;
  private readonly servicesPath: string;
  private vault: SecretVault = {};
  private services: Record<string, string> = {};
  private revision = 0;
  private readonly epoch = crypto.randomUUID();

  constructor(fleetHome: string) {
    this.secretsDir = join(fleetHome, "secrets");
    this.vaultPath = join(this.secretsDir, "vault.json");
    this.servicesPath = join(this.secretsDir, "services.json");
    mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 });
    try { chmodSync(this.secretsDir, 0o700); } catch {}
    if (existsSync(this.vaultPath)) {
      try { const parsed = JSON.parse(readFileSync(this.vaultPath, "utf8")) as SecretVault; if (parsed && typeof parsed === "object") this.vault = parsed; } catch {}
    }
    if (existsSync(this.servicesPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.servicesPath, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          this.services = Object.fromEntries(Object.entries(parsed).filter(([name, value]) => isServiceToken(name, value)));
        }
      } catch {}
    }
  }

  private persist() {
    writeFileSync(this.vaultPath, JSON.stringify(this.vault, null, 2), { mode: 0o600 });
    try { chmodSync(this.vaultPath, 0o600); } catch {}
  }

  setService(name: string, value: string | undefined) {
    if (value !== undefined && !isServiceToken(name, value)) throw Error(name === "GROQ_API_KEY" ? "Enter a valid Groq API key beginning with gsk_." : "Enter a valid API key with no spaces or line breaks.");
    const next = { ...this.services };
    if (value === undefined) delete next[name];
    else next[name] = value;
    const staged = `${this.servicesPath}.${process.pid}.tmp`;
    try {
      writeFileSync(staged, JSON.stringify(next, null, 2), { mode: 0o600 });
      chmodSync(staged, 0o600);
      renameSync(staged, this.servicesPath);
    } catch (error) {
      rmSync(staged, { force: true });
      throw error;
    }
    this.services = next;
    this.revision++;
  }

  getService = (name: string): string | undefined => Object.hasOwn(this.services, name) ? this.services[name] : undefined;

  getServiceRevision = () => `${this.epoch}:${this.revision}`;

  set(scope: string, name: string, value: string): SecretMeta {
    const cleanScope = scope.trim() || "global", cleanName = name.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(cleanName)) throw new Error(`Invalid secret name: ${cleanName}`);
    const updatedAt = Date.now();
    (this.vault[cleanScope] ??= {})[cleanName] = { value, updatedAt };
    this.persist();
    return { scope: cleanScope, name: cleanName, masked: maskSecret(value), updatedAt };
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
    ...Object.entries(this.services).filter(([, value]) => value.length >= 4).map(([name, value]) => ({ name, value })),
  ]
    .sort((a, b) => b.value.length - a.value.length);
}
