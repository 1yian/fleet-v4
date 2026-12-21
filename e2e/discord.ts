import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { chromium } from "playwright";
import { createFleetInstance } from "../src/cli.ts";
import { ConfigStore } from "../src/config/store.ts";
import { startFleetHttpServer } from "../src/server/http.ts";
import { createGitFixture } from "../test-support/gitFixture.ts";
import { installReviewFixture } from "../test-support/reviewFixture.ts";
import { findChromeBinary } from "./cdp.ts";
import { installFauxE2eProviders } from "./fauxModels.ts";

const BOT_ID = "100000000000000001";
const CAPTAIN_ID = "200000000000000002";
const STRANGER_ID = "300000000000000003";
const GUILD_ID = "400000000000000004";
const GENERAL_CH = "500000000000000005";
const INBOX_CH = "500000000000000006";
const DM_CH = "500000000000000007";
const BOT_TOKEN = `MT${crypto.randomUUID().replaceAll("-", "")}.fake.token123456`;
const GROQ_KEY = `gsk_${crypto.randomUUID().replaceAll("-", "")}`;

interface PostedMsg {
  id: string;
  channelId: string;
  content?: string;
  embeds?: Array<Record<string, unknown>>;
  components?: Array<Record<string, unknown>>;
  message_reference?: { message_id?: string };
}

interface RecordedReaction {
  channelId: string;
  messageId: string;
  emoji: string;
}

interface InteractionCallback {
  id: string;
  token: string;
  payload: Record<string, unknown>;
}

const posted: PostedMsg[] = [];
const edited: Array<{ channelId: string; messageId: string; payload: Record<string, unknown> }> = [];
const reactions: RecordedReaction[] = [];
const interactionCallbacks: InteractionCallback[] = [];
const registeredCommands: unknown[] = [];
const typingChannels: string[] = [];
let identifyIntents = 0;
let msgSeq = 900000000000000000n;
const nextId = () => String(++msgSeq);

const channelHistory = new Map<string, Array<Record<string, unknown>>>([
  [GENERAL_CH, [
    {
      id: "800000000000000001",
      channel_id: GENERAL_CH,
      guild_id: GUILD_ID,
      author: { id: STRANGER_ID, username: "teammate", global_name: "Alex" },
      content: "Hey team, staging database migration finished cleanly.",
      timestamp: "2026-01-01T12:00:00.000Z",
      attachments: [],
    },
  ]],
]);

let gatewaySocket: Bun.ServerWebSocket<unknown> | null = null;
let gatewaySeq = 0;
function dispatchGateway(t: string, d: unknown) {
  assert(gatewaySocket, "Gateway socket not connected");
  gatewaySocket.send(JSON.stringify({ op: 0, s: ++gatewaySeq, t, d }));
}

let groqTranscriptCalls = 0;
const groqServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/audio/transcriptions" && req.method === "POST") {
      assert.equal(req.headers.get("authorization"), `Bearer ${GROQ_KEY}`);
      const form = await req.formData();
      const file = form.get("file");
      assert(file instanceof File && file.size > 0, "Expected non-empty audio file");
      groqTranscriptCalls++;
      return Response.json({ text: "deploy the staging build please" });
    }
    return new Response("Not found", { status: 404 });
  },
});

