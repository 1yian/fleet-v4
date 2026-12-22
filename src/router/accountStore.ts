import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import type { ModelRouter } from "./modelRouter.ts";
import type { RepoConfig } from "../config/schema.ts";
import { GROK_BUILD, grokAccountId, grokLogin, grokSource, isGrokProvider, type GrokAccount } from "./grokBuild.ts";

interface Entry { scoped?: { project: string; credential: Credential } | { project: string; grokBuild: GrokAccount }; credential?: Credential; name?: string; preferred?: boolean; paused?: boolean; detached?: boolean; }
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
  grokBuild(repo: RepoConfig) {
    const { scoped } = this.entries()[grokAccountId(repo.id)] ?? {};
    return scoped?.project === repo.id && "grokBuild" in scoped && scoped.grokBuild.source === grokSource(repo) ? scoped.grokBuild : undefined;
  }
  saveGrokBuild(repo: RepoConfig, grokBuild: GrokAccount) {
    this.save({ ...this.entries(), [grokAccountId(repo.id)]: { scoped: { project: repo.id, grokBuild } } });
  }
  ids(project?: string) {
    const entries = this.entries();
    return [...new Set([...Object.keys(this.links()), ...Object.keys(entries)])].filter(id => !isGrokProvider(id) && entries[id]?.scoped?.project === project);
  }
  projects = () => new Set(Object.values(this.entries()).flatMap(e => e.scoped ? [e.scoped.project] : []));
  forProject(project: string): CredentialStore {
    return {
      read: id => this.readFor(id, project),
      list: () => this.listFor(project),
      modify: (id, fn) => this.modifyFor(id, fn, project),
      delete: async () => { throw new Error("Disconnect accounts through Fleet"); },
    };
  }
  meta(id: string) { const e = this.entries()[id]; return { project: e?.scoped?.project, name: e?.name ?? id, preferred: !!e?.preferred, paused: !!e?.paused, detached: !!e?.detached, owned: !!(e?.credential || e?.scoped) }; }
  patch(id: string, patch: { name?: string; preferred?: boolean; paused?: boolean }) {
    const entries = this.entries();
    if (patch.preferred) for (const [key, e] of Object.entries(entries)) if (accountBase(key) === accountBase(id) && e.scoped?.project === entries[id]?.scoped?.project) e.preferred = false;
    entries[id] = { ...entries[id], ...patch }; this.save(entries);
  }
  read(id: string) { return this.readFor(id); }
  private async readFor(id: string, project?: string) {
    const e = this.entries()[id];
    if (isGrokProvider(id) || e?.detached || e?.scoped?.project !== project) return undefined;
    return e?.scoped && "credential" in e.scoped ? e.scoped.credential : e?.credential ?? this.links()[id];
  }
  list() { return this.listFor(); }
  private async listFor(project?: string) {
    const rows = [];
    for (const providerId of this.ids(project)) {
      const c = await this.readFor(providerId, project);
      if (c) rows.push({ providerId, type: c.type });
    }
    return rows;
  }
  put(id: string, credential: Credential, project?: string) {
    const entries = this.entries(), current = entries[id];
    if (current && current.scoped?.project !== project) throw new Error("Account project mismatch");
    entries[id] = project === undefined
      ? { ...current, credential, detached: false }
      : { name: `${project} only · ${accountBase(id)}`, ...current, scoped: { project, credential }, detached: false };
    this.save(entries);
  }
  modify(id: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>) { return this.modifyFor(id, fn); }
  private async modifyFor(id: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, project?: string) {
    if (isGrokProvider(id)) return undefined;
    const task = this.queue.then(async () => {
      const meta = this.meta(id); if (meta.detached || meta.project !== project) return undefined;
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
      const old = await this.readFor(id, project), next = await fn(old);
      if (next && next !== old && !this.meta(id).detached && JSON.stringify(await this.readFor(id, project)) === JSON.stringify(old)) this.put(id, next, project);
      return next ?? old;
    });
    this.queue = task.then(() => {}, () => {}); return task;
  }
  async delete(id: string) { await this.queue; const entries = this.entries(); entries[id] = { detached: true }; this.save(entries); }
}

interface Progress { id: string; state: "starting" | "authorize" | "code" | "verifying" | "done" | "failed"; url?: string; userCode?: string; error?: string; }

