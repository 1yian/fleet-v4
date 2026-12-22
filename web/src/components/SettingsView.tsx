import { useCallback, useEffect, useState } from "react";
import { BookOpenText, Brain, Cpu, FolderGit2, KeyRound, Loader2, MessageSquare, Mic, Play, Plus, RefreshCw, Server, Search, Sliders, Trash2 } from "lucide-react";
import { api } from "../api.ts";
import type { AccountStatus, BootstrapPayload, DiagnosticsCheck, DiagnosticsReport, DiscoveredRepo, DreamerCheckpoint, MemoryScope, RepoConfig, SecretMeta } from "../types.ts";
import { AccountsView } from "./AccountsView.tsx";
import { DiscordSettings } from "./DiscordSettings.tsx";
import { SourcesView } from "./SourcesView.tsx";
import { VoiceSettings } from "./VoiceSettings.tsx";
import { RoutingView } from "./RoutingView.tsx";
import { ProjectModels } from "./ProjectModels.tsx";
import { InstructionsSection } from "./WorkspaceViews.tsx";
import { Badge, Button, Input, PageFrame, SegmentedControl, Select, SettingRow, SettingSection, StatusDot, Textarea, errorMessage } from "./ui";

export type SettingsTab = "general" | "projects" | "machines" | "memory" | "models" | "accounts" | "sources" | "voice" | "discord";
interface Props {
  presence: ReturnType<typeof import("../../../src/ui/useCaptainPresence.ts").useCaptainPresence>;
  diagnostics?: DiagnosticsReport; diagnosticsCheck: DiagnosticsCheck; onCheck: (probe?: boolean) => Promise<void>;
  data: BootstrapPayload; initialTab?: SettingsTab; projectId?: string; theme: "dark" | "light";
  onToggleTheme: (next: "dark" | "light") => void;
  charterRevision: number; onRefresh: () => Promise<void>; onAskFirstMate: (prompt: string) => void;
}
const NAV_ITEMS: Array<{ id: SettingsTab; label: string; icon: typeof Sliders }> = [
  { id: "general", label: "General", icon: Sliders }, { id: "projects", label: "Projects", icon: FolderGit2 }, { id: "machines", label: "Machines", icon: Server },
  { id: "memory", label: "Memory", icon: Brain }, { id: "accounts", label: "Accounts", icon: KeyRound }, { id: "sources", label: "Sources", icon: BookOpenText }, { id: "models", label: "Models", icon: Cpu }, { id: "voice", label: "Voice", icon: Mic }, { id: "discord", label: "Discord", icon: MessageSquare },
];
const Notice = ({ text }: { text: string | null }) => text ? <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-[12.5px] text-[var(--text-secondary)]">{text}</div> : null;