let discordPort = 0;
const discordServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req, server) {
    const url = new URL(req.url);
    if (url.pathname === "/gateway") {
      if (server.upgrade(req)) return undefined;
      return new Response("Upgrade failed", { status: 400 });
    }
    if (url.pathname === "/cdn/voice-message.ogg") {
      return new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02, 0x01, 0x02]), {
        headers: { "Content-Type": "audio/ogg" },
      });
    }
    if (url.pathname === "/api/v10/gateway/bot") {
      assert.equal(req.headers.get("authorization"), `Bot ${BOT_TOKEN}`);
      return Response.json({ url: `ws://127.0.0.1:${discordPort}/gateway` });
    }
    const cmdMatch = /^\/api\/v10\/applications\/([^/]+)\/commands$/u.exec(url.pathname);
    if (cmdMatch && req.method === "PUT") {
      assert.equal(req.headers.get("authorization"), `Bot ${BOT_TOKEN}`);
      registeredCommands.push(await req.json());
      return Response.json([]);
    }
    if (url.pathname === "/api/v10/users/@me/channels" && req.method === "POST") {
      assert.equal(req.headers.get("authorization"), `Bot ${BOT_TOKEN}`);
      return Response.json({ id: DM_CH, type: 1 });
    }
    const typingMatch = /^\/api\/v10\/channels\/([^/]+)\/typing$/u.exec(url.pathname);
    if (typingMatch && req.method === "POST") {
      typingChannels.push(typingMatch[1]!);
      return new Response(null, { status: 204 });
    }
    const reactMatch = /^\/api\/v10\/channels\/([^/]+)\/messages\/([^/]+)\/reactions\/([^/]+)\/@me$/u.exec(url.pathname);
    if (reactMatch && req.method === "PUT") {
      assert.equal(req.headers.get("authorization"), `Bot ${BOT_TOKEN}`);
      reactions.push({
        channelId: reactMatch[1]!,
        messageId: reactMatch[2]!,
        emoji: decodeURIComponent(reactMatch[3]!),
      });
      return new Response(null, { status: 204 });
    }
    const editMatch = /^\/api\/v10\/channels\/([^/]+)\/messages\/([^/]+)$/u.exec(url.pathname);
    if (editMatch && req.method === "PATCH") {
      assert.equal(req.headers.get("authorization"), `Bot ${BOT_TOKEN}`);
      const payload = (await req.json()) as Record<string, unknown>;
      edited.push({ channelId: editMatch[1]!, messageId: editMatch[2]!, payload });
      return Response.json({ id: editMatch[2]!, channel_id: editMatch[1]!, ...payload });
    }
    const msgsMatch = /^\/api\/v10\/channels\/([^/]+)\/messages$/u.exec(url.pathname);
    if (msgsMatch && req.method === "GET") {
      assert.equal(req.headers.get("authorization"), `Bot ${BOT_TOKEN}`);
      const list = channelHistory.get(msgsMatch[1]!) ?? [];
      return Response.json([...list].reverse());
    }
    if (msgsMatch && req.method === "POST") {
      assert.equal(req.headers.get("authorization"), `Bot ${BOT_TOKEN}`);
      assert((req.headers.get("content-type") ?? "").includes("application/json"), "Outbound Discord messages must not upload local files via multipart");
      const payload = (await req.json()) as Record<string, unknown>;
      const id = nextId();
      const record: PostedMsg = {
        id,
        channelId: msgsMatch[1]!,
        content: typeof payload["content"] === "string" ? payload["content"] : undefined,
        embeds: Array.isArray(payload["embeds"]) ? (payload["embeds"] as Array<Record<string, unknown>>) : undefined,
        components: Array.isArray(payload["components"]) ? (payload["components"] as Array<Record<string, unknown>>) : undefined,
        message_reference: payload["message_reference"] as { message_id?: string } | undefined,
      };
      posted.push(record);
      return Response.json({ id, channel_id: msgsMatch[1]!, ...payload });
    }
    const interMatch = /^\/api\/v10\/interactions\/([^/]+)\/([^/]+)\/callback$/u.exec(url.pathname);
    if (interMatch && req.method === "POST") {
      const payload = (await req.json()) as Record<string, unknown>;
      interactionCallbacks.push({ id: interMatch[1]!, token: interMatch[2]!, payload });
      return new Response(null, { status: 204 });
    }
    return new Response(`Unhandled ${req.method} ${url.pathname}`, { status: 404 });
  },
  websocket: {
    open(ws) {
      gatewaySocket = ws;
      ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 60_000 } }));
    },
    message(ws, raw) {
      const msg = JSON.parse(String(raw)) as { op: number; d?: Record<string, unknown> };
      if (msg.op === 1) {
        ws.send(JSON.stringify({ op: 11 }));
      } else if (msg.op === 2) {
        assert.equal(msg.d?.["token"], BOT_TOKEN);
        identifyIntents = Number(msg.d?.["intents"] ?? 0);
        dispatchGateway("READY", {
          user: { id: BOT_ID, username: "FirstMateBot", bot: true },
          application: { id: BOT_ID },
          session_id: "sess-1",
          resume_gateway_url: `ws://127.0.0.1:${discordPort}/gateway`,
        });
        dispatchGateway("GUILD_CREATE", {
          id: GUILD_ID,
          name: "Captain HQ",
          channels: [
            { id: GENERAL_CH, type: 0, name: "general", guild_id: GUILD_ID },
            { id: INBOX_CH, type: 0, name: "fleet-inbox", guild_id: GUILD_ID },
          ],
        });
      }
    },
    close(ws) {
      if (gatewaySocket === ws) gatewaySocket = null;
    },
  },
});
discordPort = discordServer.port ?? 0;

