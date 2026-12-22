import type { ModelSelection as CursorModel } from "@cursor/sdk";
import type { HostConfig } from "../config/schema.ts";
import type { ConfigStore } from "../config/store.ts";
import type { AccountStore } from "./accountStore.ts";
import { TIERS, type ModelSelection, type WorkerTierId } from "./modelRouter.ts";

export const GROK_BUILD = "grok-build";
export const DRIVE = "drivecentric";
export const DRIVE_HOST = "drivecentric-vm";
export interface GrokChoice { key: string; label: string; model: CursorModel }
export interface GrokAccount {
  id: string;
  destination: string;
  key: string;
  expires: number;
  routes: Partial<Record<WorkerTierId, GrokChoice>>;
}

export function driveHost(config: ConfigStore) {
  const repo = config.getRepo(DRIVE);
  if (repo?.pinMachine && repo.hostId === DRIVE_HOST) return config.get().hosts.find(h => h.id === DRIVE_HOST && h.enabled && h.sshTarget);
}

export const grokDestination = (host: HostConfig) => JSON.stringify([host.id, host.sshTarget, host.fleetHome]);

export async function grokLogin(host: HostConfig, signal: AbortSignal, show: (url: string) => void): Promise<GrokAccount> {
  const { Cursor } = await import("@cursor/sdk");
  const login = await Cursor.auth.login({
    store: null, openBrowser: false, apiKeyName: "Fleet - DriveCentric", signal,
    onLoginUrl: url => {
      signal.throwIfAborted();
      if (new URL(url).origin !== "https://cursor.com") throw Error("Invalid Cursor sign-in URL");
      show(url);
    },
  });
  if (!login.apiKey || !(login.apiKeyExpiresAtMs > Date.now())) throw Error("Invalid Cursor sign-in");
  return { id: crypto.randomUUID(), destination: grokDestination(host), key: login.apiKey, expires: login.apiKeyExpiresAtMs, routes: {} };
}

export async function grokCatalog(account: GrokAccount) {
  const { Cursor } = await import("@cursor/sdk");
  if (!account.key || !(account.expires > Date.now())) throw Error("Reconnect Grok Build");
  const items = await Cursor.models.list({ apiKey: account.key });
  const choices = new Map<string, GrokChoice>();
  for (const { id, displayName, variants } of items) {
    for (const variant of variants?.length ? variants : [undefined]) {
      const model: CursorModel = { id };
      if (variant?.params.length) model.params = variant.params.toSorted((a, b) => a.id.localeCompare(b.id));
      if (variant?.isMaxMode) model.maxMode = true;
      const key = Bun.SHA256.hash(JSON.stringify(model), "hex"), base = displayName || id, name = variant?.displayName;
      const variantName = name && name !== base ? name : model.params?.map(p => p.value).join(" · ");
      const title = !variantName ? base : variantName.startsWith(base) ? variantName : `${base} · ${variantName}`;
      const label = model.maxMode && !/\bmax\b/iu.test(title) ? `${title} · Max` : title;
      choices.set(key, { key, label, model });
    }
  }
  return [...choices.values()];
}

export async function grokSettings(config: ConfigStore, accounts: AccountStore) {
  if (!config.getRepo(DRIVE)) return null;
  const host = driveHost(config), account = accounts.grokBuild();
  let issue = "", choices: GrokChoice[] = [];
  if (!host) issue = `Pin DriveCentric to ${DRIVE_HOST} and enable that machine to use Grok Build.`;
  else if (account) {
    if (account.destination !== grokDestination(host) || !(account.expires > Date.now())) issue = "Reconnect Grok Build to use this machine and refresh your models.";
    else {
      try {
        choices = await grokCatalog(account);
        if (!choices.length) issue = "No models are available to this account.";
      } catch { issue = "Could not load team models. Retry or reconnect Grok Build."; }
    }
  }
  return {
    connected: !!account, canConnect: !!host, issue,
    tiers: Object.entries(TIERS).flatMap(([id, tier]) => tier.group === "crew" ? [{ id, label: tier.label }] : []),
    choices: choices.map(({ key, label }) => ({ key, label })),
    routes: Object.fromEntries(Object.entries(account?.routes ?? {}).map(([tier, { key, label }]) => [tier, { key, label }])),
  };
}

export const grokModelId = (tier: WorkerTierId, choice: GrokChoice) => `${tier}/${choice.label} (${choice.key.slice(0, 8)})`;
export function grokRoute(accounts: AccountStore, project: string, tier: WorkerTierId): ModelSelection | undefined {
  const choice = project === DRIVE && accounts.grokBuild()?.routes[tier];
  if (choice) return { provider: GROK_BUILD, modelId: grokModelId(tier, choice), thinkingLevel: "off", tier, family: "other" };
}
