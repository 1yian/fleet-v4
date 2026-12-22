import { useEffect, useRef, useState } from "react";
import type { RepoConfig } from "../types.ts";
import { RefreshCw } from "lucide-react";
import { api } from "../api.ts";
import { Badge, Button, IconButton, Select, SettingRow, SettingSection, StatusDot, errorMessage } from "./ui";

type Settings = Awaited<ReturnType<typeof api.grokSettings>>;

export function ProjectModels({ repo }: { repo: RepoConfig }) {
  const activeProject = useRef(true);
  const [data, setData] = useState<Settings>(), [error, setError] = useState(""), [saving, setSaving] = useState(false);
  const [flow, setFlow] = useState(""), [url, setUrl] = useState("");
  const busy = saving || !!flow;
  const update = async (action?: () => Promise<unknown>) => {
    setSaving(true); setError("");
    try { await action?.(); setData(await api.grokSettings(repo.id)); }
    catch (e) { setError(errorMessage(e)); }
    finally { setSaving(false); }
  };
  useEffect(() => {
    activeProject.current = true;
    void update();
    return () => { activeProject.current = false; };
  }, []);
  useEffect(() => {
    if (!flow) return;
    let active = true, timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const view = await api.grokChallenge(flow);
        if (!active) return;
        if (view.state === "done") { setFlow(""); void update(); return; }
        if (view.state === "failed") throw Error(view.error);
        setUrl(view.url ?? "");
        timer = setTimeout(poll, 1000);
      } catch (e) { if (active) { setFlow(""); setError(errorMessage(e)); } }
    };
    void poll();
    return () => { active = false; clearTimeout(timer); void api.grokCancel(flow).catch(() => {}); };
  }, [flow]);
  const connect = async () => {
    setSaving(true); setError(""); setUrl("");
    try {
      const { id } = await api.grokConnect(repo.id);
      if (activeProject.current) setFlow(id);
      else await api.grokCancel(id);
    }
    catch (e) { setError(errorMessage(e)); }
    finally { setSaving(false); }
  };
  return <div className="space-y-6">
    <SettingSection title="Grok Build" description={`This account is only for ${repo.name} workers. Chat, review and background tasks keep their global routes.`}
      action={data?.connected && !data.issue && <Badge tone="ok"><StatusDot tone="ok" />Connected</Badge>}>
      {error && <p role="alert" className="px-5 py-3 text-sm text-[var(--danger)]">{error}</p>}
      {data?.issue && <p role="status" className="px-5 py-3 text-sm text-[var(--warn)]">{data.issue}</p>}
      <div className="flex flex-wrap items-center gap-2 px-5 py-4 text-sm">
        {flow ? <>
          {url ? <a className="inline-flex min-h-11 items-center font-medium underline" href={url} target="_blank" rel="noopener noreferrer">Open Cursor sign-in ↗</a> : "Preparing sign-in…"}
          <Button onClick={() => setFlow("")}>Cancel</Button>
        </> : data ? <>
          <Button variant={data.connected ? "secondary" : "primary"} disabled={busy} onClick={connect}>{data.connected ? "Reconnect" : "Connect Grok Build"}</Button>
          {data.connected && <Button disabled={busy} onClick={() => { if (window.confirm(`Disconnect Grok Build and restore global routes for ${repo.name} workers?`)) void update(() => api.grokDisconnect(repo.id)); }}>Disconnect</Button>}
          {data.connected && <IconButton aria-label="Refresh team models" title="Refresh team models" disabled={busy} onClick={() => void update()}><RefreshCw className={`size-4 ${saving ? "animate-spin" : ""}`} /></IconButton>}
        </> : error ? <Button onClick={() => void update()}>Retry</Button> : "Loading team models…"}
      </div>
    </SettingSection>
    {data?.connected && <SettingSection title="Worker models" description="Choose a team model for each tier or keep the global routing chain.">
      {data.tiers.map(({ id, label }) => {
        const selected = data.routes[id];
        const unavailable = selected && !data.choices.some(c => c.key === selected.key);
        const options = [
          { value: "global", label: "Use global route" },
          ...(unavailable ? [{ value: selected.key, label: `${selected.label} (unavailable)`, disabled: true }] : []),
          ...data.choices.map(choice => ({ value: choice.key, label: choice.label })),
        ];
        return <SettingRow label={label} key={id}>
          <Select aria-label={`${label} worker model`} className="w-full sm:w-64" value={selected?.key ?? "global"} options={options} disabled={busy || options.length === 1}
            onValueChange={key => void update(() => api.saveGrokRoute(repo.id, id, key === "global" ? null : key))} />
        </SettingRow>;
      })}
    </SettingSection>}
  </div>;
}
