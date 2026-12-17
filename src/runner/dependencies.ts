import { lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

export const present = (path: string) => lstat(path).then(() => true, () => false);

export async function clone(source: string, destination: string): Promise<boolean> {
  const methods = process.platform === "darwin"
    ? [[process.execPath, join(import.meta.dir, "clonefile.ts")], ["cp", "-cR"]]
    : [["cp", "-a", "--reflink=auto"]];
  for (const method of [...methods, ["cp", "-a"]]) {
    try {
      const copy = Bun.spawn([...method, source, destination], { stdout: "ignore", stderr: "ignore" });
      if (await copy.exited === 0) return true;
    } catch {}
    await rm(destination, { recursive: true, force: true });
  }
  return false;
}

export async function copyDependency(roots: readonly string[], worktree: string, rel: string): Promise<boolean> {
  const destination = join(worktree, rel);
  if (await present(destination)) return false;
  for (const root of roots) {
    const source = join(root, rel);
    if (!await present(source)) continue;
    const parent = dirname(destination);
    await mkdir(parent, { recursive: true });
    const stage = await mkdtemp(join(parent, ".fleet-copy-"));
    try {
      const copy = join(stage, "copy");
      if (!await clone(source, copy) || await present(destination)) return false;
      await rename(copy, destination);
      return true;
    } finally { await rm(stage, { recursive: true, force: true }); }
  }
  return false;
}
