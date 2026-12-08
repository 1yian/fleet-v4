import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";

interface Entry {
  credential?: Credential;
  name?: string;
  preferred?: boolean;
  paused?: boolean;
  detached?: boolean;
}
function readMap<T>(path: string): Record<string, T> {
  if (!existsSync(path)) return {};
  try {
    const obj = JSON.parse(readFileSync(path, "utf8"));
    if (obj && typeof obj === "object" && !Array.isArray(obj))
      return Object.assign(Object.create(null), obj);
  } catch {
    /* Parse errors can contain credential fragments. */
  }
  throw new Error("Account storage is unreadable");
}
export const bases = ["openai-codex", "xai", "anthropic"] as const;
export function accountBase(id: string) {
  return bases.find((base) => id === base || id.startsWith(`${base}-`));
}

/** Pi owns linked credentials (including refresh); Fleet never rewrites Pi's file. */
export class AccountStore implements CredentialStore {
  private queue = Promise.resolve();
  private readonly path: string;
  constructor(
    private shared: string,
    home: string,
  ) {
    this.path = join(home, "secrets", "accounts", "store.json");
  }
  private entries(): Record<string, Entry> {
    return readMap<Entry>(this.path);
  }
  private links(): Record<string, Credential> {
    return readMap<Credential>(this.shared);
  }
  private save(entries: Record<string, Entry>) {
    mkdirSync(join(this.path, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${crypto.randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600, flag: "wx" });
    renameSync(tmp, this.path);
  }
  ids() {
    return [
      ...new Set([
        ...Object.keys(this.links()),
        ...Object.keys(this.entries()),
      ]),
    ];
  }
  meta(id: string) {
    const e = this.entries()[id];
    return {
      name: e?.name ?? id,
      preferred: !!e?.preferred,
      paused: !!e?.paused,
      detached: !!e?.detached,
      owned: !!e?.credential,
    };
  }
  patch(
    id: string,
    patch: { name?: string; preferred?: boolean; paused?: boolean },
  ) {
    const entries = this.entries();
    if (patch.preferred)
      for (const [key, e] of Object.entries(entries))
        if (accountBase(key) === accountBase(id)) e.preferred = false;
    entries[id] = { ...entries[id], ...patch };
    this.save(entries);
  }
  async read(id: string) {
    const e = this.entries()[id];
    return e?.detached ? undefined : (e?.credential ?? this.links()[id]);
  }
  async list() {
    const rows = [];
    for (const providerId of this.ids()) {
      const c = await this.read(providerId);
      if (c) rows.push({ providerId, type: c.type });
    }
    return rows;
  }
  put(id: string, credential: Credential) {
    const entries = this.entries();
    entries[id] = { ...entries[id], credential, detached: false };
    this.save(entries);
  }
  async modify(
    id: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ) {
    const task = this.queue.then(async () => {
      const old = await this.read(id);
      // Never rotate a refresh token that belongs to ypi. Relink through Pi instead.
      if (old?.type === "oauth" && !this.meta(id).owned) {
        if (old.expires <= Date.now())
          throw new Error("Renew linked account in Pi");
        return old; // pi-ai proactively refreshes soon-to-expire tokens too.
      }
      const next = await fn(old);
      if (
        next &&
        next !== old &&
        !this.meta(id).detached &&
        JSON.stringify(await this.read(id)) === JSON.stringify(old)
      )
        this.put(id, next);
      return next ?? old;
    });
    this.queue = task.then(
      () => {},
      () => {},
    );
    return task;
  }
  async delete(id: string) {
    await this.queue;
    const entries = this.entries();
    entries[id] = { detached: true };
    this.save(entries);
  }
}
