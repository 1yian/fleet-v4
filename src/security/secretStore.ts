import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SecretMeta {
  readonly scope: string;
  readonly name: string;
  readonly masked: string;
  readonly updatedAt: number;
}

type SecretVault = Record<string, Record<string, { readonly value: string; readonly updatedAt: number }>>;

const maskSecret = (value: string) => (value.length <= 4 ? "••••" : `••••${value.slice(-4)}`);

export class SecretStore {
  readonly secretsDir: string;
  readonly vaultPath: string;
  private vault: SecretVault;

  constructor(fleetHome: string) {
    this.secretsDir = join(fleetHome, "secrets");
    this.vaultPath = join(this.secretsDir, "vault.json");
    mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.secretsDir, 0o700);
    } catch {}
    this.vault = existsSync(this.vaultPath)
      ? (() => {
          try {
            const parsed = JSON.parse(readFileSync(this.vaultPath, "utf8")) as SecretVault;
            return parsed && typeof parsed === "object" ? parsed : {};
          } catch {
            return {};
          }
        })()
      : {};
  }

  private persist(): void {
    writeFileSync(this.vaultPath, JSON.stringify(this.vault, null, 2), { mode: 0o600 });
    try {
      chmodSync(this.vaultPath, 0o600);
    } catch {}
  }

  set(scope: string, name: string, value: string): SecretMeta {
    const cleanScope = scope.trim() || "global";
    const cleanName = name.trim();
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

  listMeta(scope?: string): SecretMeta[] {
    const scopes = scope ? [scope] : Object.keys(this.vault);
    return scopes
      .flatMap((s) =>
        Object.entries(this.vault[s] ?? {}).map(([name, entry]) => ({
          scope: s,
          name,
          masked: maskSecret(entry.value),
          updatedAt: entry.updatedAt,
        })),
      )
      .sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name));
  }

  getEnvForRepo(repoId: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const bucket of [this.vault["global"], this.vault[repoId]]) {
      for (const [name, entry] of Object.entries(bucket ?? {})) env[name] = entry.value;
    }
    return env;
  }

  getAllRegisteredPairs(): ReadonlyArray<{ readonly name: string; readonly value: string }> {
    return Object.values(this.vault)
      .flatMap((bucket) => Object.entries(bucket).filter(([, e]) => e.value.length >= 4).map(([name, e]) => ({ name, value: e.value })))
      .sort((a, b) => b.value.length - a.value.length);
  }
}
