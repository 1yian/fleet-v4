import { useCallback, useEffect, useState } from "react";
import { Brain, Cpu, FolderGit2, KeyRound, Layers, Loader2, Play, Plus, RefreshCw, Server, Search, Sliders, Trash2 } from "lucide-react";
import { api } from "../api.ts";
import type { BootstrapPayload, DiscoveredRepo, DreamerCheckpoint, MemoryScope, MergePolicy, RepoConfig, Rigor, SecretMeta } from "../types.ts";
import { InstructionsSection } from "./InstructionsSection.tsx";
import { Badge, Button, Input, SegmentedControl, Select, SettingRow, SettingSection, SidebarOpenButton, StatusDot, Textarea } from "./ui.tsx";

import { AccountsView } from "./AccountsView.tsx";

import { RoutingView } from "./RoutingView.tsx";

export type SettingsTab = "general" | "projects" | "machines" | "lanes" | "models" | "accounts";

interface Props {
  data: BootstrapPayload; initialTab?: SettingsTab; projectId?: string; theme: "dark" | "light";
  sidebarCollapsed?: boolean; onToggleSidebar?: () => void; onToggleTheme: (next: "dark" | "light") => void;
  charterRevision: number;
  onOpenLane: (id: string) => void;
  onRefresh: () => Promise<void>; onAskFirstMate: (prompt: string) => void;
}

const NAV_ITEMS: Array<{ id: SettingsTab; label: string; icon: typeof Sliders }> = [
  { id: "general", label: "General", icon: Sliders },
  { id: "projects", label: "Projects", icon: FolderGit2 },
  { id: "machines", label: "Machines", icon: Server },
  { id: "lanes", label: "Lanes & Memory", icon: Layers },
  { id: "accounts", label: "Accounts", icon: KeyRound },
  { id: "models", label: "Models", icon: Cpu },
];

const Notice = ({ text }: { text: string | null }) =>
  text ? <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-[12.5px] text-[var(--text-secondary)]">{text}</div> : null;

export function SettingsView({ data, initialTab = "general", projectId, theme, sidebarCollapsed, onToggleSidebar, onToggleTheme, charterRevision, onOpenLane, onRefresh, onAskFirstMate }: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  useEffect(() => setTab(initialTab), [initialTab]);
  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="h-14 shrink-0 px-5 sm:px-7 border-b border-[var(--border-hairline)] flex items-center gap-2">
        <SidebarOpenButton show={sidebarCollapsed} onClick={onToggleSidebar} />
        <h1 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)]">Settings</h1>
      </header>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[1040px] px-5 sm:px-7 py-7 flex flex-col md:flex-row gap-7 md:gap-10">
          <nav aria-label="Settings sections" className="md:w-[220px] shrink-0 flex md:flex-col gap-1 overflow-x-auto pb-1 md:pb-0">
            {NAV_ITEMS.map(({ id, label, icon: Icon }) => (
              <button key={id} type="button" aria-current={tab === id ? "true" : undefined} onClick={() => setTab(id)} className={`fleet-press flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-[14px] whitespace-nowrap cursor-pointer ${tab === id ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`}>
                <Icon className="h-4.5 w-4.5 text-[var(--text-muted)] shrink-0" /><span>{label}</span>
              </button>
            ))}
          </nav>
          <div key={tab} className="fleet-view-enter flex-1 min-w-0 space-y-6 pb-10">
            {tab === "general" && <GeneralSection data={data} charterRevision={charterRevision} theme={theme} onToggleTheme={onToggleTheme} onRefresh={onRefresh} onAskFirstMate={onAskFirstMate} />}
            {tab === "projects" && <ProjectsSection key={projectId ?? "default"} data={data} projectId={projectId} onRefresh={onRefresh} />}
            {tab === "machines" && <MachinesSection data={data} onRefresh={onRefresh} />}
            {tab === "lanes" && <LanesMemorySection data={data} onRefresh={onRefresh} onOpenLane={onOpenLane} />}
            {tab === "accounts" && <AccountsView />}
            {tab === "models" && <ModelsSafetySection data={data} />}
          </div>
        </div>
      </div>
    </div>
  );
}