export class AccountSignIn {
  private current?: { view: Progress; controller: AbortController; answer?: (value: string) => void };
  constructor(private router: ModelRouter, private scrub: (message: string) => string) {}
  view = (id: string) => (this.current?.view.id === id ? this.current.view : null);
  cancel(id: string) { if (this.view(id)) { this.current?.controller.abort(); this.current = undefined; } }
  submit(id: string, value: string) { if (this.view(id)?.state !== "code" || !this.current?.answer) throw new Error("No pending prompt"); this.current.view.state = "verifying"; this.current.answer(value); this.current.answer = undefined; }
  start(base: string, existing?: string, repo?: RepoConfig) {
    const scope = existing ? this.router.accounts.meta(existing).project : repo?.id;
    if (repo && repo.id !== scope) throw new Error("Account project mismatch");
    const grok = base === GROK_BUILD && !existing && repo;
    if (!grok && (!bases.some((b) => b === base) || (existing && accountBase(existing) !== base))) throw new Error("Invalid provider");
    const oauth = this.router.models.getProvider(base)?.auth.oauth; if (!grok && !oauth) throw new Error("Provider unavailable");
    if (this.current && !["done", "failed"].includes(this.current.view.state)) return null;
    const controller = new AbortController(), id = crypto.randomUUID(), flow: NonNullable<typeof this.current> = { view: { id, state: "starting" }, controller };
    const code = new Promise<string>((resolve) => { flow.answer = resolve; });
    this.current = flow;
    controller.signal.addEventListener("abort", () => {
      flow.view = { id, state: "failed", error: "Sign-in expired. Start again." };
      flow.answer?.("");
    }, { once: true });
    const timeout = setTimeout(() => controller.abort(), 15 * 60_000); timeout.unref();
    if (grok) {
      const previous = this.router.accounts.grokBuild(grok);
      void grokLogin(grok, controller.signal, url => { flow.view = { id, state: "authorize", url }; }).then(account => {
        controller.signal.throwIfAborted();
        const current = this.router.accounts.grokBuild(grok);
        if (previous?.id !== current?.id) throw Error("Account changed");
        this.router.accounts.saveGrokBuild(grok, { ...account, routes: current?.routes ?? {} });
        flow.view = { id, state: "done" };
      }).catch(() => {
        if (!controller.signal.aborted) flow.view = { id, state: "failed", error: "Grok Build sign-in failed. Try again with your project account." };
      }).finally(() => clearTimeout(timeout));
      return { id };
    }
    void oauth!.login({
      signal: controller.signal,
      prompt: async (p) => {
        if (p.type === "select") { const method = base === "anthropic" ? "copy_code" : "device_code"; if (p.options.some((o) => o.id === method)) return method; }
        if (base !== "anthropic" || !["text", "manual_code", "secret"].includes(p.type)) throw new Error("Unsupported prompt");
        controller.signal.throwIfAborted();
        if (flow.view.state !== "verifying") flow.view.state = "code";
        const input = await code;
        controller.signal.throwIfAborted();
        return input;
      },
      notify: (e) => {
        if (e.type !== "device_code" && e.type !== "auth_url") return;
        const url = new URL(e.type === "device_code" ? e.verificationUri : e.url);
        if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid provider URL");
        const allowed = e.type === "device_code" ? ["user_code", "userCode", "code"] : ["client_id", "response_type", "scope", "redirect_uri", "code", "code_challenge", "code_challenge_method", "state"];
        const params = new URLSearchParams(); for (const key of allowed) { const v = url.searchParams.get(key); if (v !== null) params.set(key, v); }
        url.search = params.toString(); url.hash = "";
        controller.signal.throwIfAborted();
        flow.view.url = url.href;
        if (flow.view.state === "starting") flow.view.state = base === "anthropic" ? "code" : "authorize";
        if (e.type === "device_code") flow.view.userCode = e.userCode;
      },
    }).then((credential) => {
      controller.signal.throwIfAborted();
      if (existing && this.router.accounts.meta(existing).detached) throw new Error("Account disconnected");
      const target = existing ?? `${base}-${id}`;
      this.router.accounts.put(target, credential, scope); this.router.didSignIn(target); flow.view = { id, state: "done" };
    }).catch(async (err: unknown) => {
      if (controller.signal.aborted) return;
      let message = err instanceof Error ? err.message : "Provider unavailable";
      if (flow.view.state === "verifying") {
        for (const part of (await code).split("#").filter(Boolean)) message = message.replaceAll(part, "[redacted]");
      }
      const status = message.match(/\bstatus=(\d{3})\b/u)?.[1];
      const reason = this.scrub(message.split(/(?:;|\n|\burl=|\bbody=|\bdetails=)/iu)[0] ?? "").replace(/https?:\/\/\S+|\bBearer\s+\S+|[\w-]+#[\w-]+|\b[\w-]{24,}\b|\b\w+\s*=\s*\S+/giu, "[redacted]").trim().slice(0, 200);
      flow.view = { id, state: "failed", error: `${reason || "Provider sign-in failed"}${status ? ` (HTTP ${status})` : ""}` };
    }).finally(() => { flow.answer = undefined; clearTimeout(timeout); });
    return { id };
  }
}
