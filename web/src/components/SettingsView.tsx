import { useCallback, useEffect, useState } from "react";
import {
  Brain,
  Cpu,
  FolderGit2,
  KeyRound,
  Layers,
  Loader2,
  PanelLeftOpen,
  Play,
  Plus,
  RefreshCw,
  Server,
  Sliders,
  Sparkles,
  Trash2,
} from "lucide-react";
import { api } from "../api.ts";
import type {
  BootstrapPayload,
  DiscoveredRepo,
  DreamerCheckpoint,
  MemoryScope,
  MergePolicy,
  RepoConfig,
} from "../types.ts";
import { Badge, Button, Input, SegmentedControl, Select, SettingRow, SettingSection, StatusDot, Textarea } from "./ui.tsx";

export type SettingsTab = "general" | "projects" | "machines" | "lanes" | "models";

interface Props {
  data: BootstrapPayload;
  initialTab?: SettingsTab;
  projectId?: string;
  theme: "dark" | "light";
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  onToggleTheme: (next: "dark" | "light") => void;
  onRefresh: () => Promise<void>;
  onAskFirstMate: (prompt: string) => void;
}

const NAV_ITEMS: Array<{ id: SettingsTab; label: string; icon: typeof Sliders }> = [
  { id: "general", label: "General", icon: Sliders },
  { id: "projects", label: "Projects", icon: FolderGit2 },
  { id: "machines", label: "Machines", icon: Server },
  { id: "lanes", label: "Lanes & Memory", icon: Layers },
  { id: "models", label: "Models & Safety", icon: Cpu },
];

