import type { HostConfig } from "../config/schema.ts";
import { runOnHost, shellQuote } from "./hosts.ts";

type Checkout = { host: HostConfig; path: string };
const run = ({ host, path }: Checkout, cmd: string) => runOnHost(host, `export PATH="$PATH:$HOME/.local/bin:$HOME/.nix-profile/bin:/opt/homebrew/bin"; ${cmd}`, { cwd: path, timeoutMs: 30_000 });
const publicName = (name: string) => name.length <= 160 && /^[\p{L}\p{N}][\p{L}\p{N}._/-]*$/u.test(name) && !/fleet|(?:^|[^a-z0-9])c-\d+(?:$|[^a-z0-9])/iu.test(name) && !name.startsWith('refs/');
const lines = (s: string) => s.trim().split(/\s+/u).filter(Boolean);

export async function branchInventory(repo: Checkout, strict: boolean) {
  const fail = strict ? "exit 1" : "true";
  const local = await run(repo, "git for-each-ref --sort=-committerdate --format='%(refname:strip=2)' refs/heads");
  const remote = await run(repo, `for r in $(git remote); do a=$(git remote get-url --all "$r") || ${fail}; b=$(git remote get-url --push --all "$r") || ${fail}; printf '%s\\n%s\\n' "$a" "$b" | sort -u | while IFS= read -r u; do if [ -n "$u" ]; then GIT_TERMINAL_PROMPT=0 git ls-remote --heads "$u" || ${fail}; fi; done || ${fail}; done`);
  if (!local.ok || (strict && !remote.ok)) throw Error("Could not verify branch availability on all remotes.");
  return { local: lines(local.stdout), remote: remote.ok ? remote.stdout.split('\n').flatMap(l => l.match(/\trefs\/heads\/(.+)$/u)?.[1] ?? []) : [] };
}

const explicitPattern = (docs: string) => {
  const raw = docs.match(/^\W*branch[- _]?name[- _]?(?:pattern|regex)\s*[:=]\s*`?([^`\n]+?)`?\s*$/imu)?.[1];
  try { return raw ? new RegExp(raw) : undefined; } catch { return undefined; }
};
const prefixOf = (name: string) => name.includes('/') ? name.split('/')[0] + '/' : '';

export async function branchRule(repo: Checkout, base: string, remote: string[]) {
  const [recent, merged, docs] = await Promise.all([
    run(repo, "git for-each-ref --sort=-committerdate --format='%(refname:strip=3)' refs/remotes/origin"),
    run(repo, 'case "$(git remote get-url origin 2>/dev/null)" in *github.com*) gh pr list --state merged --limit 100 --json headRefName --jq \'.[].headRefName\';; esac'),
    run(repo, `for f in CONTRIBUTING.md AGENTS.md CLAUDE.md; do git show ${shellQuote(base)}:"$f" 2>/dev/null | grep -i -C 2 'branch'; done`),
  ]);
  const examples = [...new Set([...lines(merged.stdout), ...lines(recent.stdout), ...remote])].filter(n => n !== base && n !== 'HEAD' && publicName(n)).slice(0, 60);
  const guidelines = docs.stdout.trim(), pattern = explicitPattern(guidelines), prefixes = examples.map(prefixOf);
  const style = (name: string) => publicName(name) && (!prefixes.length || prefixes.includes(prefixOf(name)));
  const accepts = (name: string) => style(name) && (!pattern || pattern.test(name));
  return { guidelines, examples, prefixes, style, accepts, fit: (name: string) => accepts(name) ? accepts : style };
}
export type BranchRule = Awaited<ReturnType<typeof branchRule>>;

export async function suggestBranch(repo: Checkout, title: string, rule: BranchRule, propose: (context: string) => Promise<string | undefined>) {
  const { examples, prefixes } = rule;
  const slug = title.toLowerCase().replaceAll(/fleet(?:-v4)?|\bc-\d+\b/gu, '').match(/[\p{L}\p{N}]+/gu)?.slice(0, 8).join('-').slice(0, 72) || 'update';
  const prefix = prefixes.find(p => p && title.toLowerCase().startsWith(p.slice(0,-1))) ?? prefixes.find(p => p === (/\b(fix|bug|repair)\b/iu.test(title) ? 'fix/' : 'feat/')) ?? prefixes[0] ?? '';
  if (examples.length || rule.guidelines) {
    const proposed = await propose(JSON.stringify({ title, examples, branchGuidelines: rule.guidelines.slice(0, 5000) })).catch(() => undefined);
    if (proposed && rule.accepts(proposed) && (await run(repo, `git check-ref-format --branch ${shellQuote(proposed)}`)).ok) return proposed;
  }
  return prefix + slug;
}

export const conflicts = (candidate: string, names: Iterable<string>) => Array.from(names).some(n => n === candidate || n.startsWith(candidate + '/') || candidate.startsWith(n + '/'));

export async function checkRename(repo: Checkout, old: string, name: string, rule: BranchRule) {
  if (!rule.accepts(name)) throw Error("Choose a branch name that follows the repository's branch convention, without Fleet identifiers.");
  const previous = shellQuote(old);
  const prs = await run(repo, `set -e; case "$(git remote get-url origin 2>/dev/null)" in *github.com*) gh pr list --head ${previous} --state all --limit 1 --json number --jq '.[].number';; esac`);
  if (!prs.ok || prs.stdout.trim()) throw Error(prs.ok ? 'A pull request already exists for this branch.' : 'Could not verify pull request history.');
}

export async function applyRename(repo: Checkout, old: string, name: string) {
  const previous = shellQuote(old), next = shellQuote(name);
  const result = await run(repo, `set -e; test "$(git branch --show-current)" = ${previous}; git check-ref-format --branch ${next} >/dev/null; if git rev-parse --verify --quiet '@{upstream}' >/dev/null || git config --get branch.${previous}.merge >/dev/null; then echo 'Branch has an upstream' >&2; exit 1; fi; git branch -m ${previous} ${next}`);
  if (!result.ok) throw Error(`Cannot rename branch: ${result.stderr.trim() || 'worktree branch changed'}`);
}