function GeneralSection({ data, theme, onToggleTheme, charterRevision, onRefresh, onAskFirstMate }: Pick<Props, "data" | "charterRevision" | "theme" | "onToggleTheme" | "onRefresh" | "onAskFirstMate">) {
  const [checking, setChecking] = useState(false);
  const diag = data.diagnostics;
  const tone = diag.overallStatus === "healthy" ? "ok" : diag.overallStatus === "degraded" ? "danger" : "warn";
  return (
    <div className="space-y-6">
      <SettingSection title="Appearance">
        <SettingRow label="Theme">
          <SegmentedControl ariaLabel="Theme" size="xs" value={theme} onChange={onToggleTheme} options={[{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }]} />
        </SettingRow>
      </SettingSection>
      <SettingSection
        title="Health & Readiness" description="Live checks across models, machines, and managed project clones."
        action={
          <Button variant="secondary" size="xs" disabled={checking} onClick={async () => { setChecking(true); try { await api.diagnostics(true); await onRefresh(); } finally { setChecking(false); } }}>
            <RefreshCw className={`h-3 w-3 ${checking ? "animate-spin" : ""}`} /> {checking ? "Checking..." : "Re-check"}
          </Button>
        }
      >
        <SettingRow label="Status" description={`Local: ${diag.server.url}${diag.server.tailscaleUrl ? ` · Tailscale: ${diag.server.tailscaleUrl}` : ""}`}>
          <Badge tone={tone}><StatusDot tone={tone} /> {diag.overallStatus === "healthy" ? "Healthy" : diag.overallStatus === "degraded" ? "Action needed" : "Setup incomplete"}</Badge>
        </SettingRow>
        {diag.issues.length === 0 ? (
          <SettingRow label="All checks passing" description="No configuration issues detected."><Badge tone="ok">Ready</Badge></SettingRow>
        ) : diag.issues.map((issue) => (
          <SettingRow key={issue.id} label={issue.title} description={issue.detail}>
            <Badge tone={issue.severity === "error" ? "danger" : issue.severity === "warn" ? "warn" : "neutral"}>{issue.severity}</Badge>
            <Button variant="secondary" size="xs" onClick={() => onAskFirstMate(`Fix this Fleet setup issue: ${issue.title} - ${issue.fixHint}`)}>Fix with First Mate</Button>
          </SettingRow>
        ))}
      </SettingSection>
      <InstructionsSection mateId="firstmate" mateName="First Mate" charterRevision={charterRevision} />
    </div>
  );
}

interface RepoForm { delivery: RepoConfig["delivery"]; mergeMethod: RepoConfig["mergeMethod"]; prCiTimeoutMinutes: string; selectedId: string; id: string; name: string; source: string; hostId: string; baseBranch: string; mergePolicy: MergePolicy; rigor: Rigor; maxReviewRounds: string; reviewCadence: "same" | "fresh"; publishToOrigin: boolean; sandbox: boolean; hostChecks: NonNullable<RepoConfig["hostChecks"]>; cowText: string; startupScript: string; }
const repoToForm = (r: RepoConfig | null | undefined): RepoForm => ({
  selectedId: r?.id ?? "__new__", id: r?.id ?? "", name: r?.name ?? "", source: r?.source || r?.path || "",
  delivery: r?.delivery ?? "direct", mergeMethod: r?.mergeMethod ?? "squash", prCiTimeoutMinutes: String((r?.prCiTimeoutMs ?? 30 * 60_000) / 60_000),
  hostId: r?.hostId || "", baseBranch: r?.baseBranch ?? "main", mergePolicy: r?.mergePolicy ?? "ask_on_breaking",
  maxReviewRounds: String(r?.maxReviewRounds ?? 2), rigor: r?.rigor ?? "standard", reviewCadence: r?.review_reviewer_per_round ?? "same",
  publishToOrigin: r?.publishToOrigin ?? false,
  sandbox: r?.sandbox ?? true,
  hostChecks: r?.hostChecks ?? [], cowText: (r?.cowPaths ?? ["node_modules", ".venv", "target"]).join(", "), startupScript: r?.startupScript ?? "",
});

