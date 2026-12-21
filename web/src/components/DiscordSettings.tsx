import { useCallback, useEffect, useState } from "react";
import { ExternalLink, RefreshCw, Trash2 } from "lucide-react";
import type { DiscordChannelMode, DiscordConfig, DiscordInboxTarget, DiscordStatus, DiscordWebMirror } from "../../../src/discord/types.ts";
import { api } from "../api.ts";
import type { BootstrapPayload } from "../types.ts";
import { Badge, Button, errorMessage, Input, Select, SettingRow, SettingSection, StatusDot } from "./ui.tsx";

const STATE_TONE: Record<DiscordStatus["state"], { tone: "ok" | "warn" | "danger" | "neutral"; label: string }> = {
  connected: { tone: "ok", label: "Connected" },
  connecting: { tone: "warn", label: "Connecting" },
  error: { tone: "danger", label: "Error" },
  disabled: { tone: "neutral", label: "Disabled" },
  unconfigured: { tone: "neutral", label: "Not configured" },
};

export function DiscordSettings({ data }: { data: BootstrapPayload }) {
  const [status, setStatus] = useState<DiscordStatus | null>(null);
  const [token, setToken] = useState("");
  const [captainId, setCaptainId] = useState(data.config.discord.captainUserId);
  const [inboxChannelId, setInboxChannelId] = useState(data.config.discord.inboxChannelId);
  const [homeChannelId, setHomeChannelId] = useState(data.config.discord.homeChannelId);
  const [contextCount, setContextCount] = useState(String(data.config.discord.contextMessages));
  const [manualChannelId, setManualChannelId] = useState("");
  const [manualMode, setManualMode] = useState<DiscordChannelMode>("always");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const next = await api.discord();
      setStatus(next);
      setCaptainId(next.config.captainUserId);
      setInboxChannelId(next.config.inboxChannelId);
      setHomeChannelId(next.config.homeChannelId);
      setContextCount(String(next.config.contextMessages));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => { void load(); }, [load, data.config.discord]);

  const run = async (task: () => Promise<DiscordStatus>, okMsg?: string): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await task();
      setStatus(next);
      setCaptainId(next.config.captainUserId);
      setInboxChannelId(next.config.inboxChannelId);
      setHomeChannelId(next.config.homeChannelId);
      setContextCount(String(next.config.contextMessages));
      if (okMsg) setNotice(okMsg);
      return true;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const patchConfig = (patch: Partial<DiscordConfig>, msg?: string) => run(() => api.saveDiscord(patch), msg);

  const allChannels = status?.guilds.flatMap((g) => g.channels.map((ch) => ({ ...ch, guildName: g.name }))) ?? [];
  const badge = status ? STATE_TONE[status.state] : null;
  const overrides = status?.config.channels ?? {};

  return <div className="space-y-6">
    {notice && <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-[12.5px] text-[var(--text-secondary)]">{notice}</div>}
    {error && <p role="alert" className="rounded-lg border border-[var(--danger)]/30 bg-[var(--danger-soft)] px-3.5 py-2 text-[12.5px] text-[var(--danger)]">{error}</p>}

    <SettingSection
      title="Discord Bridge"
      description="Talk to First Mate from Discord (text and native voice memos) and resolve Inbox cards with buttons. First Mate responds like a human teammate with no mechanical bot reactions."
      action={status && <div className="flex items-center gap-2">
        {badge && <Badge tone={badge.tone}><StatusDot tone={badge.tone} /> {badge.label}</Badge>}
        {status.configured && <Button size="xs" disabled={busy} onClick={() => void run(() => api.reconnectDiscord(), "Reconnecting Discord bridge...")}><RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} /> Reconnect</Button>}
      </div>}
    >
      {!status ? <SettingRow label="Loading Discord settings..."><span /></SettingRow> : <>
        <SettingRow
          label="Bridge status"
          description={status.botUser ? `Signed in as @${status.botUser.username} (${status.botUser.id})` : status.configured ? "Bot token saved in Fleet's secret store." : "Paste a Discord bot token below to connect."}
        >
          <div className="flex items-center gap-2">
            {status.inviteUrl && <a href={status.inviteUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]">Invite bot <ExternalLink className="h-3 w-3" /></a>}
            <Button
              size="xs"
              variant={status.enabled ? undefined : "primary"}
              disabled={busy || !status.configured}
              onClick={() => void patchConfig({ enabled: !status.enabled }, status.enabled ? "Discord bridge disabled." : "Discord bridge enabled.")}
            >
              {status.enabled ? "Disable" : "Enable"}
            </Button>
          </div>
        </SettingRow>

        {status.lastError && <SettingRow label="Connection error" description={status.lastError}><Badge tone="danger">Action needed</Badge></SettingRow>}

        <SettingRow
          label="Bot token"
          description={status.configured ? "Saved write-only in Fleet's secret store and scrubbed from agent output. Enable Message Content Intent in the Discord Developer Portal." : "Create a bot in the Discord Developer Portal, enable Message Content Intent, and paste its token here."}
          vertical
        >
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (!token.trim()) return;
              void run(async () => { const res = await api.setDiscordToken(token.trim()); setToken(""); return res; }, "Saved Discord bot token.");
            }}
          >
            <Input
              className="min-w-44 flex-1 font-mono text-[12px]"
              type="password"
              aria-label="Discord bot token"
              autoComplete="off"
              placeholder={status.configured ? "Replacement bot token" : "Paste bot token"}
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
            <Button type="submit" variant="primary" disabled={busy || !token.trim()}>Save token</Button>
            {status.configured && <Button type="button" variant="ghost" disabled={busy} onClick={() => void run(() => api.setDiscordToken(""), "Removed Discord bot token.")}>Remove token</Button>}
          </form>
        </SettingRow>

        <SettingRow
          label="Captain Discord User ID"
          description="Strictly captain-only access. Fleet ignores messages and button clicks from all other Discord users everywhere."
        >
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void patchConfig({ captainUserId: captainId.trim() }, "Saved Captain Discord User ID.");
            }}
          >
            <Input
              aria-label="Captain Discord User ID"
              className="w-48 font-mono text-[12px]"
              placeholder="18-digit user ID"
              value={captainId}
              onChange={(e) => setCaptainId(e.target.value)}
            />
            <Button type="submit" size="xs" disabled={busy || captainId.trim() === status.config.captainUserId}>Save</Button>
          </form>
        </SettingRow>
      </>}
    </SettingSection>

    {status && <SettingSection title="Routing & Inbox" description="Configure how server channels trigger First Mate and where Inbox decision cards appear in Discord.">
      <SettingRow label="Default server channel mode" description="Direct Messages always trigger First Mate. Override individual channels below or via /fleet mode.">
        <Select
          aria-label="Default server channel mode"
          disabled={busy}
          value={status.config.defaultMode}
          onChange={(e) => void patchConfig({ defaultMode: e.target.value as DiscordChannelMode }, "Updated default server mode.")}
        >
          <option value="mention">@mention or reply (default)</option>
          <option value="always">Always listen</option>
          <option value="off">Off</option>
        </Select>
      </SettingRow>

      <SettingRow label="Inbox decision cards" description="Where Fleet mirrors Inbox cards with interactive Discord buttons and selects.">
        <Select
          aria-label="Inbox decision cards"
          disabled={busy}
          value={status.config.inboxTarget}
          onChange={(e) => void patchConfig({ inboxTarget: e.target.value as DiscordInboxTarget }, "Updated Inbox target.")}
        >
          <option value="dm">Captain DM</option>
          <option value="channel">Dedicated channel</option>
          <option value="off">Off</option>
        </Select>
      </SettingRow>

      {status.config.inboxTarget === "channel" && <SettingRow label="Inbox channel" description="Choose a channel from a connected server or enter a channel ID." vertical>
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void patchConfig({ inboxChannelId: inboxChannelId.trim() }, "Saved Inbox channel.");
          }}
        >
          {allChannels.length > 0 && <Select
            aria-label="Select Inbox channel"
            className="min-w-44"
            value={allChannels.some((c) => c.id === inboxChannelId) ? inboxChannelId : ""}
            onChange={(e) => {
              const id = e.target.value;
              setInboxChannelId(id);
              if (id) void patchConfig({ inboxChannelId: id }, "Saved Inbox channel.");
            }}
          >
            <option value="">Choose channel...</option>
            {allChannels.map((c) => <option key={c.id} value={c.id}>#{c.name} ({c.guildName})</option>)}
          </Select>}
          <Input
            aria-label="Inbox channel ID"
            className="min-w-44 flex-1 font-mono text-[12px]"
            placeholder="Channel ID"
            value={inboxChannelId}
            onChange={(e) => setInboxChannelId(e.target.value)}
          />
          <Button type="submit" size="xs" disabled={busy || inboxChannelId.trim() === status.config.inboxChannelId}>Save</Button>
        </form>
      </SettingRow>}

      <SettingRow label="Sync with Fleet Web UI" description="Control which non-Discord First Mate messages also appear in Discord.">
        <Select
          aria-label="Sync with Fleet Web UI"
          disabled={busy}
          value={status.config.webMirror}
          onChange={(e) => void patchConfig({ webMirror: e.target.value as DiscordWebMirror }, "Updated Web UI sync mode.")}
        >
          <option value="proactive_only">Proactive updates & Inbox only (default)</option>
          <option value="discord_only">Discord-originated replies only</option>
          <option value="all">Mirror all Web UI chat</option>
        </Select>
      </SettingRow>

      <SettingRow label="Home channel (optional)" description="Optional channel for proactive First Mate updates. Defaults to Inbox channel or Captain DM.">
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void patchConfig({ homeChannelId: homeChannelId.trim() }, "Saved home channel.");
          }}
        >
          <Input
            aria-label="Home channel ID"
            className="w-48 font-mono text-[12px]"
            placeholder="Optional channel ID"
            value={homeChannelId}
            onChange={(e) => setHomeChannelId(e.target.value)}
          />
          <Button type="submit" size="xs" disabled={busy || homeChannelId.trim() === status.config.homeChannelId}>Save</Button>
        </form>
      </SettingRow>

      <SettingRow label="Channel context window" description="Recent messages read from a server channel when First Mate is triggered (0-100).">
        <form
          className="flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const n = Number(contextCount);
            if (!Number.isInteger(n) || n < 0 || n > 100) { setError("Enter a whole number between 0 and 100."); return; }
            void patchConfig({ contextMessages: n }, "Saved context window.");
          }}
        >
          <Input
            aria-label="Channel context window"
            type="number"
            min={0}
            max={100}
            className="w-24 font-mono text-[12px]"
            value={contextCount}
            onChange={(e) => setContextCount(e.target.value)}
          />
          <Button type="submit" size="xs" disabled={busy || Number(contextCount) === status.config.contextMessages}>Save</Button>
        </form>
      </SettingRow>
    </SettingSection>}

    {status && <SettingSection title="Channel overrides" description="Override the trigger mode for specific channels. You can also run /fleet mode directly inside any Discord channel.">
      {allChannels.map((ch) => {
        const current = overrides[ch.id]?.mode ?? "";
        return <SettingRow key={ch.id} label={`#${ch.name}`} description={`${ch.guildName} · ${ch.id}`}>
          <Select
            aria-label={`Mode for #${ch.name}`}
            disabled={busy}
            value={current}
            onChange={(e) => {
              const nextChannels = { ...overrides };
              const val = e.target.value as DiscordChannelMode | "";
              if (!val) delete nextChannels[ch.id];
              else nextChannels[ch.id] = { ...nextChannels[ch.id], mode: val };
              void patchConfig({ channels: nextChannels }, `Updated #${ch.name}.`);
            }}
          >
            <option value="">Default ({status.config.defaultMode})</option>
            <option value="mention">@mention or reply</option>
            <option value="always">Always listen</option>
            <option value="off">Off</option>
          </Select>
        </SettingRow>;
      })}

      {Object.entries(overrides)
        .filter(([id]) => !allChannels.some((ch) => ch.id === id))
        .map(([id, override]) => <SettingRow key={id} label={id} description={`Override: ${override.mode}${override.contextMessages !== undefined ? ` · context ${override.contextMessages}` : ""}`}>
          <Button
            variant="ghost"
            size="xs"
            disabled={busy}
            aria-label={`Remove channel override ${id}`}
            onClick={() => {
              const nextChannels = { ...overrides };
              delete nextChannels[id];
              void patchConfig({ channels: nextChannels }, `Removed override for ${id}.`);
            }}
          >
            <Trash2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          </Button>
        </SettingRow>)}

      <div className="px-4 py-3">
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const id = manualChannelId.trim();
            if (!id) return;
            const nextChannels = { ...overrides, [id]: { ...overrides[id], mode: manualMode } };
            void patchConfig({ channels: nextChannels }, `Saved override for ${id}.`).then((ok) => { if (ok) setManualChannelId(""); });
          }}
        >
          <Input
            aria-label="Channel ID override"
            className="min-w-44 flex-1 font-mono text-[12px]"
            placeholder="Add channel ID override..."
            value={manualChannelId}
            onChange={(e) => setManualChannelId(e.target.value)}
          />
          <Select aria-label="Channel override mode" value={manualMode} onChange={(e) => setManualMode(e.target.value as DiscordChannelMode)}>
            <option value="always">Always listen</option>
            <option value="mention">@mention or reply</option>
            <option value="off">Off</option>
          </Select>
          <Button type="submit" size="xs" disabled={busy || !manualChannelId.trim()}>Add override</Button>
        </form>
      </div>
    </SettingSection>}
  </div>;
}
