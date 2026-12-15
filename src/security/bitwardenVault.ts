import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { EventBus } from "../board/types.ts";
import type { SecretStore } from "./secretStore.ts";

export type VaultRequest =
  | { action: "status" }
  | { action: "sync" }
  | { action: "list"; search?: string; folder?: string }
  | { action: "get" | "totp"; item: string; field?: string };

export class VaultError extends Error {}
class CommandError extends VaultError {}

const us = "https://vault.bitwarden.com";
const serverUrl = (raw?: string | null) => {
  const url = URL.parse(raw || us);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new VaultError("Use an HTTPS vault URL for bitwarden:BW_SERVER.");
  return url.href === "https://bitwarden.com/" ? us : url.href.replace(/\/$/u, "");
};
const statusSchema = z.object({ status: z.enum(["unauthenticated", "locked", "unlocked"]), serverUrl: z.string().nullish(), userId: z.string().nullish(), lastSync: z.iso.datetime({ offset: true }).nullish() });
const text = z.string().nullish();
const itemSchema = z.object({
  id: z.string().min(1).regex(/^[^-]/u), name: z.string(), type: z.number(), folderId: text, notes: text,
  login: z.object({ username: text, password: text, totp: text, uris: z.array(z.object({ uri: text })).nullish() }).nullish(),
  fields: z.array(z.object({ name: text, value: text, type: z.number().optional() })).nullish(),
});
type Item = z.infer<typeof itemSchema>;
const identity = ({ id, name, login }: Item) => ({ id, name, username: login?.username ?? null, uris: login?.uris?.flatMap(({ uri }) => uri ? [uri] : []) ?? [] });
function metadataUri(uri: string) {
  const url = URL.parse(uri);
  if (!url) return uri.split(/[?#]/u)[0]!.replace(/^.*@/u, "");
  url.username = url.password = url.hash = url.search = "";
  return url.href;
}
const itemHint = "No unique matching item. Use fleet vault list --search <query> and retry with its ID.";

export class BitwardenVault {
  private readonly dir: string;
  private session?: string;
  private queue = Promise.resolve();

  constructor(private store: SecretStore, private bus: EventBus) {
    this.dir = join(store.secretsDir, "bw");
  }

  execute(mateId: string, request: VaultRequest) {
    const result = this.queue.then(() => this.run(mateId, request));
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  private async bw(args: string[], env: Record<string, string> = {}, message = `Bitwarden ${args[0]} failed. Check fleet vault status.`) {
    const proc = Bun.spawn(["bw", ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, BITWARDENCLI_APPDATA_DIR: this.dir, BW_NOINTERACTION: "true", ...(this.session && { BW_SESSION: this.session }), ...env },
      stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 45_000,
    });
    const [code, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    if (code !== 0) throw new CommandError(message);
    return output.trim();
  }

  private async status() {
    const raw = await this.bw(["status"]).catch(error => {
      if (!this.session || !(error instanceof CommandError)) throw error;
      this.session = undefined;
      return this.bw(["status"]);
    });
    return statusSchema.parse(JSON.parse(raw));
  }

  private async run(mateId: string, request: VaultRequest): Promise<Record<string, unknown> | string> {
    const BW_CLIENTID = this.store.get("bitwarden", "BW_CLIENTID"), BW_CLIENTSECRET = this.store.get("bitwarden", "BW_CLIENTSECRET"), BW_PASSWORD = this.store.get("bitwarden", "BW_PASSWORD");
    const credentials = { BW_CLIENTID, BW_CLIENTSECRET, BW_PASSWORD };
    const server = serverUrl(this.store.get("bitwarden", "BW_SERVER"));
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const available = !!Bun.which("bw", { PATH: process.env.PATH });
    if (request.action === "status") {
      const state = available ? await this.status().catch(() => null) : null;
      return { available, server: new URL(server).host, stored: Object.fromEntries(Object.entries(credentials).map(([k, v]) => [k, !!v])), status: state?.status ?? "unknown", lastSync: state?.lastSync ?? null };
    }
    if (!BW_CLIENTID || !BW_CLIENTSECRET || !BW_PASSWORD) {
      const missing = Object.entries(credentials).filter(([, v]) => !v).map(([k]) => `bitwarden:${k}`);
      throw new VaultError(`Store ${missing.join(", ")} in Fleet Secrets using Inbox secret requests, then retry. Never paste credentials in chat.`);
    }
    if (!available) throw new VaultError("Bitwarden CLI (bw) is not available on the Fleet server PATH.");
    let state = await this.status();
    for (let attempt = 0; ; attempt++) {
      const changeServer = serverUrl(state.serverUrl) !== server;
      const changeAccount = state.userId && BW_CLIENTID !== `user.${state.userId}`;
      if (changeServer || changeAccount || state.status !== "unlocked" || !this.session) {
        this.session = undefined;
        if ((changeServer || changeAccount) && state.status !== "unauthenticated") await this.bw(["logout"]);
        if (changeServer) await this.bw(["config", "server", server === us ? "https://bitwarden.com" : server]);
        if (changeServer || changeAccount || state.status === "unauthenticated") {
          await this.bw(["login", "--apikey"], { BW_CLIENTID, BW_CLIENTSECRET }, "Bitwarden login failed. Check the server and API key in Fleet Secrets.");
        }
        this.session = await this.bw(["unlock", "--passwordenv", "BW_PASSWORD", "--raw"], { BW_PASSWORD }, "Bitwarden unlock failed. Check bitwarden:BW_PASSWORD in Fleet Secrets.");
        if (!this.session) throw new VaultError("Bitwarden unlock returned no session.");
      }
      try {
        const result = await this.read(request);
        const protectedValues = [BW_CLIENTID, BW_CLIENTSECRET, BW_PASSWORD, this.session];
        const serialized = JSON.stringify(result);
        if (protectedValues.some(value => serialized.includes(JSON.stringify(value).slice(1, -1)))) throw new VaultError("Bitwarden returned reserved credentials. Result withheld.");
        if (request.action === "get" || request.action === "totp") {
          this.bus.publish("vault.accessed", { mateId, action: request.action, id: result.id, name: result.name });
          if (request.action === "totp" || request.field) return result.value as string;
        }
        return result;
      } catch (error) {
        if (!(error instanceof CommandError) || attempt) throw error;
        state = await this.status();
        if (state.status === "unlocked") throw error;
      }
    }
  }

  private async read(request: Exclude<VaultRequest, { action: "status" }>): Promise<Record<string, unknown>> {
    if (request.action === "sync" || request.action === "list") {
      if (request.action === "sync") await this.bw(["sync"]);
      const items = itemSchema.array().parse(JSON.parse(await this.bw(["list", "items"])));
      if (request.action === "sync") return { itemCount: items.length, syncedAt: new Date().toISOString() };
      const folders = z.array(z.object({ id: text, name: z.string() })).parse(JSON.parse(await this.bw(["list", "folders"])));
      const names = new Map(folders.map(f => [f.id, f.name]));
      const query = request.search?.toLowerCase();
      return { items: items.map(item => {
        const meta = identity(item);
        return { ...meta, uris: meta.uris.map(metadataUri), type: item.type, folder: names.get(item.folderId) ?? null, hasTotp: !!item.login?.totp, hasNotes: !!item.notes, fieldCount: item.fields?.length ?? 0 };
      }).filter(item => {
        if (request.folder && item.folder?.toLowerCase() !== request.folder.toLowerCase()) return false;
        return !query || [item.name, item.username, ...item.uris].some(s => s?.toLowerCase().includes(query));
      }) };
    }
    if (request.item.startsWith("-")) throw new VaultError(itemHint);
    const item = itemSchema.parse(JSON.parse(await this.bw(["get", "item", request.item], {}, itemHint)));
    const { id, name, login, fields } = item;
    if (id !== request.item && name.toLowerCase() !== request.item.toLowerCase()) throw new VaultError(itemHint);
    const field = request.action === "totp" ? "totp" : request.field;
    const totp = login?.totp && (!field || field === "totp") ? z.string().regex(/^[A-Z0-9]{5,10}$/u).parse(await this.bw(["get", "totp", id])) : null;
    const data = { ...identity(item), password: login?.password ?? null, notes: item.notes ?? null, totp, fields: fields ?? [] };
    if (!field) return data;
    const value = Object.hasOwn(data, field) ? data[field as keyof typeof data] : fields?.find(f => f.name === field)?.value;
    if (value == null) throw new VaultError("The item has no value for that field.");
    return { id, name, value: typeof value === "string" ? value : JSON.stringify(value) };
  }
}
