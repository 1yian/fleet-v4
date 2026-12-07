import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface SecretMeta {
  readonly scope: string;
  readonly name: string;
  readonly masked: string;
  readonly updatedAt: number;
}

interface StoredSecret {
  readonly value: string;
  readonly updatedAt: number;
}

type SecretVault = Record<string, Record<string, StoredSecret>>;

function maskSecret(value: string): string {
  if (value.length <= 4) return "••••";
  return `••••${value.slice(-4)}`;
}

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
    this.vault = this.load();
  }

  private load(): SecretVault {
    if (!existsSync(this.vaultPath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.vaultPath, "utf8")) as SecretVault;
      return typeof parsed === "object" && parsed !== null ? parsed : {};
    } catch {
      return {};
    }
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
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(cleanName)) {
      throw new Error(`Invalid secret name: ${cleanName}`);
    }
    const bucket = (this.vault[cleanScope] ??= {});
    const updatedAt = Date.now();
    bucket[cleanName] = { value, updatedAt };
    this.persist();
    return {
      scope: cleanScope,
      name: cleanName,
      masked: maskSecret(value),
      updatedAt,
    };
  }

  delete(scope: string, name: string): boolean {
    const bucket = this.vault[scope];
    if (!bucket || !(name in bucket)) return false;
    delete bucket[name];
    this.persist();
    return true;
  }

  listMeta(scope?: string): SecretMeta[] {
    const scopes = scope ? [scope] : Object.keys(this.vault);
    const items: SecretMeta[] = [];
    for (const s of scopes) {
      const bucket = this.vault[s];
      if (!bucket) continue;
      for (const [name, entry] of Object.entries(bucket)) {
        items.push({
          scope: s,
          name,
          masked: maskSecret(entry.value),
          updatedAt: entry.updatedAt,
        });
      }
    }
    return items.sort((a, b) => a.scope.localeCompare(b.scope) || a.name.localeCompare(b.name));
  }

  getEnvForRepo(repoId: string): Record<string, string> {
    const env: Record<string, string> = {};
    const globalBucket = this.vault["global"];
    if (globalBucket) {
      for (const [name, entry] of Object.entries(globalBucket)) {
        env[name] = entry.value;
      }
    }
    const repoBucket = this.vault[repoId];
    if (repoBucket) {
      for (const [name, entry] of Object.entries(repoBucket)) {
        env[name] = entry.value;
      }
    }
    return env;
  }

  getAllRegisteredPairs(): ReadonlyArray<{ readonly name: string; readonly value: string }> {
    const pairs: Array<{ name: string; value: string }> = [];
    for (const bucket of Object.values(this.vault)) {
      for (const [name, entry] of Object.entries(bucket)) {
        if (entry.value.length >= 4) {
          pairs.push({ name, value: entry.value });
        }
      }
    }
    return pairs.sort((a, b) => b.value.length - a.value.length);
  }
}