export function SettingsView(props: Props) {
  const { initialTab = "general", data, projectId } = props;
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  useEffect(() => setTab(initialTab), [initialTab]);
  return <PageFrame title="Settings">
    <div className="flex-1 overflow-y-auto"><div className="mx-auto max-w-[1040px] px-4 sm:px-7 py-5 sm:py-7 flex flex-col md:flex-row gap-5 md:gap-10">
      <nav aria-label="Settings sections" className="md:w-[220px] shrink-0 grid grid-cols-2 min-[370px]:grid-cols-3 sm:grid-cols-4 md:flex md:flex-col gap-1.5 md:gap-1">
        {NAV_ITEMS.map(({ id, label, icon: Icon }) => <Button variant="plain" key={id} aria-current={tab === id ? "true" : undefined} onClick={() => setTab(id)} className={`fleet-press flex items-center gap-2 md:gap-3 rounded-xl px-3 py-2 md:px-3.5 md:py-2.5 text-[13px] md:text-[14px] whitespace-nowrap cursor-pointer ${tab === id ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium ring-1 ring-inset ring-[var(--border-subtle)] md:ring-0" : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"}`}><Icon className={`h-4 w-4 md:h-4.5 md:w-4.5 shrink-0 ${tab === id ? "text-[var(--text-primary)]" : "text-[var(--text-muted)]"}`} /><span>{label}</span></Button>)}
      </nav>
      <div key={tab} className="fleet-view-enter flex-1 min-w-0 space-y-6 pb-10">
        {(tab === "projects" || tab === "machines") && props.diagnostics && props.diagnosticsCheck !== "current" && <Notice text="Showing last known health observations." />}
        {tab === "general" && <GeneralSection {...props} />}
        {tab === "projects" && <ProjectsSection key={projectId ?? "default"} {...props} />}
        {tab === "machines" && <MachinesSection {...props} />}
        {tab === "memory" && <MemorySection {...props} />}
        {tab === "voice" && <VoiceSettings data={data} />}
        {tab === "discord" && <DiscordSettings data={data} />}
        {tab === "accounts" && <AccountsView />}
        {tab === "sources" && <SourcesView sources={data.config.sources} sourceSecrets={data.sourceSecrets} onRefresh={props.onRefresh} />}
        {tab === "models" && <ModelsSafetySection data={data} />}
      </div>
    </div></div>
  </PageFrame>;
}

function GeneralSection({ presence, diagnostics: diag, diagnosticsCheck, theme, onToggleTheme, charterRevision, onCheck, onAskFirstMate }: Props) {
  const [checking, setChecking] = useState(false), current = diagnosticsCheck === "current", tone = diag?.overallStatus === "healthy" ? "ok" : diag?.overallStatus === "degraded" ? "danger" : "warn";
  return <div className="space-y-6">
    <SettingSection title="Appearance"><SettingRow label="Theme"><SegmentedControl ariaLabel="Theme" value={theme} onChange={onToggleTheme} options={[{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }]} /></SettingRow></SettingSection>
    <SettingSection title="AFK mode" description="Fleet groups updates while you’re away. Dreamer checks every 4 hours. Workers and routines keep running.">
      <SettingRow label="Start automatically" description="After 15 minutes without input on any device.">
        <SegmentedControl ariaLabel="Automatic AFK" value={presence.auto ? "on" : "off"} onChange={value => void presence.change({ action: "auto", enabled: value === "on" })} options={[{ value: "on", label: "On" }, { value: "off", label: "Off" }]} />
      </SettingRow>
      <SettingRow label={presence.afk ? "You’re away" : "You’re active"} description="Typing, scrolling or tapping brings you back.">
        <Button data-afk-action onClick={() => void presence.change({ action: presence.afk ? "back" : "afk" })}>{presence.afk ? "I'm back" : "Go AFK"}</Button>
      </SettingRow>
    </SettingSection>
    <SettingSection title="Health & Readiness" description="Live checks across models, machines, and managed project clones." action={<Button size="xs" disabled={checking} onClick={async () => { setChecking(true); try { await onCheck(true); } finally { setChecking(false); } }}><RefreshCw className={`h-3 w-3 ${checking ? "animate-spin" : ""}`} /> {checking ? "Checking..." : "Re-check"}</Button>}>
      {!current && <SettingRow label={diagnosticsCheck === "failed" ? "Health check unavailable" : "Checking Fleet health..."} description={diag ? "Showing last known health observations." : undefined}><span /></SettingRow>}
      {diag && <>
      <SettingRow label="Status" description={`Local: ${diag.server.url}${diag.server.tailscaleUrl ? ` · Tailscale: ${diag.server.tailscaleUrl}` : ""}`}><Badge tone={current || tone !== "ok" ? tone : "neutral"}>{current ? <><StatusDot tone={tone} /> {diag.overallStatus === "healthy" ? "Healthy" : diag.overallStatus === "degraded" ? "Action needed" : "Setup incomplete"}</> : "Last known"}</Badge></SettingRow>
      {diag.issues.length === 0 && current && <SettingRow label="All checks passing" description="No configuration issues detected."><Badge tone="ok">Ready</Badge></SettingRow>}
      {diag.issues.map((issue) => <SettingRow key={issue.id} label={issue.title} description={issue.detail}><Badge tone={issue.severity === "error" ? "danger" : issue.severity === "warn" ? "warn" : "neutral"}>{issue.severity}</Badge><Button size="xs" onClick={() => onAskFirstMate(`Fix this Fleet setup issue: ${issue.title} - ${issue.fixHint}`)}>Fix with First Mate</Button></SettingRow>)}
      </>}
    </SettingSection>
    <InstructionsSection charterPath="/api/charters/firstmate" name="First Mate" charterRevision={charterRevision} />
  </div>;
}

