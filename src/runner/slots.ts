import { lstatSync, renameSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { clone } from "./dependencies.ts";

async function inputs(root: string) {
  const checkout = await realpath(root);
  const readInput = async (path: string) => {
    const resolved = await realpath(join(checkout, path));
    const rel = relative(checkout, resolved);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !(await stat(resolved)).isFile()) return null;
    return readFile(resolved);
  };
  const [manifest, lock] = await Promise.all([readInput("package.json"), readInput("bun.lock")]);
  if (!manifest || !lock) return null;
  const pkg = JSON.parse(manifest.toString()) as { workspaces?: unknown; patchedDependencies?: Record<string, string> };
  if (pkg.workspaces) return null;
  const hash = new Bun.CryptoHasher("sha256").update(manifest).update(lock);
  for (const patch of Object.values(pkg.patchedDependencies ?? {})) {
    if (!patch.startsWith("patches/") || patch.split("/").includes("..")) return null;
    const content = await readInput(patch);
    if (!content) return null;
    hash.update(content);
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
  lowSpace = false;

  constructor(home: string) {
    this.slots = [0, 1].map(i => ({ path: join(home, "dependency-slots", String(i)) }));
  }

  async take(root: string, worktree: string) {
    const [source, target] = await Promise.all([sourceKey(root), inputs(worktree)]);
    if (!source || source.hash !== target) return null;
    const slot = this.slots.find(s => s.root === root), ready = slot?.ready;
    const valid = slot && ready?.version === source.version && await unchanged(root, join(slot.path, "stamp")).catch(() => false);
    const destination = join(worktree, "node_modules");
    if (lstatSync(destination, { throwIfNoEntry: false })) return null;
    let hit = false;
    if (slot && ready && slot.ready === ready) {
      slot.ready = undefined;
      if (valid) try {
        renameSync(join(slot.path, "node_modules"), destination);
        hit = true;
      } catch {}
    }
    return { hit, refill: () => this.refill(root, source.version) };
  }

  private refill(root: string, version: string) {
    const slot = this.slots.find(s => s.root === root) ?? this.slots.find(s => !s.filling);
    if (this.lowSpace || !slot || slot.filling || (slot.root === root && slot.ready)) return;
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
    const stamp = join(path, "stamp");
    await writeFile(stamp, "");
    if (!await clone(join(root, "node_modules"), join(path, "node_modules"))) return false;
    return (await sourceKey(root))?.version === version && await unchanged(root, stamp);
  }

  async reclaim() {
    for (const slot of this.slots) {
      if (slot.filling || !this.lowSpace) continue;
      slot.ready = undefined;
      slot.filling = (async () => {
        if (!(await lstat(dirname(slot.path))).isDirectory() || !(await lstat(slot.path)).isDirectory()) return;
        if ((await readdir(slot.path)).sort().join("\n") !== "node_modules\nstamp") return;
        if (!(await lstat(join(slot.path, "stamp"))).isFile() || !(await lstat(join(slot.path, "node_modules"))).isDirectory()) return;
        await rm(slot.path, { recursive: true });
      })().catch(() => {}).finally(() => { slot.filling = undefined; });
      await slot.filling;
    }
  }

  async drain() { await Promise.all(this.slots.map(s => s.filling)); }
}
