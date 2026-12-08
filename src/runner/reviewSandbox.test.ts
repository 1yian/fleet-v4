import { expect, test } from "bun:test";
import { reviewLaunchArgs, reviewerProtectedPaths } from "./reviewSandbox.ts";

const paths = { protectedPaths: reviewerProtectedPaths("/Users/test", "/custom fleet"), copy: "/work/review", gitDir: "/repo/.git", scratch: "/private/tmp/reviewer" };
const darwin = { ...paths, os: "Darwin", darwinGit: "/Applications/Custom Xcode.app/Contents/Developer/usr/bin/git" };
test("Seatbelt denies checkout and common-dir writes; only scratch is writable", () => {
  const [bin, , profile] = reviewLaunchArgs(darwin, "pwd");
  expect(bin).toBe("/usr/bin/sandbox-exec");
  expect(profile).toContain('(deny file-write*)\n(allow file-write* (subpath "/private/tmp/reviewer") (literal "/dev/null"))');
  expect(profile).toContain('(deny network*)');
  for (const operation of ['job-creation', 'appleevent-send', 'file-link']) expect(profile).toContain(`(deny ${operation})`);
  expect(profile).toContain('(deny mach-lookup (global-name "com.apple.SecurityServer")');
  expect(profile).toContain('(global-name-prefix "com.apple.securityd.")');
  expect(profile).toContain('(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd")');
  expect(profile).toContain('(deny process-exec* file-map-executable file-read-data (literal "/usr/bin/open") (literal "/bin/launchctl") (literal "/usr/bin/osascript"))');
  expect(profile).not.toContain('(deny file-read-data)');
  const readRule = profile?.split('\n').find(line => line.startsWith('(deny file-read* '));
  for (const path of ['/Users/test/.fleet-v4/secrets', '/custom fleet/secrets', '/Users/test/.ssh', '/Users/test/.pi/agent/auth.json', '/Users/test/Library/Keychains', '/Library/Keychains']) {
    expect(readRule).toContain(`(subpath ${JSON.stringify(path)})`);
  }
  expect(profile).toEndWith('(deny file-write* (subpath "/work/review") (subpath "/repo/.git"))');
});
test("Darwin reviewer PATH prefers the host developer tools and rejects a missing or invalid Git path", () => {
  expect(reviewLaunchArgs(darwin, "git --version")).toContain("PATH=/Applications/Custom Xcode.app/Contents/Developer/usr/bin:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin");
  for (const darwinGit of [undefined, "git", "/usr/bin/git", "/usr//bin/git", "/tools:./bin/git", "/tools\n/bin/git"]) {
    expect(() => reviewLaunchArgs({ ...darwin, darwinGit }, "git --version")).toThrow("Cannot resolve real Git binary");
  }
});
test("reviewer Git skips host system and global credential-helper configuration", () => {
  for (const launch of [darwin, { ...paths, os: "Linux" }]) {
    const argv = reviewLaunchArgs(launch, 'pwd');
    expect(argv).toContain('GIT_CONFIG_NOSYSTEM=1');
    expect(argv).toContain('GIT_CONFIG_GLOBAL=/dev/null');
  }
});
test("bubblewrap exposes both repository mounts read-only and binds only private scratch writable", () => {
  const argv = reviewLaunchArgs({ ...paths, os: "Linux" }, "pwd");
  const mounts = (flag: string) => argv.flatMap((v, i) => v === flag ? [argv.slice(i+1, i+3)] : []);
  expect(mounts("--bind")).toEqual([[paths.scratch, paths.scratch]]);
  expect(mounts("--ro-bind")).toEqual([[paths.copy, paths.copy], [paths.gitDir, paths.gitDir]]);
  expect(argv).toContain('PATH=/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin');
  expect(argv).toContain('--unshare-all');
  expect(argv).not.toContain('--share-net');
  expect(mounts('--ro-bind-try').map(([source]) => source)).toEqual(['/usr', '/bin', '/lib', '/lib64', '/etc/ld.so.cache']);
  expect(() => reviewLaunchArgs({ ...paths, copy: '/Users/test', os: 'Linux' }, 'pwd')).toThrow('overlaps review mount');
  expect(() => reviewLaunchArgs({ ...paths, os: "unknown" }, "pwd")).toThrow();
});
