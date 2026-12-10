import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const TIER_NAME_RE = /^[a-z][a-z0-9-]*$/u;

export class PiTiersError extends Error {}

export interface ParsedTierSpec {
  readonly provider: string;
  readonly pin: string;
  readonly model: string;
  readonly effort: string;
  readonly hasEffort: boolean;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function parseTierSpec(spec: string, defaultEffort = "low"): ParsedTierSpec {
  const colon = spec.lastIndexOf(":");
  const suffix = colon > 0 ? spec.slice(colon + 1) : "";
  const hasEffort = THINKING_LEVELS.has(suffix);
  const left = hasEffort ? spec.slice(0, colon) : spec;
  const effort = hasEffort ? suffix : defaultEffort;
  const slash = left.indexOf("/");
  if (slash < 1) return { provider: left, pin: "", model: "", effort, hasEffort };
  const [provider = "", pin = ""] = left.slice(0, slash).split("@");
  return { provider, pin, model: left.slice(slash + 1), effort, hasEffort };
}

function extractAccounts(raw: unknown): Record<string, readonly string[]> {
  if (!isPlainObject(raw)) return {};
  const accounts: Record<string, readonly string[]> = {};
  for (const [alias, members] of Object.entries(raw)) {
    if (!Array.isArray(members)) continue;
    const valid = members.filter((m): m is string => typeof m === "string" && m.length > 0);
    if (valid.length) accounts[alias] = valid;
  }
  return accounts;
}

export function piTiersSignature(path: string): string {
  try {
    const st = statSync(path);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}

export function readPiTiers(path: string): {
  readonly accounts: Record<string, readonly string[]>;
  readonly tiers: Record<string, readonly string[]>;
  readonly present: boolean;
} {
  if (!existsSync(path)) return { accounts: {}, tiers: {}, present: false };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isPlainObject(parsed)) return { accounts: {}, tiers: {}, present: false };
    const accounts = extractAccounts(parsed["accounts"]);
    const tiers: Record<string, readonly string[]> = {};
    if (isPlainObject(parsed["tiers"])) {
      for (const [name, entry] of Object.entries(parsed["tiers"])) {
        if (!isPlainObject(entry) || !Array.isArray(entry["chain"])) continue;
        const chain = entry["chain"].filter((s): s is string => typeof s === "string" && s.length > 0);
        if (chain.length) tiers[name] = chain;
      }
    }
    return { accounts, tiers, present: true };
  } catch {
    return { accounts: {}, tiers: {}, present: false };
  }
}

export function toPiTierSpec(
  spec: string,
  accounts: Readonly<Record<string, readonly string[]>>,
  accountBase: (id: string) => string | undefined,
): string {
  const { provider, pin, model, effort, hasEffort } = parseTierSpec(spec);
  if (!provider || !model) throw new PiTiersError(`Invalid model spec '${spec}'`);
  let piProvider = pin || provider;
  if (!pin && !Object.hasOwn(accounts, provider)) {
    const matchingAliases = Object.entries(accounts)
      .filter(([, members]) => members.length > 0 && members.every((m) => accountBase(m) === provider))
      .map(([alias]) => alias);
    if (matchingAliases.length === 1) piProvider = matchingAliases[0]!;
  }
  if (piProvider.includes("@") || piProvider.includes("/")) throw new PiTiersError(`Invalid provider '${piProvider}'`);
  return hasEffort ? `${piProvider}/${model}:${effort}` : `${piProvider}/${model}`;
}

export function fromPiTierProvider(
  provider: string,
  accounts: Readonly<Record<string, readonly string[]>>,
  accountBase: (id: string) => string | undefined,
): { readonly provider: string; readonly account: string | null } {
  if (Object.hasOwn(accounts, provider)) return { provider, account: null };
  const aliasEntry = Object.entries(accounts).find(([, members]) => members.includes(provider));
  if (aliasEntry) return { provider: aliasEntry[0], account: provider };
  const base = accountBase(provider);
  if (base && base !== provider) return { provider: base, account: provider };
  return { provider, account: null };
}

function atomicWriteFile(targetPath: string, content: string, mode: number) {
  const dir = dirname(targetPath);
  const tmp = join(dir, `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode });
    renameSync(tmp, targetPath);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function writePiTierChain(
  path: string,
  tierName: string,
  chain: readonly string[],
  opts: {
    readonly defaultDescription: string;
    readonly accountBase: (id: string) => string | undefined;
    readonly createIfMissing?: boolean;
  },
): readonly string[] {
  if (!TIER_NAME_RE.test(tierName) || tierName === "auto") throw new PiTiersError(`Invalid Pi tier name '${tierName}'`);
  if (!chain.length) throw new PiTiersError("Routing chain must contain at least one model");

  let originalRaw: string | null = null;
  let root: Record<string, unknown> = {};
  let mode = 0o644;

  let lstat: ReturnType<typeof lstatSync> | null = null;
  try { lstat = lstatSync(path); } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }

  if (lstat) {
    if (lstat.isSymbolicLink() && !existsSync(path)) throw new PiTiersError(`Cannot update ${path}: broken symlink`);
    const st = statSync(path);
    if (st.isDirectory()) throw new PiTiersError(`Cannot update ${path}: path is a directory`);
    mode = lstat.isSymbolicLink() ? 0o644 : (st.mode & 0o777) | 0o600;
    originalRaw = readFileSync(path, "utf8");
    let parsed: unknown;
    try { parsed = JSON.parse(originalRaw); } catch (err) {
      throw new PiTiersError(`Cannot update ${path}: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
    }
    if (!isPlainObject(parsed)) throw new PiTiersError(`Cannot update ${path}: root must be a JSON object`);
    root = parsed;
  } else if (opts.createIfMissing === false) {
    return chain;
  }

  if (root["tiers"] !== undefined && !isPlainObject(root["tiers"])) {
    throw new PiTiersError(`Cannot update ${path}: 'tiers' must be a JSON object`);
  }
  const existingTiers: Record<string, unknown> = isPlainObject(root["tiers"]) ? root["tiers"] : {};
  const existingTierRaw = Object.hasOwn(existingTiers, tierName) ? existingTiers[tierName] : undefined;
  if (existingTierRaw !== undefined && !isPlainObject(existingTierRaw)) {
    throw new PiTiersError(`Cannot update ${path}: 'tiers.${tierName}' must be a JSON object`);
  }
  const existingTier: Record<string, unknown> = isPlainObject(existingTierRaw) ? existingTierRaw : {};
  const accounts = extractAccounts(root["accounts"]);
  const piChain = chain.map((spec) => toPiTierSpec(spec, accounts, opts.accountBase));

  const nextTier: Record<string, unknown> = {
    ...existingTier,
    ...(typeof existingTier["description"] === "string" && existingTier["description"].length > 0 ? {} : { description: opts.defaultDescription }),
    chain: piChain,
  };
  const nextDoc: Record<string, unknown> = {
    ...root,
    tiers: { ...existingTiers, [tierName]: nextTier },
  };
  const nextRaw = `${JSON.stringify(nextDoc, null, 2)}\n`;
  if (originalRaw === nextRaw) return piChain;

  mkdirSync(dirname(path), { recursive: true });
  if (originalRaw !== null) atomicWriteFile(`${path}.bak`, originalRaw, mode);
  atomicWriteFile(path, nextRaw, mode);
  return piChain;
}