export function SettingsView({
  data,
  initialTab = "general",
  projectId,
  theme,
  sidebarCollapsed,
  onToggleSidebar,
  onToggleTheme,
  onRefresh,
  onAskFirstMate,
}: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  return (
    <div className="flex flex-col h-full min-w-0 bg-[var(--bg-canvas)]">
      <header className="h-14 shrink-0 px-5 sm:px-7 border-b border-[var(--border-hairline)] flex items-center justify-between">
        <div className="flex items-center gap-2">
          {sidebarCollapsed && onToggleSidebar && (
            <button
              type="button"
              onClick={onToggleSidebar}
              title="Open sidebar (Cmd+B)"
              aria-label="Open sidebar"
              className="fleet-press fleet-pop-in hidden md:inline-flex items-center justify-center rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <PanelLeftOpen className="h-4.5 w-4.5" />
            </button>
          )}
          <h1 className="text-[16px] font-semibold tracking-tight text-[var(--text-primary)]">Settings</h1>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[1040px] px-5 sm:px-7 py-7 flex flex-col md:flex-row gap-7 md:gap-10">
          <nav className="md:w-[220px] shrink-0 flex md:flex-col gap-1 overflow-x-auto pb-1 md:pb-0">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={`fleet-press flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-[14px] whitespace-nowrap cursor-pointer ${
                    active
                      ? "bg-[var(--bg-active)] text-[var(--text-primary)] font-medium"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon className="h-4.5 w-4.5 text-[var(--text-muted)] shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div key={tab} className="fleet-view-enter flex-1 min-w-0 space-y-6 pb-10">
            {tab === "general" && (
              <GeneralSection
                data={data}
                theme={theme}
                onToggleTheme={onToggleTheme}
                onRefresh={onRefresh}
                onAskFirstMate={onAskFirstMate}
              />
            )}
            {tab === "projects" && <ProjectsSection key={projectId ?? "default"} data={data} projectId={projectId} onRefresh={onRefresh} />}
            {tab === "machines" && <MachinesSection data={data} onRefresh={onRefresh} />}
            {tab === "lanes" && <LanesMemorySection data={data} onRefresh={onRefresh} />}
            {tab === "models" && <ModelsSafetySection data={data} />}
          </div>
        </div>
      </div>
    </div>
  );
}

function GeneralSection({
  data,
  theme,
  onToggleTheme,
  onRefresh,
  onAskFirstMate,
}: {
  data: BootstrapPayload;
  theme: "dark" | "light";
  onToggleTheme: (next: "dark" | "light") => void;
  onRefresh: () => Promise<void>;
  onAskFirstMate: (prompt: string) => void;
}) {
  const [checking, setChecking] = useState(false);
  const diag = data.diagnostics;

  const handleRecheck = async () => {
    setChecking(true);
    try {
      await api.diagnostics(true);
      await onRefresh();
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-6">
      <SettingSection title="Appearance">
        <SettingRow label="Theme" description="Choose warm obsidian dark or crisp light surfaces.">
          <SegmentedControl
            ariaLabel="Theme"
            size="xs"
            value={theme}
            onChange={onToggleTheme}
            options={[
              { value: "dark", label: "Dark" },
              { value: "light", label: "Light" },
            ]}
          />
        </SettingRow>
      </SettingSection>

      <SettingSection
        title="Health & Readiness"
        description="Live checks across models, machines, and managed project clones."
        action={
          <Button variant="secondary" size="xs" disabled={checking} onClick={handleRecheck}>
            <RefreshCw className={`h-3 w-3 ${checking ? "animate-spin" : ""}`} />
            {checking ? "Checking..." : "Re-check"}
          </Button>
        }
      >
        <SettingRow label="Status" description={`Local: ${diag.server.url}${diag.server.tailscaleUrl ? ` · Tailscale: ${diag.server.tailscaleUrl}` : ""}`}>
          <Badge
            tone={
              diag.overallStatus === "healthy"
                ? "ok"
                : diag.overallStatus === "degraded"
                  ? "danger"
                  : "warn"
            }
          >
            <StatusDot
              tone={
                diag.overallStatus === "healthy"
                  ? "ok"
                  : diag.overallStatus === "degraded"
                    ? "danger"
                    : "warn"
              }
            />
            {diag.overallStatus === "healthy"
              ? "Healthy"
              : diag.overallStatus === "degraded"
                ? "Action needed"
                : "Setup incomplete"}
          </Badge>
        </SettingRow>

        {diag.issues.length === 0 ? (
          <SettingRow label="All checks passing" description="No configuration issues detected.">
            <Badge tone="ok">Ready</Badge>
          </SettingRow>
        ) : (
          diag.issues.map((issue) => (
            <SettingRow key={issue.id} label={issue.title} description={issue.detail}>
              <Badge tone={issue.severity === "error" ? "danger" : issue.severity === "warn" ? "warn" : "neutral"}>
                {issue.severity}
              </Badge>
              <Button
                variant="secondary"
                size="xs"
                onClick={() => onAskFirstMate(`Fix this Fleet setup issue: ${issue.title} - ${issue.fixHint}`)}
              >
                Fix with First Mate
              </Button>
            </SettingRow>
          ))
        )}
      </SettingSection>
    </div>
  );
}

function ProjectsSection({
  data,
  projectId,
  onRefresh,
}: {
  data: BootstrapPayload;
  projectId?: string;
  onRefresh: () => Promise<void>;
}) {
  const repos = data.config.repos;
  const hosts = data.config.hosts;
  const localHostId = data.diagnostics.server.localHostId;

  const initialRepo = repos.find((r) => r.id === projectId) ?? repos[0];
  const [selectedId, setSelectedId] = useState<string>(initialRepo?.id ?? "__new__");
  const [sourceInput, setSourceInput] = useState(initialRepo?.source || initialRepo?.path || "");
  const [nameInput, setNameInput] = useState(initialRepo?.name ?? "");
  const [idInput, setIdInput] = useState(initialRepo?.id ?? "");
  const [hostId, setHostId] = useState(initialRepo?.hostId || localHostId);
  const [baseBranch, setBaseBranch] = useState(initialRepo?.baseBranch ?? "main");
  const [mergePolicy, setMergePolicy] = useState<MergePolicy>(initialRepo?.mergePolicy ?? "ask_on_breaking");
  const [sandbox, setSandbox] = useState(initialRepo?.sandbox ?? true);
  const [verifyText, setVerifyText] = useState((initialRepo?.verifyCommands ?? []).join("\n"));
  const [cowText, setCowText] = useState((initialRepo?.cowPaths ?? ["node_modules", ".venv", "target"]).join(", "));
  const [startupScript, setStartupScript] = useState(initialRepo?.startupScript ?? "");
  const [saving, setSaving] = useState(false);
  const [cloning, setCloning] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [discovered, setDiscovered] = useState<DiscoveredRepo[] | null>(null);
  const [testOutput, setTestOutput] = useState<{ ok: boolean; durationMs: number; scrubbedOutput: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [secretName, setSecretName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [secretScope, setSecretScope] = useState(initialRepo?.id ?? "global");

  const selectRepo = (repo: RepoConfig | null) => {
    setTestOutput(null);
    setStatusMsg(null);
    if (!repo) {
      setSelectedId("__new__");
      setIdInput("");
      setNameInput("");
      setSourceInput("");
      setHostId(localHostId);
      setBaseBranch("main");
      setMergePolicy("ask_on_breaking");
      setSandbox(true);
      setVerifyText("");
      setCowText("node_modules, .venv, target");
      setStartupScript("");
      setSecretScope("global");
      return;
    }
    setSelectedId(repo.id);
    setIdInput(repo.id);
    setNameInput(repo.name);
    setSourceInput(repo.source || repo.path);
    setHostId(repo.hostId || localHostId);
    setBaseBranch(repo.baseBranch);
    setMergePolicy(repo.mergePolicy);
    setSandbox(repo.sandbox);
    setVerifyText(repo.verifyCommands.join("\n"));
    setCowText(repo.cowPaths.join(", "));
    setStartupScript(repo.startupScript);
    setSecretScope(repo.id);
  };

  const selectedRepo = repos.find((r) => r.id === selectedId) ?? null;
  const selectedHealth = data.diagnostics.repos.find((r) => r.id === selectedId);

  const handleScan = async () => {
    setScanning(true);
    try {
      const res = await api.discoverRepos(hostId);
      setDiscovered(res.repos);
    } finally {
      setScanning(false);
    }
  };

  const handleQuickCloneDiscovered = async (item: DiscoveredRepo) => {
    setSaving(true);
    setStatusMsg(null);
    try {
      const res = await api.saveRepo({
        id: item.id,
        name: item.name,
        source: item.remoteUrl || item.path,
        hostId: item.hostId,
        baseBranch: item.baseBranch,
        verifyCommands: item.suggestedVerifyCommands,
        cowPaths: item.suggestedCowPaths,
        cloneManaged: true,
      });
      await onRefresh();
      selectRepo(res.repo);
      setDiscovered(null);
      setStatusMsg(`Cloned ${res.repo.name} into Fleet.`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sourceInput.trim()) return;
    setSaving(true);
    setStatusMsg(null);
    try {
      const verifyCommands = verifyText
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const cowPaths = cowText
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean);
      const isNew = selectedId === "__new__";
      const res = await api.saveRepo({
        id: idInput.trim() || undefined,
        name: nameInput.trim() || undefined,
        source: sourceInput.trim(),
        path: selectedRepo ? selectedRepo.path : sourceInput.trim(),
        hostId,
        baseBranch: baseBranch.trim() || "main",
        mergePolicy,
        sandbox,
        verifyCommands,
        cowPaths,
        startupScript,
        cloneManaged: isNew,
      });
      await onRefresh();
      selectRepo(res.repo);
      setStatusMsg(isNew ? `Cloned ${res.repo.name} into Fleet.` : "Project updated.");
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleMigrateToClone = async () => {
    if (!selectedRepo) return;
    setCloning(true);
    setStatusMsg(null);
    try {
      const res = await api.cloneRepo(selectedRepo.id);
      await onRefresh();
      selectRepo(res.repo);
      setStatusMsg("Migrated to a clean Fleet-managed clone.");
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCloning(false);
    }
  };

  const handleTestStartup = async () => {
    if (!selectedRepo) return;
    setTesting(true);
    setTestOutput(null);
    try {
      const res = await api.testRepoStartup(selectedRepo.id);
      setTestOutput(res.result);
    } catch (err) {
      setTestOutput({ ok: false, durationMs: 0, scrubbedOutput: err instanceof Error ? err.message : String(err) });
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
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          {repos.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => selectRepo(r)}
              className={`rounded-lg border px-3 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer ${
                selectedId === r.id
                  ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {r.name}
            </button>
          ))}
          <button
            type="button"
            onClick={() => selectRepo(null)}
            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer ${
              selectedId === "__new__"
                ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]"
                : "border-dashed border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Plus className="h-3.5 w-3.5" />
            Add project
          </button>
        </div>

        <Button variant="secondary" size="xs" disabled={scanning} onClick={handleScan}>
          {scanning ? <Loader2 className="h-3 w-3 animate-spin" /> : <Sparkles className="h-3 w-3" />}
          Scan machine
        </Button>
      </div>

      {statusMsg && (
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-[12.5px] text-[var(--text-secondary)]">
          {statusMsg}
        </div>
      )}

      {discovered && (
        <SettingSection
          title={`Discovered repos on ${hostId}`}
          description="Click Clone to add a clean Fleet-managed copy."
          action={
            <Button variant="ghost" size="xs" onClick={() => setDiscovered(null)}>
              Close
            </Button>
          }
        >
          {discovered.length === 0 ? (
            <SettingRow label="No git repositories found" description="Checked ~/Projects, ~/code, ~/src, and ~/dev.">
              <span />
            </SettingRow>
          ) : (
            discovered.slice(0, 10).map((item) => {
              const already = repos.some((r) => r.id === item.id);
              return (
                <SettingRow
                  key={item.path}
                  label={item.name}
                  description={`${item.path} · branch ${item.baseBranch}`}
                >
                  {already ? (
                    <Badge tone="ok">Added</Badge>
                  ) : (
                    <Button variant="primary" size="xs" disabled={saving} onClick={() => handleQuickCloneDiscovered(item)}>
                      Clone into Fleet
                    </Button>
                  )}
                </SettingRow>
              );
            })
          )}
        </SettingSection>
      )}

      <form onSubmit={handleSave} className="space-y-6">
        <SettingSection
          title={selectedRepo ? selectedRepo.name : "New project"}
          description="Fleet clones its own clean copy so Workers never touch your personal checkout."
          action={
            selectedRepo && (
              <div className="flex items-center gap-1.5">
                {selectedHealth && !selectedHealth.managedClone && (
                  <Button variant="secondary" size="xs" disabled={cloning} onClick={handleMigrateToClone}>
                    {cloning ? "Cloning..." : "Clone into Fleet"}
                  </Button>
                )}
                <Button
                  variant="danger"
                  size="xs"
                  onClick={async () => {
                    await api.deleteRepo(selectedRepo.id);
                    await onRefresh();
                    selectRepo(null);
                  }}
                >
                  <Trash2 className="h-3 w-3" />
                  Remove
                </Button>
              </div>
            )
          }
        >
          <SettingRow label="Git URL or source path" description="Remote URL or local repo to clone from.">
            <Input
              value={sourceInput}
              onChange={(e) => setSourceInput(e.target.value)}
              placeholder="git@github.com:org/repo.git or ~/Projects/app"
              className="w-full sm:w-72 font-mono text-[12px]"
            />
          </SettingRow>

          <SettingRow label="Name" description="Optional display name (derived from repo if blank).">
            <Input
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              placeholder="e.g. Cleo"
              className="w-full sm:w-56"
            />
          </SettingRow>

          <SettingRow label="Machine" description="Host where Fleet clones this repo and runs Workers.">
            <Select value={hostId} onChange={(e) => setHostId(e.target.value)} className="w-full sm:w-56">
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.label}
                </option>
              ))}
            </Select>
          </SettingRow>

          <SettingRow label="Base branch" description="Target branch for new worktrees and landings.">
            <Input
              value={baseBranch}
              onChange={(e) => setBaseBranch(e.target.value)}
              className="w-full sm:w-40 font-mono text-[12px]"
            />
          </SettingRow>

          <SettingRow label="Merge policy" description="When Fleet asks you before landing verified work.">
            <Select
              value={mergePolicy}
              onChange={(e) => setMergePolicy(e.target.value as MergePolicy)}
              className="w-full sm:w-56"
            >
              <option value="ask_on_breaking">Ask on breaking changes</option>
              <option value="ask_always">Always ask before merge</option>
              <option value="auto">Auto-merge when checks pass</option>
            </Select>
          </SettingRow>

          <SettingRow label="OS sandbox" description="Isolate Worker writes to its own worktree.">
            <label className="inline-flex items-center gap-2 text-[12.5px] text-[var(--text-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={sandbox}
                onChange={(e) => setSandbox(e.target.checked)}
                className="accent-[var(--brand)] h-4 w-4"
              />
              {sandbox ? "Enabled" : "Disabled"}
            </label>
          </SettingRow>

          <SettingRow label="Verification commands" description="One command per line, run before merge." vertical>
            <Textarea
              value={verifyText}
              onChange={(e) => setVerifyText(e.target.value)}
              rows={2}
              placeholder={"bunx tsc --noEmit\nbun test"}
              className="font-mono text-[12px]"
            />
          </SettingRow>

          <SettingRow label="Copy-on-Write cache paths" description="Comma-separated folders cloned instantly into each worktree.">
            <Input
              value={cowText}
              onChange={(e) => setCowText(e.target.value)}
              className="w-full sm:w-72 font-mono text-[12px]"
            />
          </SettingRow>

          <SettingRow
            label="Worktree startup script"
            description="Runs before the Worker starts with this project's secrets injected."
            vertical
          >
            <div className="space-y-2">
              <Textarea
                value={startupScript}
                onChange={(e) => setStartupScript(e.target.value)}
                rows={3}
                placeholder={'cat > .env.local << EOF\nAPI_KEY=$MY_SECRET\nEOF'}
                className="font-mono text-[12px]"
              />
              <div className="flex items-center justify-between gap-2">
                {selectedRepo ? (
                  <Button variant="secondary" size="xs" disabled={testing} onClick={handleTestStartup}>
                    <Play className="h-3 w-3" />
                    {testing ? "Testing..." : "Test startup script"}
                  </Button>
                ) : (
                  <span />
                )}
                <Button type="submit" variant="primary" size="sm" disabled={saving || !sourceInput.trim()}>
                  {saving ? "Cloning & saving..." : selectedRepo ? "Save changes" : "Clone & add project"}
                </Button>
              </div>
              {testOutput && (
                <div
                  className={`rounded-lg border p-2.5 font-mono text-[11.5px] ${
                    testOutput.ok
                      ? "border-[var(--ok)]/30 bg-[var(--ok-soft)] text-[var(--ok)]"
                      : "border-[var(--danger)]/30 bg-[var(--danger-soft)] text-[var(--danger)]"
                  }`}
                >
                  <div>
                    {testOutput.ok ? "Passed" : "Failed"} ({testOutput.durationMs}ms)
                  </div>
                  {testOutput.scrubbedOutput && (
                    <pre className="mt-1 whitespace-pre-wrap text-[var(--text-secondary)]">
                      {testOutput.scrubbedOutput}
                    </pre>
                  )}
                </div>
              )}
            </div>
          </SettingRow>
        </SettingSection>
      </form>

      <SettingSection
        title="Secrets"
        description="Write-only values injected into startup scripts and scrubbed from agent output."
      >
        <div className="px-4 py-3">
          <form onSubmit={handleAddSecret} className="grid grid-cols-1 sm:grid-cols-12 gap-2">
            <Select value={secretScope} onChange={(e) => setSecretScope(e.target.value)} className="sm:col-span-3">
              <option value="global">global</option>
              {repos.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.id}
                </option>
              ))}
            </Select>
            <Input
              value={secretName}
              onChange={(e) => setSecretName(e.target.value)}
              placeholder="SECRET_NAME"
              className="sm:col-span-3 font-mono text-[12px]"
            />
            <Input
              type="password"
              value={secretValue}
              onChange={(e) => setSecretValue(e.target.value)}
              placeholder="Value"
              className="sm:col-span-4 font-mono text-[12px]"
            />
            <Button type="submit" variant="primary" size="sm" className="sm:col-span-2">
              <KeyRound className="h-3 w-3" />
              Save
            </Button>
          </form>
        </div>

        {data.secrets.length === 0 ? (
          <SettingRow label="No secrets stored" description="Add scoped secrets above when a project needs tokens or .env files.">
            <span />
          </SettingRow>
        ) : (
          data.secrets.map((s) => (
            <SettingRow
              key={`${s.scope}:${s.name}`}
              label={s.name}
              description={`Scope: ${s.scope} · ${s.masked}`}
            >
              <Button
                variant="ghost"
                size="xs"
                onClick={async () => {
                  await api.deleteSecret(s.scope, s.name);
                  await onRefresh();
                }}
              >
                <Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              </Button>
            </SettingRow>
          ))
        )}
      </SettingSection>
    </div>
  );
}

