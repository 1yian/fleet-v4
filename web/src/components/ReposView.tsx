import { useState } from "react";
import { FolderGit2, KeyRound, Play, Plus, ShieldCheck, Trash2 } from "lucide-react";
import type { MergePolicy, RepoConfig, SecretMeta } from "../types.ts";
import { api } from "../api.ts";

interface Props {
  repos: RepoConfig[];
  secrets: SecretMeta[];
  onRefresh: () => Promise<void>;
}

const EMPTY_REPO: RepoConfig = {
  id: "",
  name: "",
  path: "",
  baseBranch: "main",
  mergePolicy: "ask_on_breaking",
  sandbox: true,
  cowPaths: ["node_modules", ".venv", "target"],
  startupScript: "",
  verifyCommands: [],
  maxReviewRounds: 2,
};

export function ReposView({ repos, secrets, onRefresh }: Props) {
  const [selectedId, setSelectedId] = useState<string>(repos[0]?.id ?? "__new__");
  const [draft, setDraft] = useState<RepoConfig>(repos[0] ?? EMPTY_REPO);
  const [verifyText, setVerifyText] = useState((repos[0]?.verifyCommands ?? []).join("\n"));
  const [cowText, setCowText] = useState((repos[0]?.cowPaths ?? EMPTY_REPO.cowPaths).join(", "));
  const [saving, setSaving] = useState(false);
  const [testOutput, setTestOutput] = useState<{
    ok: boolean;
    durationMs: number;
    scrubbedOutput: string;
    redactionCount: number;
  } | null>(null);
  const [testing, setTesting] = useState(false);

  const [secretName, setSecretName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [secretScope, setSecretScope] = useState("global");

  const selectRepo = (repo: RepoConfig | null) => {
    setTestOutput(null);
    if (!repo) {
      setSelectedId("__new__");
      setDraft(EMPTY_REPO);
      setVerifyText("");
      setCowText(EMPTY_REPO.cowPaths.join(", "));
      return;
    }
    setSelectedId(repo.id);
    setDraft(repo);
    setVerifyText(repo.verifyCommands.join("\n"));
    setCowText(repo.cowPaths.join(", "));
  };

  const handleSaveRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.id.trim() || !draft.path.trim()) return;
    setSaving(true);
    try {
      const id = draft.id.trim();
      const payload: RepoConfig = {
        ...draft,
        id,
        name: draft.name.trim() || id,
        path: draft.path.trim(),
        verifyCommands: verifyText
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean),
        cowPaths: cowText
          .split(",")
          .map((l) => l.trim())
          .filter(Boolean),
      };
      await api.saveRepo(payload);
      await onRefresh();
      setSelectedId(payload.id);
      setDraft(payload);
    } finally {
      setSaving(false);
    }
  };

  const handleTestStartup = async () => {
    if (!draft.id.trim()) return;
    setTesting(true);
    setTestOutput(null);
    try {
      const res = await api.testRepoStartup(draft.id.trim());
      setTestOutput(res.result);
    } catch (err) {
      setTestOutput({
        ok: false,
        durationMs: 0,
        scrubbedOutput: err instanceof Error ? err.message : String(err),
        redactionCount: 0,
      });
    } finally {
      setTesting(false);
    }
  };

  const handleAddSecret = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!secretName.trim() || !secretValue.trim()) return;
    await api.setSecret(secretScope, secretName.trim(), secretValue);
    setSecretName("");
    setSecretValue("");
    await onRefresh();
  };

  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="h-12 shrink-0 px-5 border-b border-[var(--border-subtle)] flex items-center justify-between">
        <div className="flex items-center gap-2">
          <FolderGit2 className="h-4 w-4 text-[var(--text-secondary)]" />
          <h1 className="text-[14px] font-semibold text-[var(--text-primary)]">Repos, Startup Scripts & Secrets</h1>
        </div>
        <button
          type="button"
          onClick={() => selectRepo(null)}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-bg)] px-2.5 py-1 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]"
        >
          <Plus className="h-3.5 w-3.5" />
          Add Repo
        </button>
      </header>

      <div className="flex-1 overflow-y-auto px-5 py-6">
        <div className="mx-auto max-w-[880px] space-y-6">
          <div className="flex flex-wrap gap-1.5">
            {repos.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => selectRepo(r)}
                className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
                  selectedId === r.id
                    ? "border-[var(--text-primary)] bg-[var(--bg-active)] text-[var(--text-primary)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {r.id}
              </button>
            ))}
          </div>

          <form
            onSubmit={handleSaveRepo}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Repository Policy & Worker Startup
              </h2>
              {selectedId !== "__new__" && (
                <button
                  type="button"
                  onClick={async () => {
                    await api.deleteRepo(selectedId);
                    await onRefresh();
                    selectRepo(null);
                  }}
                  className="inline-flex items-center gap-1 text-xs text-rose-400 hover:text-rose-300"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Remove
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="space-y-1">
                <span className="text-[11px] text-[var(--text-muted)]">Repo ID</span>
                <input
                  value={draft.id}
                  onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                  placeholder="cleo"
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
                />
              </label>
              <label className="space-y-1 sm:col-span-2">
                <span className="text-[11px] text-[var(--text-muted)]">Local Git Path</span>
                <input
                  value={draft.path}
                  onChange={(e) => setDraft({ ...draft, path: e.target.value })}
                  placeholder="/Users/yian/Projects/my-repo"
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
                />
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="space-y-1">
                <span className="text-[11px] text-[var(--text-muted)]">Merge Policy (Hard Limit)</span>
                <select
                  value={draft.mergePolicy}
                  onChange={(e) => setDraft({ ...draft, mergePolicy: e.target.value as MergePolicy })}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none"
                >
                  <option value="ask_on_breaking">Ask captain on breaking change (Jev gate)</option>
                  <option value="ask_always">Always ask captain before merge</option>
                  <option value="auto">Auto-merge when verified green</option>
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[var(--text-muted)]">Base Branch</span>
                <input
                  value={draft.baseBranch}
                  onChange={(e) => setDraft({ ...draft, baseBranch: e.target.value })}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:outline-none"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[var(--text-muted)]">CoW Pre-clone Paths</span>
                <input
                  value={cowText}
                  onChange={(e) => setCowText(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:outline-none"
                />
              </label>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-[var(--text-muted)]">
                  Worker Startup Script (runs host-side with repo secrets BEFORE worker spawns)
                </span>
                {selectedId !== "__new__" && (
                  <button
                    type="button"
                    disabled={testing}
                    onClick={() => void handleTestStartup()}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] hover:border-[var(--border-strong)]"
                  >
                    <Play className="h-3 w-3" />
                    {testing ? "Running..." : "Test Startup Script"}
                  </button>
                )}
              </div>
              <textarea
                value={draft.startupScript}
                onChange={(e) => setDraft({ ...draft, startupScript: e.target.value })}
                rows={4}
                placeholder={"# Example: hydrate local auth or warm deps using repo secrets\n# echo \"NPM_TOKEN=$NPM_TOKEN\" > .npmrc.local"}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
              />
              {testOutput && (
                <div
                  className={`rounded-lg border p-2.5 font-mono text-[11px] whitespace-pre-wrap ${
                    testOutput.ok
                      ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-300"
                      : "border-rose-500/30 bg-rose-500/5 text-rose-300"
                  }`}
                >
                  <div>
                    {testOutput.ok ? "PASS" : "FAIL"} ({testOutput.durationMs}ms · {testOutput.redactionCount} redacted)
                  </div>
                  <div className="mt-1 text-[var(--text-primary)]">{testOutput.scrubbedOutput || "(no output)"}</div>
                </div>
              )}
            </div>

            <div className="space-y-1">
              <span className="text-[11px] text-[var(--text-muted)]">
                Internal Verification Commands (one per line, replaces external no-mistakes CLI)
              </span>
              <textarea
                value={verifyText}
                onChange={(e) => setVerifyText(e.target.value)}
                rows={3}
                placeholder={"bun run lint\nbun test"}
                className="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--border-strong)] focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-between pt-2">
              <label className="inline-flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={draft.sandbox}
                  onChange={(e) => setDraft({ ...draft, sandbox: e.target.checked })}
                  className="rounded border-[var(--border-strong)]"
                />
                Enforce OS filesystem sandbox (Seatbelt / bwrap) for workers
              </label>
              <button
                type="submit"
                disabled={saving}
                className="rounded-lg bg-[var(--accent-bg)] px-4 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {saving ? "Saving..." : "Save Repository"}
              </button>
            </div>
          </form>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              <div>
                <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-primary)]">
                  Write-Only Secret Vault & Redaction Shield
                </h2>
                <p className="text-[11px] text-[var(--text-muted)]">
                  Secrets are injected ONLY into host startup scripts. Workers never receive them in env, and the scrubber redacts raw, base64, and URL-encoded forms from all tool output and model payloads.
                </p>
              </div>
            </div>

            <form onSubmit={handleAddSecret} className="grid grid-cols-1 sm:grid-cols-12 gap-2">
              <input
                value={secretName}
                onChange={(e) => setSecretName(e.target.value)}
                placeholder="SECRET_NAME"
                className="sm:col-span-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:outline-none"
              />
              <input
                type="password"
                value={secretValue}
                onChange={(e) => setSecretValue(e.target.value)}
                placeholder="Secret value (never shown again)"
                className="sm:col-span-5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:outline-none"
              />
              <select
                value={secretScope}
                onChange={(e) => setSecretScope(e.target.value)}
                className="sm:col-span-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1.5 text-xs text-[var(--text-primary)] focus:outline-none"
              >
                <option value="global">global</option>
                {repos.map((r) => (
                  <option key={r.id} value={r.id}>
                    repo:{r.id}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                className="sm:col-span-2 rounded-lg bg-[var(--accent-bg)] px-3 py-1.5 text-xs font-medium text-[var(--accent-fg)] hover:bg-[var(--accent-hover)]"
              >
                Store
              </button>
            </form>

            <div className="divide-y divide-[var(--border-subtle)] rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
              {secrets.map((sec) => (
                <div key={`${sec.scope}:${sec.name}`} className="flex items-center justify-between px-3 py-2 text-xs">
                  <div className="flex items-center gap-2.5">
                    <KeyRound className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <span className="font-mono font-medium text-[var(--text-primary)]">{sec.name}</span>
                    <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                      {sec.scope}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">{sec.masked}</span>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await api.deleteSecret(sec.scope, sec.name);
                      await onRefresh();
                    }}
                    className="text-rose-400 hover:text-rose-300 p-1"
                    title="Delete secret"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
              {secrets.length === 0 && (
                <div className="px-3 py-4 text-center text-xs text-[var(--text-muted)]">
                  No secrets stored yet.
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