function ProjectsSection({ data, projectId, onRefresh }: { data: BootstrapPayload; projectId?: string; onRefresh: () => Promise<void> }) {
  const { repos, hosts } = data.config;
  const localHostId = data.diagnostics.server.localHostId;
  const initialRepo = repos.find((r) => r.id === projectId) ?? repos[0];
  const [form, setForm] = useState<RepoForm>(() => repoToForm(initialRepo));
  const [busy, setBusy] = useState<"" | "save" | "clone" | "scan" | "test">("");
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState<DiscoveredRepo[] | null>(null);
  const [testOutput, setTestOutput] = useState<{ ok: boolean; durationMs: number; scrubbedOutput: string } | null>(null);
  const [secret, setSecret] = useState({ name: "", value: "", scope: initialRepo?.id ?? "global" });

  const patch = (p: Partial<RepoForm>) => setForm((f) => ({ ...f, ...p }));
  const selectRepo = (repo: RepoConfig | null) => { setTestOutput(null); setStatusMsg(null); setForm(repoToForm(repo)); setSecret((s) => ({ ...s, scope: repo?.id ?? "global" })); };
  const selectedRepo = repos.find((r) => r.id === form.selectedId) ?? null;
  const selectedHealth = data.diagnostics.repos.find((r) => r.id === form.selectedId);

  const runSave = async (payload: Parameters<typeof api.saveRepo>[0], doneMsg: (r: RepoConfig) => string) => {
    setBusy("save"); setStatusMsg(null);
    try {
      const res = await api.saveRepo(payload);
      await onRefresh();
      selectRepo(res.repo);
      setDiscovered(null);
      setStatusMsg(doneMsg(res.repo));
    } catch (err) { setStatusMsg(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(""); }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          {repos.map((r) => (
            <button key={r.id} type="button" onClick={() => selectRepo(r)} className={`rounded-lg border px-3 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer ${form.selectedId === r.id ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]" : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}>
              {r.name}
            </button>
          ))}
          <button type="button" onClick={() => selectRepo(null)} className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer ${form.selectedId === "__new__" ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]" : "border-dashed border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"}`}>
            <Plus className="h-3.5 w-3.5" /> Add project
          </button>
        </div>
        <Button variant="secondary" size="xs" disabled={busy === "scan"} onClick={async () => { setBusy("scan"); try { setDiscovered((await api.discoverRepos(form.hostId || localHostId)).repos); } finally { setBusy(""); } }}>
          {busy === "scan" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Search className="h-3 w-3" />} Scan machine
        </Button>
      </div>

      <Notice text={statusMsg} />

      {discovered && (
        <SettingSection title={`Discovered repos on ${form.hostId || localHostId}`} description="Click Clone to add a clean Fleet-managed copy." action={<Button variant="ghost" size="xs" onClick={() => setDiscovered(null)}>Close</Button>}>
          {discovered.length === 0 ? <SettingRow label="No git repositories found" description="Checked ~/Projects, ~/code, ~/src, and ~/dev."><span /></SettingRow> : discovered.slice(0, 10).map((item) => (
            <SettingRow key={item.path} label={item.name} description={`${item.path} · branch ${item.baseBranch}`}>
              {repos.some((r) => r.id === item.id) ? <Badge tone="ok">Added</Badge> : (
                <Button variant="primary" size="xs" disabled={busy === "save"} onClick={() => void runSave({ id: item.id, name: item.name, source: item.remoteUrl || item.path, hostId: item.hostId, baseBranch: item.baseBranch, cowPaths: [...item.suggestedCowPaths], cloneManaged: true }, (r) => `Cloned ${r.name} into Fleet.`)}>
                  Clone into Fleet
                </Button>
              )}
            </SettingRow>
          ))}
        </SettingSection>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!form.source.trim()) return;
          const isNew = form.selectedId === "__new__";
          void runSave({
            id: form.id.trim() || undefined, name: form.name.trim() || undefined, source: form.source.trim(),
            path: selectedRepo ? selectedRepo.path : form.source.trim(), hostId: form.hostId, baseBranch: form.baseBranch.trim() || "main",
            delivery: form.delivery, mergeMethod: form.mergeMethod, prCiTimeoutMs: Math.round(Number(form.prCiTimeoutMinutes) * 60_000), mergePolicy: form.mergePolicy, maxReviewRounds: Number(form.maxReviewRounds), rigor: form.rigor, review_reviewer_per_round: form.reviewCadence, sandbox: form.sandbox, publishToOrigin: form.publishToOrigin,
            hostChecks: form.hostChecks.filter(check => check.command.trim()), cowPaths: form.cowText.split(",").map((l) => l.trim()).filter(Boolean), startupScript: form.startupScript, cloneManaged: isNew,
          }, (r) => (isNew ? `Cloned ${r.name} into Fleet.` : "Project updated."));
        }}
        className="space-y-6"
      >
        <SettingSection
          title={selectedRepo ? selectedRepo.name : "New project"} description="Fleet clones its own clean copy so Workers never touch your personal checkout."
          action={selectedRepo && (
            <div className="flex items-center gap-1.5">
              {selectedHealth && !selectedHealth.managedClone && (
                <Button variant="secondary" size="xs" disabled={busy === "clone"} onClick={async () => {
                  setBusy("clone"); setStatusMsg(null);
                  try { const res = await api.cloneRepo(selectedRepo.id); await onRefresh(); selectRepo(res.repo); setStatusMsg("Migrated to a clean Fleet-managed clone."); }
                  catch (err) { setStatusMsg(err instanceof Error ? err.message : String(err)); } finally { setBusy(""); }
                }}>
                  {busy === "clone" ? "Cloning..." : "Clone into Fleet"}
                </Button>
              )}
              <Button variant="danger" size="xs" onClick={async () => { await api.deleteRepo(selectedRepo.id); await onRefresh(); selectRepo(null); }}><Trash2 className="h-3 w-3" /> Remove</Button>
            </div>
          )}
        >
          <SettingRow label="Git URL or source path" description="Remote URL or local repo to clone from.">
            <Input value={form.source} onChange={(e) => patch({ source: e.target.value })} placeholder="https://example.com/org/repo.git or ~/code/my-app" className="w-full sm:w-72 font-mono text-[12px]" />
          </SettingRow>
          <SettingRow label="Name" description="Optional display name (derived from repo if blank).">
            <Input value={form.name} onChange={(e) => patch({ name: e.target.value })} placeholder="e.g. Web App" className="w-full sm:w-56" />
          </SettingRow>
          <SettingRow label="Preferred machine" description="Fleet chooses a machine for each card based on its needs and available capacity.">
            <Select value={form.hostId} onChange={(e) => patch({ hostId: e.target.value })} className="w-full sm:w-56"><option value="">Automatic</option>{hosts.map((h) => <option key={h.id} value={h.id}>{h.label}</option>)}</Select>
          </SettingRow>
          <SettingRow label="Base branch" description="Target branch for new worktrees and landings.">
            <Input value={form.baseBranch} onChange={(e) => patch({ baseBranch: e.target.value })} className="w-full sm:w-40 font-mono text-[12px]" />
          </SettingRow>
          <SettingRow label="Delivery" description="Land on the managed clone or merge through GitHub.">
            <Select aria-label="Delivery" value={form.delivery} onChange={e => patch({ delivery: e.target.value as RepoForm["delivery"] })}><option value="direct">Direct</option><option value="pr">GitHub PR</option></Select>
          </SettingRow>
          {form.delivery === "pr" && <SettingRow label="Merge method" description="Method used to merge the pull request.">
            <Select aria-label="Merge method" value={form.mergeMethod} onChange={e => patch({ mergeMethod: e.target.value as RepoForm["mergeMethod"] })}>{["squash","merge","rebase"].map(m => <option key={m}>{m}</option>)}</Select>
          </SettingRow>}
          {form.delivery === "pr" && <SettingRow label="PR CI timeout" description="Minutes before Fleet alerts First Mate about pending GitHub checks.">
            <Input aria-label="PR CI timeout in minutes" type="number" min="0.01" step="any" required value={form.prCiTimeoutMinutes} onChange={e => patch({ prCiTimeoutMinutes: e.target.value })} className="w-full sm:w-24" />
          </SettingRow>}
          <SettingRow label="Merge policy" description="When Fleet asks you before landing verified work.">
            <Select value={form.mergePolicy} onChange={(e) => patch({ mergePolicy: e.target.value as MergePolicy })} className="w-full sm:w-64">
              <option value="ask_on_breaking">Ask on breaking changes</option>
              <option value="ask_always">Always ask before merge</option>
              <option value="auto">Auto-merge when verified</option>
            </Select>
          </SettingRow>
          <SettingRow label="Review rigor" description="How thoroughly Fleet verifies changes before landing.">
            <Select aria-label="Review rigor" value={form.rigor} onChange={(e) => patch({ rigor: e.target.value as Rigor })} className="w-full sm:w-64">
              <option value="quick">Quick (diff only)</option>
              <option value="standard">Standard (builder evidence)</option>
              <option value="careful">Careful (review + live proof)</option>
            </Select>
          </SettingRow>
          <SettingRow label="Max review rounds" description="Maximum consecutive code reviews with findings. Zero disables independent review.">
            <Input aria-label="Max review rounds" type="number" min="0" step="1" required value={form.maxReviewRounds} onChange={(e) => patch({ maxReviewRounds: e.target.value })} className="w-full sm:w-24" />
          </SettingRow>
          <SettingRow label="Reviewer session" description="Reuse the same independent reviewer across fix rounds or start fresh each round.">
            <Select aria-label="Reviewer session" value={form.reviewCadence} onChange={(e) => patch({ reviewCadence: e.target.value as "same" | "fresh" })} className="w-full sm:w-64">
              <option value="same">Same reviewer per round</option>
              <option value="fresh">Fresh reviewer each round</option>
            </Select>
          </SettingRow>
          <SettingRow label="Publish landings" description="Push the base branch to origin after Fleet lands a card.">
            <input type="checkbox" aria-label="Publish landings" checked={form.publishToOrigin} onChange={(e) => patch({ publishToOrigin: e.target.checked })} />
          </SettingRow>
          <SettingRow label="OS sandbox" description="Isolate Worker writes to its own worktree.">
            <label className="inline-flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
              <input type="checkbox" checked={form.sandbox} onChange={(e) => patch({ sandbox: e.target.checked })} className="accent-[var(--brand)] h-4 w-4" />
              {form.sandbox ? "Enabled" : "Disabled"}
            </label>
          </SettingRow>
          <SettingRow label="Copy-on-Write cache paths" description="Comma-separated folders cloned instantly into each worktree.">
            <Input value={form.cowText} onChange={(e) => patch({ cowText: e.target.value })} className="w-full sm:w-72 font-mono text-[12px]" />
          </SettingRow>
          <SettingRow label="Automatic host checks" description="Only exact command matches run outside the sandbox. Other checks go to First Mate." vertical>
            {form.hostChecks.map((check, i) => {
              const update = (values: Partial<typeof check>) => patch({ hostChecks: form.hostChecks.map((v, n) => n === i ? { ...v, ...values } : v) });
              return <div key={i} className="flex flex-wrap gap-2">
                <Input aria-label="Command" placeholder="bun run e2e" value={check.command} onChange={e => update({ command: e.target.value })} />
                <Input aria-label="Machine" placeholder="Card machine" value={check.machine ?? ""} onChange={e => update({ machine: e.target.value || undefined })} />
                <label>Minutes <input className="w-16" type="number" min="1" max="1440" value={check.timeoutMinutes ?? 60} onChange={e => update({ timeoutMinutes: Number(e.target.value) })} /></label>
                <Button type="button" variant="ghost" onClick={() => patch({ hostChecks: form.hostChecks.filter((_, n) => n !== i) })}>Remove</Button>
              </div>;
            })}
            <Button type="button" variant="secondary" onClick={() => patch({ hostChecks: [...form.hostChecks, { command: "" }] })}>Add command</Button>
          </SettingRow>
          <SettingRow label="Worktree startup script" description="Runs before the Worker starts with this project's secrets injected." vertical>
            <div className="space-y-2">
              <Textarea value={form.startupScript} onChange={(e) => patch({ startupScript: e.target.value })} rows={3} placeholder={"cat > .env.local << EOF\nAPI_KEY=$MY_SECRET\nEOF"} className="font-mono text-[12px]" />
              <div className="flex items-center justify-between gap-2">
                {selectedRepo ? (
                  <Button variant="secondary" size="xs" disabled={busy === "test"} onClick={async () => {
                    setBusy("test"); setTestOutput(null);
                    try { setTestOutput((await api.testRepoStartup(selectedRepo.id)).result); }
                    catch (err) { setTestOutput({ ok: false, durationMs: 0, scrubbedOutput: err instanceof Error ? err.message : String(err) }); }
                    finally { setBusy(""); }
                  }}><Play className="h-3 w-3" /> {busy === "test" ? "Testing..." : "Test startup script"}</Button>
                ) : <span />}
                <Button type="submit" variant="primary" size="sm" disabled={busy === "save" || !form.source.trim()}>
                  {busy === "save" ? "Cloning & saving..." : selectedRepo ? "Save changes" : "Clone & add project"}
                </Button>
              </div>
              {testOutput && (
                <div className={`rounded-lg border p-2.5 font-mono text-[11.5px] ${testOutput.ok ? "border-[var(--ok)]/30 bg-[var(--ok-soft)] text-[var(--ok)]" : "border-[var(--danger)]/30 bg-[var(--danger-soft)] text-[var(--danger)]"}`}>
                  <div>{testOutput.ok ? "Passed" : "Failed"} ({testOutput.durationMs}ms)</div>
                  {testOutput.scrubbedOutput && <pre className="mt-1 whitespace-pre-wrap text-[var(--text-secondary)]">{testOutput.scrubbedOutput}</pre>}
                </div>
              )}
            </div>
          </SettingRow>
        </SettingSection>
      </form>

      <SettingSection title="Secrets" description="Write-only values injected into startup scripts and scrubbed from agent output.">
        <div className="px-4 py-3">
          <form onSubmit={async (e) => { e.preventDefault(); if (!secret.name.trim() || !secret.value.trim()) return; await api.setSecret(secret.scope, secret.name.trim(), secret.value); setSecret((s) => ({ ...s, name: "", value: "" })); await onRefresh(); }} className="grid grid-cols-1 sm:grid-cols-12 gap-2">
            <Select value={secret.scope} onChange={(e) => setSecret((s) => ({ ...s, scope: e.target.value }))} className="sm:col-span-3">
              <option value="global">Global</option>{repos.map((r) => <option key={r.id} value={r.id}>{r.id}</option>)}
            </Select>
            <Input value={secret.name} onChange={(e) => setSecret((s) => ({ ...s, name: e.target.value }))} placeholder="SECRET_NAME" className="sm:col-span-3 font-mono text-[12px]" />
            <Input type="password" value={secret.value} onChange={(e) => setSecret((s) => ({ ...s, value: e.target.value }))} placeholder="Value" className="sm:col-span-4 font-mono text-[12px]" />
            <Button type="submit" variant="primary" size="sm" className="sm:col-span-2"><KeyRound className="h-3 w-3" /> Save</Button>
          </form>
        </div>
        <ProjectSecretsList secrets={data.secrets} projectId={selectedRepo?.id} onRefresh={onRefresh} />
      </SettingSection>
    </div>
  );
}

type SecretName = Pick<SecretMeta, "scope" | "name">;

function ProjectSecretsList({ secrets, projectId, onRefresh }: { secrets: SecretName[]; projectId?: string; onRefresh: () => Promise<void> }) {
  const visible = secrets.filter(({ scope }) => scope === "global" || scope === projectId);
  if (!visible.length) {
    return <SettingRow label={projectId ? "No secrets for this project" : "No global secrets"} description="Use the form above to add a secret."><span /></SettingRow>;
  }

  const ungrouped: SecretName[] = [];
  const groups = new Map<string, { prefix: string; scope: string; names: SecretName[] }>();
  for (const secret of visible) {
    const prefix = /^E\d+__/u.exec(secret.name)?.[0];
    if (!prefix) { ungrouped.push(secret); continue; }
    const key = `${secret.scope}:${prefix}`;
    const group = groups.get(key) ?? { prefix, scope: secret.scope, names: [] };
    group.names.push(secret);
    groups.set(key, group);
  }

  const renderRow = ({ scope, name }: SecretName) => (
    <SettingRow key={`${scope}:${name}`} label={name} description={scope === "global" ? "Global" : undefined}>
      <Button variant="ghost" size="xs" aria-label={`Delete ${scope === "global" ? "global " : ""}secret ${name}`} onClick={async () => { await api.deleteSecret(scope, name); await onRefresh(); }}><Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" /></Button>
    </SettingRow>
  );

  return <>
    {ungrouped.map(renderRow)}
    {[...groups].map(([key, { prefix, scope, names }]) => (
      <details key={key}>
        <summary className="cursor-pointer px-5 py-4 font-medium text-[var(--text-primary)]">
          {prefix} · {names.length} {names.length === 1 ? "secret" : "secrets"}{scope === "global" ? " · Global" : ""}
        </summary>
        <div className="divide-y divide-[var(--border-hairline)] border-t border-[var(--border-hairline)] pl-3">{names.map(renderRow)}</div>
      </details>
    ))}
  </>;
}

function MachinesSection({ data, onRefresh }: { data: BootstrapPayload; onRefresh: () => Promise<void> }) {
  const [sshTarget, setSshTarget] = useState("");
  const [label, setLabel] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const probesById = new Map(data.diagnostics.hosts.map((p) => [p.hostId, p]));
  const unconfigured = data.diagnostics.discoveredPeers.filter((p) => !p.alreadyConfigured);

  const runBusy = async (id: string, fn: () => Promise<void>) => { setBusyId(id); try { await fn(); await onRefresh(); } finally { setBusyId(null); } };
  const addHost = (target: string, customLabel?: string) => {
    if (!target.trim()) return;
    setMessage(null);
    void runBusy(target, async () => {
      try {
        const res = await api.saveHost({ sshTarget: target.trim(), label: customLabel?.trim() || undefined, bootstrap: true });
        setSshTarget(""); setLabel("");
        setMessage(res.probe.reachable ? `Connected ${res.host.label} (${res.probe.platform}, ${res.probe.cpus} cores, ${res.probe.latencyMs}ms).` : `Added ${res.host.label}, but SSH failed: ${res.probe.error ?? "unreachable"}`);
      } catch (err) { setMessage(err instanceof Error ? err.message : String(err)); }
    });
  };

  return (
    <div className="space-y-6">
      <Notice text={message} />
      <SettingSection title="Connected machines" description="Fleet places each worker locally or over SSH.">
        {data.config.hosts.map((host) => {
          const probe = probesById.get(host.id);
          const details = [host.sshTarget ? `ssh ${host.sshTarget}` : "Local host", ...(probe?.reachable ? [`${probe.platform}/${probe.arch}`, `${probe.cpus} cores · ${probe.memoryGb}GB`, `${probe.latencyMs}ms`] : probe?.error ? [probe.error] : [])];
          const tone = !probe ? "neutral" : probe.reachable ? "ok" : "danger";
          return (
            <SettingRow key={host.id} label={host.label} description={details.join(" · ")}>
              <Badge tone={tone}><StatusDot tone={tone} /> {!probe ? "Unchecked" : probe.reachable ? "Online" : "Offline"}</Badge>
              {host.sshTarget && probe?.reachable && !probe.shimsInstalled && <Button variant="secondary" size="xs" disabled={busyId === host.id} onClick={() => void runBusy(host.id, async () => { await api.bootstrapHost(host.id); })}>Bootstrap</Button>}
              <Button variant="ghost" size="xs" disabled={busyId === host.id} onClick={() => void runBusy(host.id, async () => { await api.probeHost(host.id); })}><RefreshCw className={`h-3 w-3 ${busyId === host.id ? "animate-spin" : ""}`} /> Probe</Button>
              {host.sshTarget && <Button variant="ghost" size="xs" aria-label={`Remove machine ${host.label}`} onClick={async () => { await api.deleteHost(host.id); await onRefresh(); }}><Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" /></Button>}
            </SettingRow>
          );
        })}
      </SettingSection>
      <SettingSection title="Add SSH machine" description="Any Tailscale hostname or SSH config alias with key auth.">
        <div className="px-4 py-3">
          <form onSubmit={(e) => { e.preventDefault(); addHost(sshTarget, label); }} className="flex flex-col sm:flex-row sm:flex-wrap sm:items-end gap-2">
            <label className="grid gap-1 sm:flex-1 text-xs text-[var(--text-secondary)]">
              SSH host
              <Input value={sshTarget} onChange={(e) => setSshTarget(e.target.value)} placeholder="build-box or user@host" className="min-w-0 font-mono text-[12px]" />
            </label>
            <label className="grid gap-1 sm:w-44 text-xs text-[var(--text-secondary)]">
              Label (optional)
              <Input value={label} onChange={(e) => setLabel(e.target.value)} />
            </label>
            <Button type="submit" variant="primary" size="sm" disabled={!sshTarget.trim() || busyId !== null}>{busyId === sshTarget ? "Connecting..." : "Connect"}</Button>
          </form>
        </div>
      </SettingSection>
      {unconfigured.length > 0 && (
        <SettingSection title="Discovered on Tailscale & SSH" description="Available machines you can connect in one click.">
          {unconfigured.slice(0, 8).map((peer) => (
            <SettingRow key={peer.id} label={peer.label} description={`${peer.source === "tailscale" ? "Tailscale" : "SSH config"} · ${peer.os || "host"}${peer.ip ? ` · ${peer.ip}` : ""}`}>
              <Badge tone={peer.online ? "ok" : "neutral"}>{peer.online ? "Online" : "Offline"}</Badge>
              <Button variant="secondary" size="xs" disabled={busyId !== null} onClick={() => addHost(peer.sshTarget, peer.label)}>{busyId === peer.sshTarget ? "Connecting..." : "Connect"}</Button>
            </SettingRow>
          ))}
        </SettingSection>
      )}
    </div>
  );
}

function LanesMemorySection({ data, onRefresh, onOpenLane }: Pick<Props, "data" | "onRefresh" | "onOpenLane">) {
  const [scopes, setScopes] = useState<MemoryScope[]>([]);
  const [checkpoints, setCheckpoints] = useState<DreamerCheckpoint[]>([]);
  const [selectedScope, setSelectedScope] = useState("global");
  const [noteText, setNoteText] = useState("");
  const [laneName, setLaneName] = useState("");
  const [dreaming, setDreaming] = useState(false);

  const load = useCallback(async () => { const res = await api.getMemory(); setScopes(res.scopes); setCheckpoints(res.checkpoints); }, []);
  useEffect(() => { void load(); }, [load]);
  const activeScope = scopes.find((s) => s.scope === selectedScope) ?? scopes[0];
  const override = async (mode: "remember" | "forget") => { await api.overrideMemory(selectedScope, mode, noteText.trim()); setNoteText(""); await load(); };

  return (
    <div className="space-y-6">
      <SettingSection title="Lanes" description="Optional dedicated second mates with their own memory and project scope.">
        <div className="px-4 py-3">
          <form onSubmit={async (e) => { e.preventDefault(); const clean = laneName.trim(); const id = clean.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); if (!clean || !id) return; await api.saveLane({ id, name: clean, description: "", allowedRepos: [], tier: "orchestrator" }); setLaneName(""); await Promise.all([onRefresh(), load()]); }} className="flex flex-wrap items-end gap-2">
            <label className="grid flex-1 gap-1 text-xs text-[var(--text-secondary)]">
              New lane name
              <Input value={laneName} onChange={(e) => setLaneName(e.target.value)} placeholder="e.g. Release" className="min-w-0" />
            </label>
            <Button type="submit" variant="primary" size="sm" disabled={!laneName.trim()}><Plus className="h-3.5 w-3.5" /> Create lane</Button>
          </form>
        </div>
        {data.config.lanes.length === 0 ? <SettingRow label="No lanes yet" description="First Mate handles all projects directly until you add a lane."><span /></SettingRow> : data.config.lanes.map((lane) => (
          <SettingRow key={lane.id} label={lane.name} description={lane.allowedRepos.length ? `Projects: ${lane.allowedRepos.join(", ")}` : "All configured projects"}>
            <Button variant="secondary" size="xs" aria-label={`${lane.name} lane configuration`} onClick={() => onOpenLane(lane.id)}>Lane configuration</Button>
            <Button variant="ghost" size="xs" aria-label={`Remove lane ${lane.name}`} onClick={async () => { await api.deleteLane(lane.id); await Promise.all([onRefresh(), load()]); }}><Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" /></Button>
          </SettingRow>
        ))}
      </SettingSection>
      <SettingSection
        title="Memory & Dreaming" description="Learned preferences and operational facts, updated automatically."
        action={<Button variant="secondary" size="xs" disabled={dreaming} onClick={async () => { setDreaming(true); try { await api.runDreamer("heartbeat"); await load(); } finally { setDreaming(false); } }}><Brain className="h-3 w-3" /> {dreaming ? "Dreaming..." : "Run check"}</Button>}
      >
        <div className="px-4 py-3 space-y-3">
          <div className="flex flex-wrap gap-1.5">
            {scopes.map((s) => (
              <button key={s.scope} type="button" onClick={() => setSelectedScope(s.scope)} className={`rounded-lg border px-2.5 py-1 text-[12px] font-medium cursor-pointer ${selectedScope === s.scope ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]" : "border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"}`}>
                {s.scope === "global" ? "Global" : s.scope}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="grid w-full gap-1 sm:w-auto sm:flex-1 text-xs text-[var(--text-secondary)]">
              Memory rule
              <Input value={noteText} onChange={(e) => setNoteText(e.target.value)} className="min-w-0" />
            </label>
            <Button variant="primary" size="sm" disabled={!noteText.trim()} onClick={() => void override("remember")}>Remember</Button>
            <Button variant="secondary" size="sm" disabled={!noteText.trim()} onClick={() => void override("forget")}>Forget</Button>
          </div>
          {activeScope && <pre className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-inset)] p-3 font-mono text-[11.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap max-h-60 overflow-y-auto m-0">{activeScope.summary}</pre>}
        </div>
        {checkpoints.slice(0, 3).map((cp) => <SettingRow key={cp.id} label={`Dreamer (${cp.kind})`} description={new Date(cp.createdAt).toLocaleString()}><Badge tone="neutral">{cp.kind}</Badge></SettingRow>)}
      </SettingSection>
    </div>
  );
}

function ModelsSafetySection({ data }: { data: BootstrapPayload }) {
  return (
    <div className="space-y-6">
      <RoutingView />
      <SettingSection title="Safety & Classification">
        <SettingRow label="OS Sandbox" description={`${data.sandbox.platform} · ${data.sandbox.tool}`}><Badge tone={data.sandbox.available ? "ok" : "warn"}>{data.sandbox.available ? "Ready" : "Unavailable"}</Badge></SettingRow>
        <SettingRow label="Fast classifier (Jev)" description={`${data.jev.answered} answered · ${data.jev.abstained} abstained · ${data.jev.fallbackCalls} fallback`}><Badge tone={data.jev.jevStatus === "ready" ? "ok" : "warn"}>{data.jev.jevStatus}</Badge></SettingRow>
        <SettingRow label="Secret scrubber" description={`${data.scrubber.registeredSecrets} secret(s) tracked · ${data.scrubber.totalRedactions} redaction(s)`}><Badge tone="ok">Active</Badge></SettingRow>
      </SettingSection>
      <SettingSection title="Connected model accounts" description="Automatic failover pool shared across Mates and Workers.">
        {data.accounts.map((acc) => (
          <SettingRow key={acc.id} label={acc.id} description={`${acc.family} · ${acc.authType} · ${acc.requests} req · ${(acc.inputTokens + acc.outputTokens).toLocaleString()} tokens`}>
            <Badge tone={acc.healthy ? "ok" : "warn"}>{acc.status}</Badge>
          </SettingRow>
        ))}
      </SettingSection>
    </div>
  );
}
