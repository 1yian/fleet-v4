import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareReviewCopy } from "./reviewCopy.ts";

export function git(cwd: string, ...args: string[]) {
  const p = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd });
  if (p.exitCode) throw new Error(p.stderr.toString());
  return p.stdout.toString().trim();
}
test("refreshes a detached review copy, preserving dirty and unexpected heads", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-copy-"));
  try {
    git(root, "init", "builder");
    const builder = join(root, "builder");
    git(builder, "commit", "--allow-empty", "-m", "base");
    const base = git(builder, "rev-parse", "HEAD");
    const copy = await prepareReviewCopy(undefined, builder, base);
    git(builder, "commit", "--allow-empty", "-m", "next");
    const head = git(builder, "rev-parse", "HEAD");
    writeFileSync(join(copy, "keep"), "important");
    await expect(prepareReviewCopy(undefined, builder, head)).rejects.toThrow("Cannot prepare");
    expect(readFileSync(join(copy, "keep"), "utf8")).toBe("important");
    rmSync(join(copy, "keep"));
    expect(git(copy, "rev-parse", "HEAD")).toBe(base);
    await prepareReviewCopy(undefined, builder, head);
    expect(git(copy, "rev-parse", "HEAD")).toBe(head);
    git(copy, "commit", "--allow-empty", "-m", "unexpected");
    const unexpected = git(copy, "rev-parse", "HEAD");
    await expect(prepareReviewCopy(undefined, builder, head)).rejects.toThrow("Cannot prepare");
    expect(git(copy, "rev-parse", "HEAD")).toBe(unexpected);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
