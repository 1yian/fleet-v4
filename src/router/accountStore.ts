import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import type { ModelRouter } from "./modelRouter.ts";

interface Entry { credential?: Credential; name?: string; preferred?: boolean; paused?: boolean; detached?: boolean; }
function readMap<T>(path: string): Record<string, T> {
  if (!existsSync(path)) return {};
  try { const obj = JSON.parse(readFileSync(path, "utf8")); if (obj && typeof obj === "object" && !Array.isArray(obj)) return Object.assign(Object.create(null), obj); } catch {}
  throw new Error("Account storage is unreadable");
}
export const bases = ["openai-codex", "xai", "anthropic"] as const;
export const accountBase = (id: string) => bases.find((base) => id === base || id.startsWith(`${base}-`));

export class AccountStore implements CredentialStore {
  private queue = Promise.resolve();
  private readonly path: string;
  constructor(private shared: string, home: string) { this.path = join(home, "secrets", "accounts", "store.json"); }
  private entries = () => readMap<Entry>(this.path);
  private links = () => readMap<Credential>(this.shared);
  private save(entries: Record<string, Entry>) {
    mkdirSync(join(this.path, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${crypto.randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600, flag: "wx" }); renameSync(tmp, this.path);
  }
  ids = () => [...new Set([...Object.keys(this.links()), ...Object.keys(this.entries())])];
  meta(id: string) { const e = this.entries()[id]; return { name: e?.name ?? id, preferred: !!e?.preferred, paused: !!e?.paused, detached: !!e?.detached, owned: !!e?.credential }; }
  patch(id: string, patch: { name?: string; preferred?: boolean; paused?: boolean }) {
    const entries = this.entries();
    if (patch.preferred) for (const [key, e] of Object.entries(entries)) if (accountBase(key) === accountBase(id)) e.preferred = false;
    entries[id] = { ...entries[id], ...patch }; this.save(entries);
  }
  async read(id: string) { const e = this.entries()[id]; return e?.detached ? undefined : (e?.credential ?? this.links()[id]); }
  async list() { const rows = []; for (const providerId of this.ids()) { const c = await this.read(providerId); if (c) rows.push({ providerId, type: c.type }); } return rows; }
  put(id: string, credential: Credential) { const entries = this.entries(); entries[id] = { ...entries[id], credential, detached: false }; this.save(entries); }
  async modify(id: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>) {
    const task = this.queue.then(async () => {
      const meta = this.meta(id); if (meta.detached) return undefined;
      if (!meta.owned && existsSync(this.shared)) {
        let compromised = false;
        const release = await lockfile.lock(this.shared, { stale: 30_000, retries: { retries: 30, minTimeout: 20, maxTimeout: 1000 }, onCompromised: () => { compromised = true; } });
        try {
          const links = this.links(), current = links[id]; if (!current) return undefined;
          const next = await fn(current); if (compromised) throw new Error("Lost Pi credential lock");
          if (next && next !== current) { links[id] = next; writeFileSync(this.shared, JSON.stringify(links, null, 2), { mode: 0o600 }); }
          return next ?? current;
        } finally { if (!compromised) await release(); }
      }
      const old = await this.read(id), next = await fn(old);
      if (next && next !== old && !this.meta(id).detached && JSON.stringify(await this.read(id)) === JSON.stringify(old)) this.put(id, next);
      return next ?? old;
    });
    this.queue = task.then(() => {}, () => {}); return task;
  }
  async delete(id: string) { await this.queue; const entries = this.entries(); entries[id] = { detached: true }; this.save(entries); }
}

interface Progress { id: string; state: "starting" | "authorize" | "code" | "done" | "failed"; url?: string; userCode?: string; }

export class AccountSignIn {
  private current?: { view: Progress; controller: AbortController; answer?: (value: string) => void };
  constructor(private router: ModelRouter) {}
  view = (id: string) => (this.current?.view.id === id ? this.current.view : null);
  cancel(id: string) { if (this.view(id)) { this.current?.controller.abort(); this.current = undefined; } }
  submit(id: string, value: string) { if (!this.view(id) || !this.current?.answer) throw new Error("No pending prompt"); this.current.answer(value); this.current.answer = undefined; }
  start(base: string, existing?: string) {
    if (!bases.some((b) => b === base) || (existing && accountBase(existing) !== base)) throw new Error("Invalid provider");
    const oauth = this.router.models.getProvider(base)?.auth.oauth; if (!oauth) throw new Error("Provider unavailable");
    this.current?.controller.abort();
    const controller = new AbortController(), id = crypto.randomUUID(), flow: NonNullable<typeof this.current> = { view: { id, state: "starting" }, controller };
    this.current = flow;
    const timeout = setTimeout(() => controller.abort(), 15 * 60_000); timeout.unref();
    void oauth.login({
      signal: controller.signal,
      prompt: async (p) => {
        if (p.type === "select") { const method = base === "anthropic" ? "copy_code" : "device_code"; if (p.options.some((o) => o.id === method)) return method; }
        if (base !== "anthropic" || !["text", "manual_code", "secret"].includes(p.type)) throw new Error("Unsupported prompt");
        flow.view.state = "code";
        return new Promise<string>((resolve, reject) => { controller.signal.throwIfAborted(); controller.signal.addEventListener("abort", () => reject(new Error("Canceled")), { once: true }); flow.answer = resolve; });
      },
      notify: (e) => {
        if (e.type !== "device_code" && e.type !== "auth_url") return;
        const url = new URL(e.type === "device_code" ? e.verificationUri : e.url);
        if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid provider URL");
        const allowed = e.type === "device_code" ? ["user_code", "userCode", "code"] : ["client_id", "response_type", "scope", "redirect_uri", "code", "code_challenge", "code_challenge_method", "state"];
        const params = new URLSearchParams(); for (const key of allowed) { const v = url.searchParams.get(key); if (v !== null) params.set(key, v); }
        url.search = params.toString(); url.hash = "";
        flow.view = { id, state: "authorize", url: url.href, ...(e.type === "device_code" ? { userCode: e.userCode } : {}) };
      },
    }).then((credential) => {
      controller.signal.throwIfAborted();
      if (existing && this.router.accounts.meta(existing).detached) throw new Error("Account disconnected");
      const target = existing ?? `${base}-${id}`;
      this.router.accounts.put(target, credential); this.router.didSignIn(target); flow.view = { id, state: "done" };
    }).catch(() => { flow.view = { id, state: "failed" }; }).finally(() => clearTimeout(timeout));
    return { id };
  }
}
