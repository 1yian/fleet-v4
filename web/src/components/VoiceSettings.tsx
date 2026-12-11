import { useEffect, useState } from "react";
import type { VoiceChange, VoiceStatus } from "../../../src/server/voice.ts";
import { api } from "../api.ts";
import type { BootstrapPayload } from "../types.ts";
import { microphoneHelp, VoiceMic } from "./VoiceMic.tsx";
import { Badge, Button, Input, Select, SettingRow, SettingSection } from "./ui.tsx";

export function VoiceSettings({ data }: { data: BootstrapPayload }) {
  const [status, setStatus] = useState<VoiceStatus>();
  const [busy, setBusy] = useState(false);
  const [holdMic, setHoldMic] = useState(false);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(true);
  const [wanted, setWanted] = useState(0);
  const [loaded, setLoaded] = useState(-1);
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [key, setKey] = useState("");
  const [test, setTest] = useState<{ text: string; ms: number }>();
  const [preview, setPreview] = useState<string>();
  const streaming = status?.provider === "streaming";
  const downloading = !!status && status.provider !== "groq" && (status.busy || status.models.some(model => model.downloading));
  const dirty = loaded !== wanted;
  const selectedHost = status?.hosts.some(host => host.id === status.host);
  const probeFailed = !!status && status.provider !== "groq" && !status.observed && !!selectedHost;
  const hostsKey = JSON.stringify(data.config.hosts.map(host => [host.id, host.label, host.enabled, host.sshTarget, host.fleetHome]));
  const locked = busy || stale;
  const shownError = error || loadError;

  useEffect(() => {
    if (busy || !(stale || dirty || downloading || probeFailed)) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void api.voice().then(next => {
        if (cancelled) return;
        setStatus(prev => prev && next.provider !== "groq" && (!next.observed || next.busy) && prev.route === next.route ? { ...prev, hosts: next.hosts, observed: next.observed, busy: next.busy, error: next.error, models: prev.models.map(model => { const live = next.models.find(item => item.id === model.id); return { ...model, known: false, downloading: !!live?.downloading, progress: live?.downloading ? live.progress : model.progress }; }) } : next); setStale(false); setHoldMic(false); setLoaded(wanted); setAttempt(0); setLoadError("");
      }, err => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : String(err)); setAttempt(n => n + 1);
      });
    }, attempt || (!stale && !dirty) ? (probeFailed ? 3000 : 700) : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [busy, stale, dirty, wanted, downloading, probeFailed, status, attempt]);

  useEffect(() => { setTest(undefined); setPreview(undefined); }, [status?.route]);
  const voiceKey = JSON.stringify(data.config.voice);
  useEffect(() => setWanted(n => n + 1), [data.voiceRevision, hostsKey, voiceKey]);

  async function change(body: VoiceChange) {
    const keepsRoute = body.action === "download" || body.action === "repair" || body.action === "discard" || (body.action === "delete" && body.model !== status?.active);
    if (!keepsRoute) { setTest(undefined); setPreview(undefined); setHoldMic(true); }
    setBusy(true);
    setError("");
    try {
      await api.setVoice(body);
      if (body.action === "key") setKey("");
      setStale(true);
    } catch (err) { setHoldMic(false); setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }

  const installed = status?.models.find(model => model.known && model.downloaded);
  const active = status?.models.find(model => model.id === status.active && model.downloaded);
  const canTest = status?.provider === "groq" ? status.keyConfigured : !!active;
  const secure = window.isSecureContext;
  return <div className="space-y-7">
    <SettingSection title="Voice" description="Choose how Fleet turns spoken English into text. Testing your microphone won’t send a message.">
      {!status ? <SettingRow label={loadError || "Loading voice settings…"}>{null}</SettingRow> : <>
        <SettingRow label="Transcription provider" description={status.provider === "groq" ? "Finished recordings are sent to Groq." : streaming ? "Watch words appear as you speak. Audio is processed on the selected Fleet machine." : "Finished recordings are processed on the selected Fleet machine."}>
          <Select aria-label="Transcription provider" disabled={locked} value={status.provider} onChange={e => void change({ action: "provider", provider: e.target.value as VoiceStatus["provider"] })}><option value="streaming">Local · Live</option><option value="local">Local · Finished clip</option><option value="groq">Groq · Finished clip</option></Select>
        </SettingRow>
        {status.provider !== "groq" ? <SettingRow label="Machine" description={status.hardware}>
          <Select aria-label="Voice machine" className="max-w-full" disabled={locked} value={status.host} onChange={e => void change({ action: "machine", host: e.target.value })}>
            {!selectedHost && <option value={status.host} disabled>Machine unavailable</option>}
            {status.hosts.map(host => <option key={host.id} value={host.id}>{host.label}</option>)}
          </Select>
        </SettingRow> : <SettingRow label="Groq API key" description={status.keyConfigured ? "A key is saved in Fleet’s secret store." : "Add a key to use Whisper Large V3 Turbo."} vertical>
          <form className="flex flex-wrap gap-2" onSubmit={e => { e.preventDefault(); if (key.trim()) void change({ action: "key", key }); }}>
            <Input className="min-w-36 flex-1" type="password" aria-label="Groq API key" autoComplete="off" placeholder={status.keyConfigured ? "Enter a replacement key" : "Enter API key"} value={key} onChange={e => setKey(e.target.value)} />
            <Button type="submit" disabled={locked || !key.trim()}>Save key</Button>
            {status.keyConfigured && <Button variant="ghost" disabled={locked} onClick={() => void change({ action: "key", key: "" })}>Remove key</Button>}
          </form>
        </SettingRow>}
      </>}
      {status && shownError && <p role="alert" className="px-5 py-3 text-[13px] text-[var(--danger)]">{shownError}</p>}
    </SettingSection>
    {status && status.provider !== "groq" && <SettingSection title={streaming ? "Streaming model" : "Local models"} description="Download a model to this machine, then make it active for dictation.">
      {status.models.map(model => <SettingRow key={model.id} label={model.name} description={`${model.bytes < 1e9 ? `${Math.round(model.bytes / 1e6)} MB` : `${(model.bytes / 1e9).toFixed(2)} GB`} · ${streaming ? "INT8" : "Q8_0"} · ${model.downloading ? model.progress ? `Downloading ${model.progress}%` : "Preparing download…" : !model.known ? status.busy ? "Machine busy" : "Status unknown" : model.downloaded ? "Downloaded" : "Not downloaded"}`} vertical>
        <div className="flex flex-wrap items-center gap-2">
          {status.recommended === model.id && <Badge tone="info">Recommended</Badge>}
          {model.downloaded && model.id === status.active && <Badge tone="ok">Active</Badge>}
          {model.downloading ? <progress className="h-2 w-full accent-[var(--brand)]" aria-label={`Download ${model.name}`} max={100} value={model.progress || undefined} /> : !model.known ? null : model.downloaded ? <>
            {status.active !== model.id && <Button size="xs" disabled={locked || downloading} onClick={() => void change({ action: "activate", model: model.id, host: status.host, destination: status.destination })}>Make active</Button>}
            <Button size="xs" variant="ghost" disabled={locked || downloading} aria-label={`Delete ${model.name}`} onClick={() => void change({ action: "delete", model: model.id, host: status.host, destination: status.destination })}>Delete</Button>
          </> : <>
            <Button size="xs" disabled={locked || downloading || !selectedHost || !status.observed} aria-label={`Download ${model.name}`} onClick={() => void change({ action: "download", model: model.id, host: status.host, destination: status.destination })}>Download</Button>
            {model.partial && <Button size="xs" variant="ghost" disabled={locked || downloading} aria-label={`Delete partial ${model.name}`} onClick={() => void change({ action: "discard", model: model.id, host: status.host, destination: status.destination })}>Delete partial</Button>}
          </>}
        </div>
        {status.recommended === model.id && <p className="mt-2 text-[13px] text-[var(--text-muted)]">{status.reason}</p>}
      </SettingRow>)}
      {installed && status.setup !== "current" && <SettingRow label="Voice runtime" description="The runtime on this machine needs an update. Installed models are kept.">
        <Button size="xs" disabled={locked || downloading || !selectedHost || !status.observed} onClick={() => void change({ action: "repair", host: status.host, destination: status.destination, streaming })}>Update runtime</Button>
      </SettingRow>}
      {status.error && <p role="alert" className="px-5 py-3 text-[13px] text-[var(--danger)]">{status.error}</p>}
    </SettingSection>}
    {status && <SettingSection title="Try your microphone" description={streaming ? "Speak to see a live transcript. This test won’t send a chat message." : "Record a short clip to check the transcript and how long it takes."}>
      <SettingRow label="Test dictation" description={!secure ? microphoneHelp : !canTest ? status.provider !== "groq" ? "Download and activate a model first." : "Save an API key first." : preview !== undefined ? "Live preview" : test ? `${(test.ms / 1000).toFixed(2)} s from stop to transcript` : streaming ? "The text settles when you stop." : "This test won’t send a chat message."} vertical>
        {secure && canTest && !holdMic && <VoiceMic key={status.route} route={{ route: status.route, streaming }} label={streaming ? "Start live test" : "Record test clip"} onPreview={setPreview} onText={(text, ms) => setTest({ text, ms })} />}
        {(preview !== undefined || test) && <p role={preview === undefined ? "status" : undefined} className="mt-2 whitespace-pre-wrap break-words text-sm text-[var(--text-primary)]">{preview ?? test?.text}</p>}
      </SettingRow>
    </SettingSection>}
  </div>;
}