async function waitFor<T>(fn: () => T | undefined | null | false, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

mkdirSync("artifacts", { recursive: true });
const git = createGitFixture(resolve("artifacts")), home = join(git.root, "fleet"), bin = join(git.root, "bin");
installReviewFixture(bin);
Object.assign(process.env, {
  HOME: git.root,
  REVIEW_HOME: git.root,
  PATH: `${bin}:${process.env.PATH}`,
  FLEET_GROQ_API_BASE: `http://127.0.0.1:${groqServer.port}`,
});
new ConfigStore(home).update({ piAuthPath: join(home, "auth.json"), piTiersPath: join(home, "tiers.json") });

const seenPrompts: string[] = [];
const runtime = await createFleetInstance({
  fleetHome: home,
  peerDiscovery: () => [],
  pollIntervalMs: 600_000,
  discordOptions: {
    apiBase: `http://127.0.0.1:${discordServer.port}/api/v10`,
    gatewayUrl: `ws://127.0.0.1:${discordServer.port}/gateway`,
  },
  beforeStart: (inst) => installFauxE2eProviders(inst.router.models, {
    scenario(text, round) {
      if (round === 0) seenPrompts.push(text);
      if (text.includes("hello from discord dm")) {
        return fauxAssistantMessage(`Hello captain from DM! Token check: ${BOT_TOKEN}`);
      }
      if (text.includes("what did alex say")) {
        const sawAlex = text.includes("staging database migration finished cleanly");
        return fauxAssistantMessage(sawAlex ? "Alex reported the staging migration finished cleanly." : "No context found.");
      }
      if (text.includes("sounds good thanks")) {
        const match = /channel=(\d+) message=(\d+)/u.exec(text);
        if (round === 0 && match) {
          return fauxAssistantMessage([
            fauxToolCall("bash", { command: `fleet discord react ${match[1]} ${match[2]} 👍` }),
          ], { stopReason: "toolUse" });
        }
        if (round === 1) {
          return fauxAssistantMessage([fauxToolCall("yield", {})], { stopReason: "toolUse" });
        }
        return fauxAssistantMessage("");
      }
      if (text.includes("deploy the staging build please")) {
        return fauxAssistantMessage("Copy that, deploying staging now.");
      }
      if (text.includes("web ui only question")) {
        return fauxAssistantMessage("Answered inside Fleet Web UI.");
      }
      if (text.includes("Captain message from card")) {
        return fauxAssistantMessage("Got your card decision.");
      }
      return fauxAssistantMessage("Acknowledged.");
    },
  }),
});

const server = startFleetHttpServer(runtime, { host: "127.0.0.1", port: 0 });
const base = `http://127.0.0.1:${server.port}`;

async function fleetApi<T>(path: string, method = "GET", body?: unknown, origin = base): Promise<{ status: number; data: T }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      Origin: origin,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: (await res.json()) as T };
}

