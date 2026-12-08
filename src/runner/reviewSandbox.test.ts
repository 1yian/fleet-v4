import { expect, test } from "bun:test";
import { reviewLaunchArgs } from "./reviewSandbox.ts";

const paths = { copy: "/work/review", gitDir: "/repo/.git", scratch: "/private/tmp/reviewer" };
test("Seatbelt denies checkout and common-dir writes; only scratch is writable", () => {
  const [bin, , profile] = reviewLaunchArgs({ ...paths, os: "Darwin" }, "pwd");
  expect(bin).toBe("/usr/bin/sandbox-exec");
  expect(profile).toContain('(deny file-write*)\n(allow file-write* (subpath "/private/tmp/reviewer")');
  expect(profile).toEndWith('(deny file-write* (subpath "/work/review") (subpath "/repo/.git"))');
});
test("bubblewrap exposes both repository mounts read-only and binds only private scratch writable", () => {
  const argv = reviewLaunchArgs({ ...paths, os: "Linux" }, "pwd");
  const mounts = (flag: string) => argv.flatMap((v, i) => v === flag ? [argv.slice(i+1, i+3)] : []);
  expect(mounts("--bind")).toEqual([[paths.scratch, paths.scratch]]);
  expect(mounts("--ro-bind")).toEqual([[paths.copy, paths.copy], [paths.gitDir, paths.gitDir]]);
  expect(() => reviewLaunchArgs({ ...paths, os: "unknown" }, "pwd")).toThrow();
});
