import { ChromeReplyError, type ChromeConnection, type TargetInfo } from "./cdp.ts";
import { TargetFilter, type TargetScope } from "./targets.ts";

const lockedMessage = "Captain is currently controlling the browser";
export const settlingMessage = "Previous browser commands are still settling";
const windowParams = (url: string) => ({ url, newWindow: true, background: true });
type Transport = { cdp: ChromeConnection; begin: () => (confirmed: boolean) => void };
type Bridge = { upstream: WebSocket; transport: Transport; filter?: TargetFilter; pending: string[]; requests: Map<string, { method: string; finish: (confirmed: boolean) => void }>; client?: Bun.ServerWebSocket<Bridge> };

export function startProxy(ensure: () => Promise<Transport>, busy: () => string | undefined, follow: (id: string) => void, scope?: TargetScope) {
  const prefix = `/flt_${crypto.randomUUID()}`;
  const connections = new Set<Bridge>();
  let http = 0, paused = false, stopped = false;
  let drain: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const denied = () => {
    if (stopped) return "Browser lease ended";
    return busy() || (paused ? lockedMessage : drain ? settlingMessage : undefined);
  };
  const active = () => http > 0 || [...connections].some(c => c.requests.size > 0);
  function settled(bridge?: Bridge) {
    if (bridge && !bridge.client) bridge.pending.length = 0;
    if (bridge && !bridge.client && !bridge.requests.size) {
      connections.delete(bridge);
      bridge.upstream.close();
    }
    if (!active()) { drain?.resolve(); drain = undefined; }
  }
  function pause() {
    paused = true;
    for (const bridge of connections) {
      bridge.client?.close(1008, "Browser control changed");
      bridge.client = undefined;
      settled(bridge);
    }
    return active() ? (drain ??= Promise.withResolvers<void>()).promise : Promise.resolve();
  }
  function forward(bridge: Bridge, text: string) {
    const { upstream, pending, requests, client } = bridge;
    if (!client || client.readyState !== WebSocket.OPEN) return;
    try {
      const command = JSON.parse(text);
      const { method, id, sessionId, params } = command;
      const key = JSON.stringify([sessionId ?? "", id]);
      if (typeof method !== "string" || !Number.isSafeInteger(id) || requests.has(key)) return client.close(1008);
      const message = denied() || (method === "Target.sendMessageToTarget" ? "Use flattened CDP sessions" : undefined)
        || (bridge.filter && !bridge.filter.allows(command) ? "Outside your browser lease" : undefined);
      if (message) {
        client.send(JSON.stringify({ id, sessionId, error: { code: -32000, message } }));
        return;
      }
      if (upstream.readyState === WebSocket.CONNECTING) { pending.push(text); return; }
      if (upstream.readyState !== WebSocket.OPEN) return client.close(1011);
      requests.set(key, { method, finish: bridge.transport.begin() });
      upstream.send(scope && method === "Target.createTarget" ? JSON.stringify({ ...command, params: windowParams(params?.url ?? "about:blank") }) : text);
      if ((method === "Target.attachToTarget" || method === "Target.activateTarget") && typeof params?.targetId === "string" && (!scope || scope.owns(params.targetId))) follow(params.targetId);
    } catch { client.close(1008); }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 0,
    async fetch(req, listener) {
      const { pathname: path, search } = new URL(req.url);
      const host = `127.0.0.1:${listener.port}`;
      if (req.headers.has("origin") || req.headers.get("host") !== host || !path.startsWith(`${prefix}/`)) return new Response(null, { status: 403 });
      const pathname = path.slice(prefix.length);
      const ws = /^\/devtools\/(browser|page)\/[\w-]+$/u.test(pathname) && req.headers.get("upgrade")?.toLowerCase() === "websocket";
      if (!ws && !/^\/json(?:\/(?:version|list|protocol|new|(?:close|activate)\/[\w-]+)?)?$/u.test(pathname)) return new Response(null, { status: 404 });
      const conflict = denied();
      if (conflict) return new Response(conflict, { status: 409 });
      const targetId = /^\/(?:devtools\/page|json\/(?:close|activate))\/([\w-]+)$/u.exec(pathname)?.[1];
      if (scope && targetId && !scope.owns(targetId)) return new Response("Outside your browser lease", { status: 403 });
      http++;
      let finish: ((confirmed: boolean) => void) | undefined;
      try {
        const transport = await ensure();
        const { base } = transport.cdp;
        const conflict = denied();
        if (conflict) return new Response(conflict, { status: 409 });
        if (ws) {
          const upstream = new WebSocket(base.replace(/^http:/u, "ws:") + pathname);
          const filter = scope && new TargetFilter(scope, !!targetId);
          if (listener.upgrade(req, { data: { upstream, transport, filter, pending: [], requests: new Map() } })) return;
          upstream.close();
          return new Response(null, { status: 400 });
        }
        let created: string | undefined;
        if (scope && pathname === "/json/new") {
          if (req.method !== "PUT") return new Response("Use PUT", { status: 405 });
          const url = decodeURIComponent(search.slice(1)) || "about:blank";
          finish = transport.begin();
          const result = await transport.cdp.send<{ targetId: string }>("Target.createTarget", windowParams(url));
          finish(true);
          finish = undefined;
          created = result.targetId;
          scope.created(created);
        }
        const mutates = !created && /^\/json\/(?:new|close|activate)/u.test(pathname);
        if (mutates) finish = transport.begin();
        const res = await fetch(base + (created ? "/json/list" : pathname + search), { method: created ? "GET" : req.method, signal: mutates ? undefined : AbortSignal.timeout(5_000) });
        let body = await res.text();
        finish?.(true);
        finish = undefined;
        if (res.ok && targetId && pathname.startsWith("/json/activate/")) follow(targetId);
        if (res.ok && pathname !== "/json/protocol" && !/^\/json\/(close|activate)\//u.test(pathname)) {
          let data = JSON.parse(body);
          if (scope && Array.isArray(data)) data = data.filter(target => scope.owns(target.id));
          if (created) data = data.find((target: { id: string }) => target.id === created);
          for (const target of Array.isArray(data) ? data : [data]) {
            if (typeof target.webSocketDebuggerUrl === "string") target.webSocketDebuggerUrl = `ws://${host}${prefix}${new URL(target.webSocketDebuggerUrl).pathname}`;
            delete target.devtoolsFrontendUrl;
          }
          body = JSON.stringify(data);
        }
        const ended = denied();
        if (ended) return new Response(ended, { status: 409 });
        return new Response(body, { status: res.status, headers: { "Content-Type": res.headers.get("content-type") ?? "application/json" } });
      } catch (error) {
        if (error instanceof ChromeReplyError) {
          finish?.(true);
          return new Response(error.message, { status: 502 });
        }
        finish?.(false);
        return new Response("Chrome unavailable", { status: 503 });
      }
      finally { http--; settled(); }
    },
    websocket: {
      data: {} as Bridge,
      idleTimeout: 0,
      open(client) {
        const bridge = client.data;
        const { upstream, pending, requests } = bridge;
        if (denied()) { upstream.close(); client.close(1008); return; }
        bridge.client = client;
        connections.add(bridge);
        upstream.onopen = () => { for (const msg of pending.splice(0)) forward(bridge, msg); };
        upstream.onmessage = ({ data }) => {
          let text = String(data);
          const message = JSON.parse(text);
          const { id, sessionId, result } = message;
          const key = JSON.stringify([sessionId ?? "", id]);
          const request = requests.get(key);
          const { filter } = bridge;
          if (filter && id === undefined && !filter.accepts(message)) return;
          if (request?.method === "Target.createTarget" && result?.targetId) scope?.created(result.targetId);
          if (filter && request?.method === "Target.getTargets" && result) {
            result.targetInfos = result.targetInfos.filter((t: TargetInfo) => filter.owns(t.targetId));
            text = JSON.stringify(message);
          }
          requests.delete(key);
          request?.finish(true);
          bridge.client?.send(text);
          settled(bridge);
        };
        upstream.onclose = () => {
          for (const request of requests.values()) request.finish(false);
          requests.clear();
          bridge.client?.close();
          bridge.client = undefined;
          settled(bridge);
        };
      },
      message(client, data) { forward(client.data, String(data)); },
      close(client) { client.data.client = undefined; settled(client.data); },
    },
  });
  server.unref();
  return {
    port: server.port!,
    env: { BU_CDP_URL: `http://127.0.0.1:${server.port}${prefix}`, BU_NAME: `fleet-${server.port}` },
    active, pause,
    get draining() { return drain?.promise; },
    reveal(id: string) {
      for (const bridge of connections) {
        const event = bridge.filter?.reveal(id);
        if (event) bridge.client?.send(JSON.stringify(event));
      }
    },
    resume() { paused = false; },
    stop() {
      stopped = true;
      const drained = pause();
      void server.stop(true);
      return drained;
    },
  };
}