try {
  const cross = await fleetApi("/api/discord/token", "POST", { token: BOT_TOKEN }, "https://evil.example");
  assert.equal(cross.status, 403, "Cross-origin token mutation must be rejected");

  const tokenRes = await fleetApi<{ configured: boolean }>("/api/discord/token", "POST", { token: BOT_TOKEN });
  assert.equal(tokenRes.status, 200);
  assert.equal(tokenRes.data.configured, true);
  assert(!readFileSync(runtime.configStore.configPath, "utf8").includes(BOT_TOKEN), "Bot token must not be written to fleet.yaml");

  const cfgRes = await fleetApi<{ connected: boolean; guilds: unknown[] }>("/api/discord", "PUT", {
    enabled: true,
    captainUserId: CAPTAIN_ID,
    defaultMode: "mention",
    inboxTarget: "dm",
  });
  assert.equal(cfgRes.status, 200);

  await waitFor(() => runtime.discord.status().connected && runtime.discord.status().guilds.length === 1, "gateway READY + GUILD_CREATE");
  assert((identifyIntents & (1 << 15)) !== 0, "Gateway identify must include MESSAGE_CONTENT intent");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(registeredCommands.length, 0, "Slash commands must not be registered");
  const statusAfterConnect = runtime.discord.status();
  assert(!JSON.stringify(statusAfterConnect).includes(BOT_TOKEN), "Bot token must never appear in status payload");
  assert(statusAfterConnect.inviteUrl, "Invite URL must be generated");
  const invitePerms = BigInt(new URL(statusAfterConnect.inviteUrl).searchParams.get("permissions") ?? "0");
  assert((invitePerms & (1n << 11n)) !== 0n, "Bot invite permissions must include SEND_MESSAGES (1 << 11)");

  const partialRes = await fleetApi<{ connected: boolean; config: { enabled: boolean; captainUserId: string; contextMessages: number } }>("/api/discord", "PUT", {
    contextMessages: 15,
  });
  assert.equal(partialRes.status, 200);
  assert.equal(partialRes.data.connected, true, "Single-field PUT /api/discord must not disconnect bridge");
  assert.equal(partialRes.data.config.enabled, true, "Single-field PUT /api/discord must preserve enabled");
  assert.equal(partialRes.data.config.captainUserId, CAPTAIN_ID, "Single-field PUT /api/discord must preserve captainUserId");
  assert.equal(partialRes.data.config.contextMessages, 15, "Single-field PUT /api/discord must apply patched field");

  const historyEq = await runtime.discord.execCli(["history", GENERAL_CH, "--limit=5"]);
  assert.equal(historyEq.ok, true, "execCli history should parse --limit=5 syntax");
  const historyMessages = historyEq.data?.["messages"];
  assert(Array.isArray(historyMessages) && historyMessages.length === 1);
  const sendRemoved = await runtime.discord.execCli(["send", GENERAL_CH, "--text", "nope"]);
  assert.equal(sendRemoved.ok, false, "fleet discord send must be removed");

  dispatchGateway("MESSAGE_CREATE", {
    id: "700000000000000001",
    channel_id: DM_CH,
    author: { id: STRANGER_ID, username: "stranger" },
    content: "hello from discord dm",
    timestamp: "2026-01-01T12:01:00.000Z",
    attachments: [],
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(posted.length, 0, "Non-captain DM must be ignored");

  dispatchGateway("MESSAGE_CREATE", {
    id: "700000000000000002",
    channel_id: DM_CH,
    author: { id: CAPTAIN_ID, username: "captain" },
    content: "hello from discord dm",
    timestamp: "2026-01-01T12:02:00.000Z",
    attachments: [],
  });
  const dmReply = await waitFor(() => posted.find((p) => p.channelId === DM_CH), "DM reply posted");
  assert(dmReply.content?.includes("Hello captain from DM!"), `Unexpected DM reply: ${dmReply.content}`);
  assert(!dmReply.content?.includes(BOT_TOKEN), "Bot token must be scrubbed from Discord replies");
  assert.equal(reactions.length, 0, "No mechanical reactions may be added");

  dispatchGateway("MESSAGE_CREATE", {
    id: "700000000000000003",
    channel_id: GENERAL_CH,
    guild_id: GUILD_ID,
    author: { id: CAPTAIN_ID, username: "captain" },
    content: "unmentioned chatter in mention-only channel",
    timestamp: "2026-01-01T12:03:00.000Z",
    attachments: [],
    mentions: [],
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(posted.filter((p) => p.channelId === GENERAL_CH).length, 0, "Unmentioned message in mention mode must be ignored");

  dispatchGateway("MESSAGE_CREATE", {
    id: "700000000000000004",
    channel_id: GENERAL_CH,
    guild_id: GUILD_ID,
    author: { id: CAPTAIN_ID, username: "captain" },
    content: `<@${BOT_ID}> what did alex say?`,
    timestamp: "2026-01-01T12:04:00.000Z",
    attachments: [],
    mentions: [{ id: BOT_ID, username: "FirstMateBot", bot: true }],
  });
  const mentionReply = await waitFor(() => posted.find((p) => p.channelId === GENERAL_CH), "Guild @mention reply");
  assert(mentionReply.content?.includes("Alex reported the staging migration finished cleanly."), `Context reply failed: ${mentionReply.content}`);
  assert.equal(mentionReply.message_reference?.message_id, "700000000000000004");
  const webMsg = runtime.getChatHistory("firstmate").find((m) => m.role === "user" && m.text.includes("what did alex say?"));
  assert(webMsg && !webMsg.text.includes("Recent Discord channel context"), "Web UI chat log should keep clean user text without context dump");

  const modeRes = await fleetApi("/api/discord", "PUT", { channels: { [GENERAL_CH]: { mode: "always" } } });
  assert.equal(modeRes.status, 200);
  assert.equal(runtime.configStore.get().discord.channels[GENERAL_CH]?.mode, "always");

  const postedBeforeSilent = posted.length;
  dispatchGateway("MESSAGE_CREATE", {
    id: "700000000000000005",
    channel_id: GENERAL_CH,
    guild_id: GUILD_ID,
    author: { id: CAPTAIN_ID, username: "captain" },
    content: "sounds good thanks",
    timestamp: "2026-01-01T12:05:00.000Z",
    attachments: [],
    mentions: [],
  });
  const llmReact = await waitFor(() => reactions.find((r) => r.messageId === "700000000000000005"), "LLM-controlled emoji reaction");
  assert.equal(llmReact.emoji, "👍");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(posted.length, postedBeforeSilent, "Silent yield turn must post zero text messages to Discord");
  const errorMsgs = runtime.getChatHistory("firstmate").filter((m) => m.role === "system" && m.text.includes("Mate reply not delivered"));
  assert.equal(errorMsgs.length, 0, "Silent Discord yield turn must not emit Mate reply not delivered error");

  runtime.secretStore.setGroqKey(GROQ_KEY);
  runtime.configStore.update({ voice: { ...runtime.configStore.get().voice, provider: "groq" } });
  dispatchGateway("MESSAGE_CREATE", {
    id: "700000000000000006",
    channel_id: DM_CH,
    author: { id: CAPTAIN_ID, username: "captain" },
    content: "",
    flags: 8192,
    timestamp: "2026-01-01T12:06:00.000Z",
    attachments: [{
      id: "att-voice-1",
      filename: "voice-message.ogg",
      content_type: "audio/ogg",
      size: 8,
      url: `http://127.0.0.1:${discordServer.port}/cdn/voice-message.ogg`,
      waveform: "AAAA",
      duration_secs: 2.1,
    }],
  });
  const voiceReply = await waitFor(() => posted.find((p) => p.channelId === DM_CH && p.content?.includes("deploying staging")), "Voice memo reply");
  assert.equal(groqTranscriptCalls, 1, "Voice memo must transcribe via Fleet voice pipeline");
  assert(voiceReply.content?.includes("deploying staging"));

  const inboxRes = await fleetApi("/api/discord", "PUT", { inboxTarget: "channel", inboxChannelId: INBOX_CH });
  assert.equal(inboxRes.status, 200);
  assert.equal(runtime.configStore.get().discord.inboxTarget, "channel");
  assert.equal(runtime.configStore.get().discord.inboxChannelId, INBOX_CH);

  const openui = `
$choice = "opt_a"
$notes = ""
root = Card([
  Title("Deploy Staging"),
  Markdown("Choose rollout strategy."),
  List([ListItem("Environment", "Staging cluster")]),
  RadioGroup($choice, [{value: "opt_a", label: "Canary 10%"}, {value: "opt_b", label: "Full rollout"}], "Strategy"),
  TextArea($notes, "Extra notes"),
  Video("/api/attachments/demo/walkthrough.mp4", "Demo walkthrough"),
  Row([
    Button("Approve rollout", @ToAssistant("Approve rollout"), "primary"),
    Button("Open Docs", @OpenUrl("https://example.com/docs"), "secondary")
  ])
])`;
  const created = runtime.cards.create({
    title: "Deploy staging release",
    body: "Rollout approval",
    mate: "firstmate",
    state: "held",
    holder: "captain",
    cardUi: { openui, summary: "Choose rollout strategy.", uiState: {} },
  });
  const cardPost = await waitFor(() => posted.find((p) => p.channelId === INBOX_CH && p.embeds?.length), "Inbox card posted to #fleet-inbox");
  const embedDesc = String(cardPost.embeds?.[0]?.["description"] ?? "");
  assert(embedDesc.includes("Video walkthrough - open in Fleet Web UI"), "Embed should note video Web UI link");
  assert(embedDesc.includes("Environment") && embedDesc.includes("Staging cluster"), "Embed should render ListItem title and description");
  const selectComp = (cardPost.components?.[0]?.["components"] as Array<Record<string, unknown>>)?.[0];
  const selectCustomId = String(selectComp?.["custom_id"] ?? "");
  assert(selectCustomId.startsWith(`fleet:sel:${created.id}:`), `Unexpected select custom_id: ${selectCustomId}`);
  const btnRow = (cardPost.components?.[1]?.["components"] as Array<Record<string, unknown>>);
  const approveCustomId = String(btnRow?.find((b) => b["label"] === "Approve rollout")?.["custom_id"] ?? "");
  assert(approveCustomId.startsWith(`fleet:btn:${created.id}:`), `Unexpected button custom_id: ${approveCustomId}`);
  assert(btnRow?.some((b) => b["style"] === 5 && b["label"] === "Open in Fleet"), "Open in Fleet link button required");
  assert(btnRow?.some((b) => b["style"] === 5 && b["label"] === "Open Docs" && b["url"] === "https://example.com/docs"), "OpenUrl button must render as Discord link button");

  dispatchGateway("INTERACTION_CREATE", {
    id: "600000000000000003",
    application_id: BOT_ID,
    type: 3,
    token: "tok-stranger-btn",
    guild_id: GUILD_ID,
    channel_id: INBOX_CH,
    member: { user: { id: STRANGER_ID, username: "stranger" } },
    data: { custom_id: approveCustomId, component_type: 2 },
  });
  const strangerCb = await waitFor(() => interactionCallbacks.find((c) => c.id === "600000000000000003"), "Stranger button rejected");
  assert.equal((strangerCb.payload["data"] as Record<string, unknown>)?.["flags"], 64);
  assert.equal(runtime.cards.get(created.id)?.holder, "captain", "Stranger click must not resolve card");

  dispatchGateway("INTERACTION_CREATE", {
    id: "600000000000000004",
    application_id: BOT_ID,
    type: 3,
    token: "tok-sel",
    guild_id: GUILD_ID,
    channel_id: INBOX_CH,
    member: { user: { id: CAPTAIN_ID, username: "captain" } },
    data: { custom_id: selectCustomId, component_type: 3, values: ["opt_b"] },
  });
  const selCb = await waitFor(() => interactionCallbacks.find((c) => c.id === "600000000000000004"), "Select menu callback");
  assert.equal(selCb.payload["type"], 7);
  assert.equal(runtime.cards.get(created.id)?.cardUi?.uiState?.["$choice"], "opt_b", "Select interaction must sync uiState to Fleet");

  dispatchGateway("INTERACTION_CREATE", {
    id: "600000000000000005",
    application_id: BOT_ID,
    type: 3,
    token: "tok-btn",
    guild_id: GUILD_ID,
    channel_id: INBOX_CH,
    member: { user: { id: CAPTAIN_ID, username: "captain" } },
    data: { custom_id: approveCustomId, component_type: 2 },
  });
  const btnCb = await waitFor(() => interactionCallbacks.find((c) => c.id === "600000000000000005"), "Approve button callback");
  assert.equal(btnCb.payload["type"], 7);
  const btnCbData = btnCb.payload["data"] as { embeds?: Array<Record<string, unknown>>; components?: Array<{ components?: Array<Record<string, unknown>> }> };
  assert.equal(btnCbData.embeds?.[0]?.["color"], 0x22c55e, "Submitted card interaction response must be green, not superseded gray");
  const btnCbLinks = (btnCbData.components ?? []).flatMap((r) => r.components ?? []);
  assert(btnCbLinks.some((b) => b["style"] === 5 && b["label"] === "Open Docs"), "Submitted card interaction response must keep OpenUrl link buttons");
  assert.equal(runtime.cards.get(created.id)?.holder, "firstmate", "Button click must resolve card to firstmate");

  const mateToken = runtime.mintAxiToken({ role: "mate", mateId: "firstmate" });
  const asked = await runtime.executeAxi(mateToken, ["card", "create", "--ask", "--title", "Second approval card", "--summary", "Confirm ship date"]);
  assert.equal(asked.exitCode, 0, asked.stdout);
  const card2 = runtime.cards.listInbox("active").find((card) => card.title === "Second approval card");
  assert(card2);
  const card2Post = await waitFor(() => posted.find((p) => p.channelId === INBOX_CH && p.id !== cardPost.id && p.embeds?.length), "Second Inbox card posted");
  runtime.cards.snooze(card2.id, Date.now() + 3_600_000, "Deferred 1 hour");
  await waitFor(() => edited.find((e) => e.messageId === card2Post.id && JSON.stringify(e.payload).includes("Unsnooze")), "Snooze edits Discord card");
  runtime.cards.unsnooze(card2.id);
  await waitFor(() => edited.filter((e) => e.messageId === card2Post.id).length >= 2, "Unsnooze restores Discord card");

  runtime.cards.updateCardUi(card2.id, { summary: "Confirm updated ship date" });
  const card2PostV2 = await waitFor(
    () => posted.find((p) => p.channelId === INBOX_CH && p.id !== cardPost.id && p.id !== card2Post.id && p.embeds?.length),
    "Superseded card posts newer prompt mirror",
  );
  const archivedEdit = await waitFor(
    () => edited.find((e) => e.messageId === card2Post.id && JSON.stringify(e.payload).includes("Superseded by newer prompt")),
    "Superseded older card mirror archived",
  );
  const archivedButtons = ((archivedEdit.payload["components"] as Array<{ components?: Array<Record<string, unknown>> }>) ?? [])
    .flatMap((row) => row.components ?? []);
  assert(archivedButtons.every((b) => b["style"] === 5), "Superseded card mirror must have no active decision buttons");

  dispatchGateway("MESSAGE_CREATE", {
    id: "700000000000000007",
    channel_id: INBOX_CH,
    guild_id: GUILD_ID,
    author: { id: CAPTAIN_ID, username: "captain" },
    content: "Ship on Friday morning",
    timestamp: "2026-01-01T12:08:00.000Z",
    attachments: [],
    message_reference: { message_id: card2PostV2.id, channel_id: INBOX_CH, guild_id: GUILD_ID },
  });
  await waitFor(() => runtime.cards.get(card2.id)?.holder === "firstmate", "Discord reply to mirrored card resolves card");
  await waitFor(() => posted.filter((p) => p.content?.includes("Got your card decision")).length >= 2, "Card 2 decision ack posted");

  assert.deepEqual(posted.filter((p) => p.channelId === INBOX_CH && p.content).map((p) => p.content), [
    "Got your card decision.", "Got your card decision.",
  ], "Inline Web card previews must not generate extra Discord messages alongside the interactive cards");
  const postedBeforeWeb = posted.length;
  await runtime.sendChatMessage("firstmate", "web ui only question", "followUp", undefined, "abcdef0123456789abcdef0123456789");
  const noClientRes = await fleetApi("/api/chats/firstmate/messages", "POST", { text: "web ui only question" });
  assert.equal(noClientRes.status, 200);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(posted.length, postedBeforeWeb, "proactive_only must not mirror Web UI chat replies (with or without clientId) to Discord");
  assert(!posted.some((p) => p.content?.includes("Answered inside Fleet Web UI")), "Web UI reply must never appear in Discord under proactive_only");

  const browser = await chromium.launch({ executablePath: findChromeBinary(), headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(`${base}/#card/${encodeURIComponent(created.id)}`, { waitUntil: "networkidle" });
    await page.getByText("Deploy staging release").first().waitFor({ timeout: 10_000 });
    await page.goto(base, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Discord", exact: true }).click();
    await page.getByText("Signed in as @FirstMateBot").waitFor({ timeout: 10_000 });
    await page.getByText("#general", { exact: true }).waitFor({ timeout: 10_000 });
    assert(!(await page.content()).includes(BOT_TOKEN), "Rendered Settings UI must never expose bot token");

    const captainInput = page.getByLabel("Captain Discord User ID");
    await captainInput.fill("999999999999999999");
    runtime.bus.publish("config.updated", { kind: "discord" });
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(await captainInput.inputValue(), "999999999999999999", "Background SSE refresh must not wipe unsaved form input");
    await captainInput.fill(CAPTAIN_ID);

    const ctxInput = page.getByLabel("Channel context window");
    await ctxInput.fill("");
    assert.equal(await ctxInput.locator("..").getByRole("button", { name: "Save" }).isDisabled(), true, "Empty context window input must disable Save");
    await ctxInput.fill("15");

    await page.screenshot({ path: "artifacts/discord-settings-desktop-dark.png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: "artifacts/discord-settings-mobile-dark.png" });
    await page.emulateMedia({ colorScheme: "light" });
    await page.getByRole("button", { name: "General", exact: true }).click();
    await page.getByRole("tab", { name: "Light" }).click();
    await page.getByRole("button", { name: "Discord", exact: true }).click();
    await page.getByText("Signed in as @FirstMateBot").waitFor({ timeout: 10_000 });
    await page.screenshot({ path: "artifacts/discord-settings-mobile-light.png" });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.screenshot({ path: "artifacts/discord-settings-desktop-light.png" });
    await page.getByRole("combobox", { name: "Mode for #general" }).click();
    await page.getByRole("option", { name: "Default (mention)" }).click();
    await page.getByText("Updated #general.").waitFor();
    assert.equal(runtime.configStore.get().discord.channels[GENERAL_CH], undefined);
    await page.getByRole("combobox", { name: "Inbox decision cards" }).click();
    await page.getByRole("option", { name: "Captain DM" }).click();
    await page.getByText("Updated Inbox target.").waitFor();
    assert.equal(runtime.configStore.get().discord.inboxTarget, "dm");
  } finally {
    await browser.close();
  }

  assert(typingChannels.includes(DM_CH) && typingChannels.includes(GENERAL_CH), "Typing indicator sent on direct DM/@mention turns");
  console.log("PASS: Discord bridge E2E verified (Gateway, captain-only, LLM-controlled react+yield, voice memo transcription, interactive Inbox buttons/selects/reply sync, proactive_only, Settings UI).");
} finally {
  server.stop();
  await runtime.stop();
  runtime.cards.close();
  discordServer.stop();
  groqServer.stop();
}
