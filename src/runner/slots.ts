import { renameSync } from "node:fs";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clone, present } from "./dependencies.ts";

async function inputs(root: string) {
  const [manifest, lock] = await Promise.all([readFile(join(root, "package.json")), readFile(join(root, "bun.lock"))]);
  const pkg = JSON.parse(manifest.toString()) as { workspaces?: unknown; patchedDependencies?: Record<string, string> };
  if (pkg.workspaces) return null;
  const hash = new Bun.CryptoHasher("sha256").update(manifest).update(lock);
  for (const patch of Object.values(pkg.patchedDependencies ?? {})) {
    if (!patch.startsWith("patches/") || patch.split("/").includes("..")) return null;
    hash.update(await readFile(join(root, patch)));
  }
  return hash.digest("hex");
}

async function sourceKey(root: string) {
  const stat = await lstat(join(root, "node_modules"), { bigint: true });
  const hash = stat.isDirectory() && await inputs(root);
  return hash ? { hash, version: `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${hash}` } : null;
}

async function unchanged(root: string, stamp: string) {
  const scan = Bun.spawn(["find", join(root, "node_modules"), "-cnewer", stamp, "-print", "-quit"], { stdout: "pipe", stderr: "ignore", timeout: 10_000 });
  const [changed, code] = await Promise.all([new Response(scan.stdout).text(), scan.exited]);
  return code === 0 && !changed;
}

type Slot = { readonly path: string; root?: string; ready?: { version: string }; filling?: Promise<void> };

export class DependencySlots {
  private readonly slots: Slot[];

  constructor(home: string) {
    this.slots = [0, 1].map(i => ({ path: join(home, "dependency-slots", String(i)) }));
  }

  check(root: string) {
    const slot = this.slots.find(s => s.root === root), ready = slot?.ready;
    const clean = slot && ready && unchanged(root, join(slot.path, "stamp")).catch(() => false);
    return async (worktree: string) => {
      const [source, target] = await Promise.all([sourceKey(root), inputs(worktree)]);
      if (!source || source.hash !== target || await present(join(worktree, "node_modules"))) return null;
      let hit = false;
      const valid = ready?.version === source.version && await clean;
      if (slot && ready && slot.ready === ready) {
        slot.ready = undefined;
        if (valid) try {
          renameSync(join(slot.path, "node_modules"), join(worktree, "node_modules"));
          hit = true;
        } catch {}
      }
      return { hit, refill: () => this.refill(root, source.version) };
    };
  }

  private refill(root: string, version: string) {
    const slot = this.slots.find(s => s.root === root) ?? this.slots.find(s => !s.filling);
    if (!slot || slot.filling || (slot.root === root && slot.ready)) return;
    this.slots.splice(this.slots.indexOf(slot), 1);
    this.slots.push(slot);
    slot.root = root;
    slot.ready = undefined;
    slot.filling = this.fill(slot.path, root, version).then(ready => {
      if (ready) slot.ready = { version };
    }).catch(() => {}).finally(() => { slot.filling = undefined; });
  }

  private async fill(path: string, root: string, version: string) {
    await rm(path, { recursive: true, force: true });
    await mkdir(path, { recursive: true, mode: 0o700 });
    await writeFile(join(path, "stamp"), "");
    if (!await clone(join(root, "node_modules"), join(path, "node_modules"))) return false;
    return (await sourceKey(root))?.version === version;
  }

  async drain() { await Promise.all(this.slots.map(s => s.filling)); }
}