function MachinesSection({ data, onRefresh }: { data: BootstrapPayload; onRefresh: () => Promise<void> }) {
  const [sshTarget, setSshTarget] = useState("");
  const [label, setLabel] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const probesById = new Map(data.diagnostics.hosts.map((p) => [p.hostId, p]));
  const unconfiguredPeers = data.diagnostics.discoveredPeers.filter((p) => !p.alreadyConfigured);

  const handleAddHost = async (target: string, customLabel?: string) => {
    if (!target.trim()) return;
    setBusyId(target);
    setMessage(null);
    try {
      const res = await api.saveHost({
        sshTarget: target.trim(),
        label: customLabel?.trim() || undefined,
        bootstrap: true,
      });
      await onRefresh();
      setSshTarget("");
      setLabel("");
      setMessage(
        res.probe.reachable
          ? `Connected ${res.host.label} (${res.probe.platform}, ${res.probe.cpus} cores, ${res.probe.latencyMs}ms).`
          : `Added ${res.host.label}, but SSH failed: ${res.probe.error ?? "unreachable"}`,
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      {message && (
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-[12.5px] text-[var(--text-secondary)]">
          {message}
        </div>
      )}

      <SettingSection
        title="Connected machines"
        description="Workers run natively on each project's assigned machine over local execution or SSH."
      >
        {data.config.hosts.map((host) => {
          const probe = probesById.get(host.id);
          const detailParts = [host.sshTarget ? `ssh ${host.sshTarget}` : "Local host"];
          if (probe?.reachable) {
            detailParts.push(`${probe.platform}/${probe.arch}`);
            detailParts.push(`${probe.cpus} cores · ${probe.memoryGb}GB`);
            detailParts.push(`${probe.latencyMs}ms`);
          } else if (probe?.error) {
            detailParts.push(probe.error);
          }

          return (
            <SettingRow key={host.id} label={host.label} description={detailParts.join(" · ")}>
              <Badge tone={!probe ? "neutral" : probe.reachable ? "ok" : "danger"}>
                <StatusDot tone={!probe ? "neutral" : probe.reachable ? "ok" : "danger"} />
                {!probe ? "Unchecked" : probe.reachable ? "Online" : "Offline"}
              </Badge>
              {host.sshTarget && probe?.reachable && !probe.shimsInstalled && (
                <Button
                  variant="secondary"
                  size="xs"
                  disabled={busyId === host.id}
                  onClick={async () => {
                    setBusyId(host.id);
                    try {
                      await api.bootstrapHost(host.id);
                      await onRefresh();
                    } finally {
                      setBusyId(null);
                    }
                  }}
                >
                  Bootstrap
                </Button>
              )}
              <Button
                variant="ghost"
                size="xs"
                disabled={busyId === host.id}
                onClick={async () => {
                  setBusyId(host.id);
                  try {
                    await api.probeHost(host.id);
                    await onRefresh();
                  } finally {
                    setBusyId(null);
                  }
                }}
              >
                <RefreshCw className={`h-3 w-3 ${busyId === host.id ? "animate-spin" : ""}`} />
                Probe
              </Button>
              {host.sshTarget && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={async () => {
                    await api.deleteHost(host.id);
                    await onRefresh();
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                </Button>
              )}
            </SettingRow>
          );
        })}
      </SettingSection>

      <SettingSection title="Add SSH machine" description="Any Tailscale hostname or SSH config alias with key auth.">
        <div className="px-4 py-3">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleAddHost(sshTarget, label);
            }}
            className="flex flex-col sm:flex-row gap-2"
          >
            <Input
              value={sshTarget}
              onChange={(e) => setSshTarget(e.target.value)}
              placeholder="p620 or user@host"
              className="flex-1 font-mono text-[12px]"
            />
            <Input
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Label (optional)"
              className="sm:w-44"
            />
            <Button type="submit" variant="primary" size="sm" disabled={!sshTarget.trim() || busyId !== null}>
              {busyId === sshTarget ? "Connecting..." : "Connect"}
            </Button>
          </form>
        </div>
      </SettingSection>

      {unconfiguredPeers.length > 0 && (
        <SettingSection
          title="Discovered on Tailscale & SSH"
          description="Available machines you can connect in one click."
        >
          {unconfiguredPeers.slice(0, 8).map((peer) => (
            <SettingRow
              key={peer.id}
              label={peer.label}
              description={`${peer.source === "tailscale" ? "Tailscale" : "SSH config"} · ${peer.os || "host"}${peer.ip ? ` · ${peer.ip}` : ""}`}
            >
              <Badge tone={peer.online ? "ok" : "neutral"}>{peer.online ? "Online" : "Offline"}</Badge>
              <Button
                variant="secondary"
                size="xs"
                disabled={busyId !== null}
                onClick={() => void handleAddHost(peer.sshTarget, peer.label)}
              >
                {busyId === peer.sshTarget ? "Connecting..." : "Connect"}
              </Button>
            </SettingRow>
          ))}
        </SettingSection>
      )}
    </div>
  );
}

function LanesMemorySection({ data, onRefresh }: { data: BootstrapPayload; onRefresh: () => Promise<void> }) {
  const [scopes, setScopes] = useState<MemoryScope[]>([]);
  const [checkpoints, setCheckpoints] = useState<DreamerCheckpoint[]>([]);
  const [selectedScope, setSelectedScope] = useState("global");
  const [noteText, setNoteText] = useState("");
  const [laneName, setLaneName] = useState("");
  const [dreaming, setDreaming] = useState(false);

  const load = useCallback(async () => {
    const res = await api.getMemory();
    setScopes(res.scopes);
    setCheckpoints(res.checkpoints);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const activeScope = scopes.find((s) => s.scope === selectedScope) ?? scopes[0];

  return (
    <div className="space-y-6">
      <SettingSection title="Lanes" description="Optional dedicated second mates with their own memory and project scope.">
        <div className="px-4 py-3">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const clean = laneName.trim();
              if (!clean) return;
              const id = clean.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
              if (!id) return;
              await api.saveLane({ id, name: clean, description: "", allowedRepos: [], tier: "orchestrator" });
              setLaneName("");
              await Promise.all([onRefresh(), load()]);
            }}
            className="flex gap-2"
          >
            <Input
              value={laneName}
              onChange={(e) => setLaneName(e.target.value)}
              placeholder="New lane name (e.g. Cleo)"
              className="flex-1"
            />
            <Button type="submit" variant="primary" size="sm" disabled={!laneName.trim()}>
              <Plus className="h-3.5 w-3.5" />
              Create lane
            </Button>
          </form>
        </div>

        {data.config.lanes.length === 0 ? (
          <SettingRow label="No lanes yet" description="First Mate handles all projects directly until you add a lane.">
            <span />
          </SettingRow>
        ) : (
          data.config.lanes.map((lane) => (
            <SettingRow
              key={lane.id}
              label={lane.name}
              description={
                lane.allowedRepos.length > 0 ? `Projects: ${lane.allowedRepos.join(", ")}` : "All configured projects"
              }
            >
              <Button
                variant="ghost"
                size="xs"
                onClick={async () => {
                  await api.deleteLane(lane.id);
                  await Promise.all([onRefresh(), load()]);
                }}
              >
                <Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              </Button>
            </SettingRow>
          ))
        )}
      </SettingSection>

      <SettingSection
        title="Memory & Dreaming"
        description="Learned preferences and operational facts, updated automatically."
        action={
          <Button
            variant="secondary"
            size="xs"
            disabled={dreaming}
            onClick={async () => {
              setDreaming(true);
              try {
                await api.runDreamer("heartbeat");
                await load();
              } finally {
                setDreaming(false);
              }
            }}
          >
            <Brain className="h-3 w-3" />
            {dreaming ? "Dreaming..." : "Run check"}
          </Button>
        }
      >
        <div className="px-4 py-3 space-y-3">
          <div className="flex flex-wrap gap-1.5">
            {scopes.map((s) => (
              <button
                key={s.scope}
                type="button"
                onClick={() => setSelectedScope(s.scope)}
                className={`rounded-lg border px-2.5 py-1 text-[12px] font-medium cursor-pointer ${
                  selectedScope === s.scope
                    ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-primary)]"
                    : "border-[var(--border-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {s.scope === "global" ? "Global" : s.scope}
              </button>
            ))}
          </div>

          <div className="flex gap-2">
            <Input
              value={noteText}
              onChange={(e) => setNoteText(e.target.value)}
              placeholder="Add or forget a rule..."
              className="flex-1"
            />
            <Button
              variant="primary"
              size="sm"
              disabled={!noteText.trim()}
              onClick={async () => {
                await api.overrideMemory(selectedScope, "remember", noteText.trim());
                setNoteText("");
                await load();
              }}
            >
              Remember
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={!noteText.trim()}
              onClick={async () => {
                await api.overrideMemory(selectedScope, "forget", noteText.trim());
                setNoteText("");
                await load();
              }}
            >
              Forget
            </Button>
          </div>

          {activeScope && (
            <pre className="rounded-lg border border-[var(--border-hairline)] bg-[var(--bg-inset)] p-3 font-mono text-[11.5px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap max-h-60 overflow-y-auto m-0">
              {activeScope.summary}
            </pre>
          )}
        </div>

        {checkpoints.slice(0, 3).map((cp) => (
          <SettingRow
            key={cp.id}
            label={`Dreamer (${cp.kind})`}
            description={new Date(cp.createdAt).toLocaleString()}
          >
            <Badge tone={cp.wakeFirstMate ? "warn" : "neutral"}>
              {cp.wakeFirstMate ? "Alerted First Mate" : "Quiet"}
            </Badge>
          </SettingRow>
        ))}
      </SettingSection>
    </div>
  );
}

function ModelsSafetySection({ data }: { data: BootstrapPayload }) {
  return (
    <div className="space-y-6">
      <SettingSection title="Safety & Classification">
        <SettingRow
          label="OS Sandbox"
          description={`${data.sandbox.platform} · ${data.sandbox.tool}`}
        >
          <Badge tone={data.sandbox.available ? "ok" : "warn"}>
            {data.sandbox.available ? "Ready" : "Unavailable"}
          </Badge>
        </SettingRow>
        <SettingRow
          label="Fast classifier (Jev)"
          description={`${data.jev.answered} answered · ${data.jev.abstained} abstained · ${data.jev.fallbackCalls} fallback`}
        >
          <Badge tone={data.jev.jevStatus === "ready" ? "ok" : "warn"}>{data.jev.jevStatus}</Badge>
        </SettingRow>
        <SettingRow
          label="Secret scrubber"
          description={`${data.scrubber.registeredSecrets} secret(s) tracked · ${data.scrubber.totalRedactions} redaction(s)`}
        >
          <Badge tone="ok">Active</Badge>
        </SettingRow>
      </SettingSection>

      <SettingSection title="Connected model accounts" description="Automatic failover pool shared across Mates and Workers.">
        {data.accounts.map((acc) => (
          <SettingRow
            key={acc.id}
            label={acc.id}
            description={`${acc.family} · ${acc.authType} · ${acc.requests} req · ${(acc.inputTokens + acc.outputTokens).toLocaleString()} tokens`}
          >
            <Badge tone={acc.healthy ? "ok" : "warn"}>{acc.healthy ? "Healthy" : "Cooldown"}</Badge>
          </SettingRow>
        ))}
      </SettingSection>
    </div>
  );
}