interface RepoForm { selectedId: string; id: string; name: string; source: string; hostId: string; baseBranch: string; cowText: string; startupScript: string; }
const repoToForm = (r: RepoConfig | null | undefined): RepoForm => ({
  selectedId: r?.id ?? "__new__", id: r?.id ?? "", name: r?.name ?? "", source: r?.source || r?.path || "",
  hostId: r?.hostId || "", baseBranch: r?.baseBranch ?? "main",
  cowText: (r?.cowPaths ?? ["node_modules", ".venv", "target"]).join(", "), startupScript: r?.startupScript ?? "",
});

function ProjectsSection({ data, diagnostics, projectId, onRefresh, charterRevision }: Props) {
  const { repos, hosts } = data.config, localHostId = diagnostics?.server.localHostId ?? hosts.find((host) => !host.sshTarget)?.id ?? "", initialRepo = repos.find((r) => r.id === projectId) ?? repos[0];
  const [form, setForm] = useState<RepoForm>(() => repoToForm(initialRepo)), [busy, setBusy] = useState<"" | "save" | "clone" | "scan" | "test">("");
  const [statusMsg, setStatusMsg] = useState<string | null>(null), [discovered, setDiscovered] = useState<DiscoveredRepo[] | null>(null), [testOutput, setTestOutput] = useState<{ ok: boolean; durationMs: number; scrubbedOutput: string } | null>(null);
  const [secret, setSecret] = useState({ name: "", value: "", scope: initialRepo?.id ?? "global" });
  const patch = (p: Partial<RepoForm>) => setForm((f) => ({ ...f, ...p })), selectRepo = (repo: RepoConfig | null) => { setTestOutput(null); setStatusMsg(null); setForm(repoToForm(repo)); setSecret((s) => ({ ...s, scope: repo?.id ?? "global" })); };
  const selectedRepo = repos.find((r) => r.id === form.selectedId) ?? null, selectedHealth = diagnostics?.repos.find((r) => r.id === form.selectedId);
  const runSave = async (payload: Parameters<typeof api.saveRepo>[0] | string) => {
    const migrate = typeof payload === "string";
    setBusy(migrate ? "clone" : "save"); setStatusMsg(null);
    try {
      const { repo } = await (migrate ? api.cloneRepo(payload) : api.saveRepo(payload));
      await onRefresh();
      selectRepo(repo);
      if (!migrate) setDiscovered(null);
      setStatusMsg(migrate ? "Migrated to a clean Fleet-managed clone." : payload.cloneManaged ? `Cloned ${repo.name} into Fleet.` : "Project updated.");
    } catch (err) { setStatusMsg(errorMessage(err)); } finally { setBusy(""); }
  };
  return <div className="space-y-6">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap gap-1.5">
        {repos.map((r) => <Button variant="plain" key={r.id} onClick={() => selectRepo(r)} className={`rounded-lg border px-3 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer ${form.selectedId === r.id ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]" : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}>{r.name}</Button>)}
        <Button variant="plain" onClick={() => selectRepo(null)} className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer ${form.selectedId === "__new__" ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]" : "border-dashed border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"}`}><Plus className="h-3.5 w-3.5" /> Add project</Button>
      </div>
      <Button size="xs" disabled={busy === "scan"} onClick={async () => { setBusy("scan"); try { setDiscovered((await api.discoverRepos(form.hostId || localHostId)).repos); } finally { setBusy(""); } }}>{busy === "scan" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Search className="h-3 w-3" />} Scan machine</Button>
    </div>
    <Notice text={statusMsg} />
    {selectedRepo && <InstructionsSection key={selectedRepo.id} charterPath={`/api/repos/${encodeURIComponent(selectedRepo.id)}/charter`} name={selectedRepo.name} title="Project charter" description={`Guidance for First Mate and workers on ${selectedRepo.name}.`} charterRevision={charterRevision} emptyText="Add project rules, review requirements and testing guidelines." />}
    {discovered && <SettingSection title={`Discovered repos on ${form.hostId || localHostId}`} description="Click Clone to add a clean Fleet-managed copy." action={<Button variant="ghost" size="xs" onClick={() => setDiscovered(null)}>Close</Button>}>
      {discovered.length === 0 ? <SettingRow label="No git repositories found" description="Checked ~/Projects, ~/code, ~/src, and ~/dev."><span /></SettingRow> : discovered.slice(0, 10).map((item) => <SettingRow key={item.path} label={item.name} description={`${item.path} · branch ${item.baseBranch}`}>{repos.some((r) => r.id === item.id) ? <Badge tone="ok">Added</Badge> : <Button variant="primary" size="xs" disabled={busy === "save"} onClick={() => void runSave({ id: item.id, name: item.name, source: item.remoteUrl || item.path, hostId: item.hostId, baseBranch: item.baseBranch, cowPaths: [...item.suggestedCowPaths], cloneManaged: true })}>Clone into Fleet</Button>}</SettingRow>)}
    </SettingSection>}
    <form onSubmit={(e) => {
      e.preventDefault(); if (!form.source.trim()) return;
      const isNew = form.selectedId === "__new__";
      void runSave({ id: form.id.trim() || undefined, name: form.name.trim() || undefined, source: form.source.trim(), path: selectedRepo ? selectedRepo.path : form.source.trim(), hostId: form.hostId, baseBranch: form.baseBranch.trim() || "main", cowPaths: form.cowText.split(",").map((l) => l.trim()).filter(Boolean), startupScript: form.startupScript, cloneManaged: isNew });
    }} className="space-y-6">
      <SettingSection title={selectedRepo ? selectedRepo.name : "New project"} description="Fleet clones its own clean copy so Workers never touch your personal checkout." action={selectedRepo && <div className="flex items-center gap-1.5">{selectedHealth && !selectedHealth.managedClone && <Button size="xs" disabled={busy === "clone"} onClick={() => void runSave(selectedRepo.id)}>{busy === "clone" ? "Cloning..." : "Clone into Fleet"}</Button>}<Button variant="danger" size="xs" onClick={async () => { await api.deleteRepo(selectedRepo.id); await onRefresh(); selectRepo(null); }}><Trash2 className="h-3 w-3" /> Remove</Button></div>}>
        <SettingRow label="Git URL or source path" description="Remote URL or local repo to clone from."><Input value={form.source} onChange={(e) => patch({ source: e.target.value })} placeholder="https://example.com/org/repo.git or ~/code/my-app" className="w-full sm:w-72 xl:w-96 font-mono text-[12px]" /></SettingRow>
        <SettingRow label="Name" description="Optional display name (derived from repo if blank)."><Input value={form.name} onChange={(e) => patch({ name: e.target.value })} placeholder="e.g. Web App" className="w-full sm:w-56" /></SettingRow>
        <SettingRow label="Preferred machine" description="Fleet chooses a machine for each card based on its needs and available capacity."><Select
          aria-label="Preferred machine" value={form.hostId} onValueChange={hostId => patch({ hostId })} className="w-full sm:w-56"
          options={[{ value: "", label: "Automatic" }, ...hosts.map(host => ({ value: host.id, label: host.label }))]}
        /></SettingRow>
        <SettingRow label="Base branch" description="Target branch for new worktrees."><Input value={form.baseBranch} onChange={(e) => patch({ baseBranch: e.target.value })} className="w-full sm:w-40 font-mono text-[12px]" /></SettingRow>
        <SettingRow label="Copy-on-Write cache paths" description="Comma-separated folders cloned instantly into each worktree."><Input value={form.cowText} onChange={(e) => patch({ cowText: e.target.value })} className="w-full sm:w-72 font-mono text-[12px]" /></SettingRow>
        <SettingRow label="Worktree startup script" description="Runs before the Worker starts with this project's secrets injected." vertical>
          <div className="space-y-2">
            <Textarea value={form.startupScript} onChange={(e) => patch({ startupScript: e.target.value })} rows={3} placeholder={"cat > .env.local << EOF\nAPI_KEY=$MY_SECRET\nEOF"} className="font-mono text-[12px]" />
            <div className="flex items-center justify-between gap-2">
              {selectedRepo ? <Button size="xs" disabled={busy === "test"} onClick={async () => { setBusy("test"); setTestOutput(null); try { setTestOutput((await api.testRepoStartup(selectedRepo.id)).result); } catch (err) { setTestOutput({ ok: false, durationMs: 0, scrubbedOutput: errorMessage(err) }); } finally { setBusy(""); } }}><Play className="h-3 w-3" /> {busy === "test" ? "Testing..." : "Test startup script"}</Button> : <span />}
              <Button type="submit" variant="primary" disabled={busy === "save" || !form.source.trim()}>{busy === "save" ? "Cloning & saving..." : selectedRepo ? "Save changes" : "Clone & add project"}</Button>
            </div>
            {testOutput && <div className={`rounded-lg border p-2.5 font-mono text-[11.5px] ${testOutput.ok ? "border-[var(--ok)]/30 bg-[var(--ok-soft)] text-[var(--ok)]" : "border-[var(--danger)]/30 bg-[var(--danger-soft)] text-[var(--danger)]"}`}><div>{testOutput.ok ? "Passed" : "Failed"} ({testOutput.durationMs}ms)</div>{testOutput.scrubbedOutput && <pre className="mt-1 whitespace-pre-wrap text-[var(--text-secondary)]">{testOutput.scrubbedOutput}</pre>}</div>}
          </div>
        </SettingRow>
      </SettingSection>
    </form>
    <SettingSection title="Secrets" description="Write-only values injected into startup scripts and scrubbed from agent output.">
      <div className="px-4 py-3"><form onSubmit={async (e) => { e.preventDefault(); if (!secret.name.trim() || !secret.value.trim()) return; await api.setSecret(secret.scope, secret.name.trim(), secret.value); setSecret((s) => ({ ...s, name: "", value: "" })); await onRefresh(); }} className="grid grid-cols-1 sm:grid-cols-12 gap-2">
        <Select aria-label="Secret scope" value={secret.scope} onValueChange={scope => setSecret(s => ({ ...s, scope }))} className="sm:col-span-3"
          options={[{ value: "global", label: "Global" }, ...repos.map(repo => ({ value: repo.id, label: repo.id }))]} />
        <Input value={secret.name} onChange={(e) => setSecret((s) => ({ ...s, name: e.target.value }))} placeholder="SECRET_NAME" className="sm:col-span-3 font-mono text-[12px]" />
        <Input type="password" value={secret.value} onChange={(e) => setSecret((s) => ({ ...s, value: e.target.value }))} placeholder="Value" className="sm:col-span-4 font-mono text-[12px]" />
        <Button type="submit" variant="primary" className="sm:col-span-2"><KeyRound className="h-3 w-3" /> Save</Button>
      </form></div>
      <ProjectSecretsList secrets={data.secrets} projectId={selectedRepo?.id} onRefresh={onRefresh} />
    </SettingSection>
  </div>;
}

type SecretName = Pick<SecretMeta, "scope" | "name">;
function ProjectSecretsList({ secrets, projectId, onRefresh }: { secrets: SecretName[]; projectId?: string; onRefresh: () => Promise<void> }) {
  const visible = secrets.filter(({ scope }) => scope === "global" || scope === projectId);
  if (!visible.length) return <SettingRow label={projectId ? "No secrets for this project" : "No global secrets"} description="Use the form above to add a secret."><span /></SettingRow>;
  const ungrouped: SecretName[] = [], groups = new Map<string, { prefix: string; scope: string; names: SecretName[] }>();
  for (const s of visible) { const prefix = /^E\d+__/u.exec(s.name)?.[0]; if (!prefix) ungrouped.push(s); else { const key = `${s.scope}:${prefix}`, g = groups.get(key) ?? { prefix, scope: s.scope, names: [] }; g.names.push(s); groups.set(key, g); } }
  const renderRow = ({ scope, name }: SecretName) => <SettingRow key={`${scope}:${name}`} label={name} description={scope === "global" ? "Global" : undefined}><Button variant="ghost" size="xs" aria-label={`Delete ${scope === "global" ? "global " : ""}secret ${name}`} onClick={async () => { await api.deleteSecret(scope, name); await onRefresh(); }}><Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" /></Button></SettingRow>;
  return <>{ungrouped.map(renderRow)}{[...groups].map(([key, { prefix, scope, names }]) => <details key={key}><summary className="cursor-pointer px-5 py-4 font-medium text-[var(--text-primary)]">{prefix} · {names.length} {names.length === 1 ? "secret" : "secrets"}{scope === "global" ? " · Global" : ""}</summary><div className="divide-y divide-[var(--border-hairline)] border-t border-[var(--border-hairline)] pl-3">{names.map(renderRow)}</div></details>)}</>;
}

function MachinesSection({ data, diagnostics, diagnosticsCheck, onRefresh }: Props) {
  const [sshTarget, setSshTarget] = useState(""), [label, setLabel] = useState(""), [busyId, setBusyId] = useState<string | null>(null), [message, setMessage] = useState<string | null>(null);
  const current = diagnosticsCheck === "current", probesById = new Map(diagnostics?.hosts.map((p) => [p.hostId, p])), unconfigured = diagnostics?.discoveredPeers.filter((p) => !p.alreadyConfigured) ?? [];
  const runBusy = async (id: string, fn: () => Promise<void>) => { setBusyId(id); try { await fn(); await onRefresh(); } finally { setBusyId(null); } };
  const addHost = (target: string, customLabel?: string) => {
    if (!target.trim()) return;
    setMessage(null);
    void runBusy(target, async () => {
      try { const res = await api.saveHost({ sshTarget: target.trim(), label: customLabel?.trim() || undefined, bootstrap: true }); setSshTarget(""); setLabel(""); setMessage(res.probe.reachable && !res.probe.error ? `Connected ${res.host.label} (${res.probe.platform}, ${res.probe.cpus} cores, ${res.probe.latencyMs}ms).` : `Added ${res.host.label}, but setup failed: ${res.probe.error ?? "unreachable"}`); }
      catch (err) { setMessage(errorMessage(err)); }
    });
  };
  return <div className="space-y-6">
    <Notice text={message} />
    <SettingSection title="Connected machines" description="Fleet places each worker locally or over SSH.">
      {data.config.hosts.map((host) => {
        const probe = probesById.get(host.id), tone = !probe ? "neutral" : probe.reachable && !probe.error ? (current ? "ok" : "neutral") : "danger", details = [host.sshTarget ? `ssh ${host.sshTarget}` : "Local host", ...(probe?.error ? [probe.error] : probe?.reachable ? [`${probe.platform}/${probe.arch}`, `${probe.cpus} cores · ${probe.memoryGb}GB`, `${probe.latencyMs}ms`] : [])];
        return <SettingRow key={host.id} label={host.label} description={details.join(" · ")}>
          <Badge tone={tone}><StatusDot tone={tone} /> {!probe ? "Unchecked" : !probe.reachable ? "Offline" : probe.error ? "Setup needed" : current ? "Online" : "Unverified"}</Badge>
          {probe?.reachable && (probe.error || (host.sshTarget && !probe.shimsInstalled)) && <Button size="xs" disabled={busyId === host.id} onClick={() => void runBusy(host.id, async () => { await api.bootstrapHost(host.id); })}>Bootstrap</Button>}
          <Button variant="ghost" size="xs" disabled={busyId === host.id} onClick={() => void runBusy(host.id, async () => { await api.probeHost(host.id); })}><RefreshCw className={`h-3 w-3 ${busyId === host.id ? "animate-spin" : ""}`} /> Probe</Button>
          {host.sshTarget && <Button variant="ghost" size="xs" aria-label={`Remove machine ${host.label}`} onClick={async () => { await api.deleteHost(host.id); await onRefresh(); }}><Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" /></Button>}
        </SettingRow>;
      })}
    </SettingSection>
    <SettingSection title="Add SSH machine" description="Any Tailscale hostname or SSH config alias with key auth."><div className="px-4 py-3"><form onSubmit={(e) => { e.preventDefault(); addHost(sshTarget, label); }} className="flex flex-col sm:flex-row sm:flex-wrap sm:items-end gap-2">
      <label className="grid gap-1 sm:flex-1 text-xs text-[var(--text-secondary)]">SSH host<Input value={sshTarget} onChange={(e) => setSshTarget(e.target.value)} placeholder="build-box or user@host" className="min-w-0 font-mono text-[12px]" /></label>
      <label className="grid gap-1 sm:w-44 text-xs text-[var(--text-secondary)]">Label (optional)<Input value={label} onChange={(e) => setLabel(e.target.value)} /></label>
      <Button type="submit" variant="primary" disabled={!sshTarget.trim() || busyId !== null}>{busyId === sshTarget ? "Connecting..." : "Connect"}</Button>
    </form></div></SettingSection>
    {unconfigured.length > 0 && <SettingSection title="Discovered on Tailscale & SSH" description="Available machines you can connect in one click.">{unconfigured.slice(0, 8).map((peer) => <SettingRow key={peer.id} label={peer.label} description={`${peer.source === "tailscale" ? "Tailscale" : "SSH config"} · ${peer.os || "host"}${peer.ip ? ` · ${peer.ip}` : ""}`}><Badge tone={current && peer.online ? "ok" : "neutral"}>{current ? (peer.online ? "Online" : "Offline") : (peer.online ? "Unverified" : "Last known offline")}</Badge><Button size="xs" disabled={busyId !== null} onClick={() => addHost(peer.sshTarget, peer.label)}>{busyId === peer.sshTarget ? "Connecting..." : "Connect"}</Button></SettingRow>)}</SettingSection>}
  </div>;
}

function MemorySection({ charterRevision }: Props) {
  const [scopes, setScopes] = useState<MemoryScope[]>([]), [checkpoints, setCheckpoints] = useState<DreamerCheckpoint[]>([]), [noteText, setNoteText] = useState(""), [dreaming, setDreaming] = useState(false);
  const load = useCallback(async () => { const res = await api.getMemory(); setScopes(res.scopes); setCheckpoints(res.checkpoints); }, []);
  useEffect(() => { void load(); }, [load]);
  const activeScope = scopes[0], override = async (mode: "remember" | "forget") => { await api.overrideMemory("global", mode, noteText.trim()); setNoteText(""); await load(); };
  return <div className="space-y-6">
    <SettingSection title="Memory & Dreaming" description="Learned preferences and operational facts, updated automatically." action={<Button size="xs" disabled={dreaming} onClick={async () => { setDreaming(true); try { await api.runDreamer("heartbeat"); await load(); } finally { setDreaming(false); } }}><Brain className="h-3 w-3" /> {dreaming ? "Dreaming..." : "Run check"}</Button>}>
      <div className="px-4 py-3 space-y-3">
        <div className="flex flex-wrap items-end gap-2"><label className="grid w-full gap-1 sm:w-auto sm:flex-1 text-xs text-[var(--text-secondary)]">Memory rule<Input value={noteText} onChange={(e) => setNoteText(e.target.value)} className="min-w-0" /></label><Button variant="primary" disabled={!noteText.trim()} onClick={() => void override("remember")}>Remember</Button><Button disabled={!noteText.trim()} onClick={() => void override("forget")}>Forget</Button></div>
        {activeScope && <pre className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-inset)] p-3 font-mono text-[11.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap max-h-60 overflow-y-auto m-0">{activeScope.summary}</pre>}
      </div>
      {checkpoints.slice(0, 3).map((cp) => <SettingRow key={cp.id} label={`Dreamer (${cp.kind})`} description={new Date(cp.createdAt).toLocaleString()}><Badge tone="neutral">{cp.kind}</Badge></SettingRow>)}
    </SettingSection>
    <InstructionsSection charterPath="/api/charters/dreamer" name="Dreamer" title="Dreamer instructions" description="Custom guidance for background research and memory consolidation: sources to check, off-limits topics or contacts, and your alert bar." emptyText="No custom Dreamer instructions configured." charterRevision={charterRevision} />
  </div>;
}

function ModelsSafetySection({ data }: { data: BootstrapPayload }) {
  const [scope, setScope] = useState("global");
  const { repos } = data.config;
  if (!repos.length) return <GlobalModels data={data} />;
  const repo = repos.find(r => `project:${r.id}` === scope);
  const options = repos.map(({ id, name }) => ({ value: `project:${id}`, label: repos.some(r => r.id !== id && r.name === name) || name === "Global" ? `${name} (${id})` : name }));
  return <div className="space-y-6">
    <div className="flex items-center justify-between gap-4">
      <span className="shrink-0 text-sm font-medium">Model scope</span>
      <Select aria-label="Model scope" className="w-64" value={repo ? scope : "global"} onValueChange={setScope} options={[{ value: "global", label: "Global" }, ...options]} />
    </div>
    {repo ? <ProjectModels key={repo.id} repo={repo} /> : <GlobalModels data={data} />}
  </div>;
}

function GlobalModels({ data }: { data: BootstrapPayload }) {
  const [accounts, setAccounts] = useState<AccountStatus[] | null>();
  useEffect(() => {
    let active = true;
    void api.accounts().then((res) => { if (active) setAccounts(res.accounts); }, () => { if (active) setAccounts(null); });
    return () => { active = false; };
  }, [data.config]);
  return <div className="space-y-6">
    <RoutingView />
    <SettingSection title="Safety">
      <SettingRow label="Secret scrubber" description={`${data.scrubber.registeredSecrets} secret(s) tracked · ${data.scrubber.totalRedactions} redaction(s)`}><Badge tone="ok">Active</Badge></SettingRow>
    </SettingSection>
    <SettingSection title="Connected model accounts" description="Automatic failover pool shared across Mates and Workers.">
      {!accounts ? <SettingRow label={accounts === null ? "Cannot load accounts" : "Loading accounts..."}><span /></SettingRow> : accounts.map((acc) => <SettingRow key={acc.id} truncateLabel label={acc.name !== acc.id ? `${acc.name} (${acc.id})` : acc.id} description={`${acc.family} · ${acc.authType} · ${acc.requests} req · ${(acc.inputTokens + acc.outputTokens).toLocaleString()} tokens`}><Badge tone={acc.healthy ? "ok" : "warn"}>{acc.status}</Badge></SettingRow>)}
    </SettingSection>
  </div>;
}
