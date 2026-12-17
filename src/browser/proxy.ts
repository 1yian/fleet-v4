const lockedMessage = "Captain is currently controlling the browser";
type Transport = { base: string; begin: () => (confirmed: boolean) => void };
type Bridge = { upstream: WebSocket; transport: Transport; pending: string[]; requests: Map<string, { method: string; finish: (confirmed: boolean) => void }>; client?: Bun.ServerWebSocket<Bridge> };

export function startProxy(ensure: () => Promise<Transport>, busy: () => string | undefined, follow: (id: string) => void, created?: (id: string) => void) {
  const prefix = `/flt_${crypto.randomUUID()}`;
  const connections = new Set<Bridge>();
  let http = 0, paused = false, stopped = false;
  let drain: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const denied = () => stopped ? "Browser lease ended" : busy() || (paused || drain ? lockedMessage : undefined);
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
      const { method, id, sessionId, params } = JSON.parse(text);
      const key = JSON.stringify([sessionId ?? "", id]);
      if (typeof method !== "string" || !Number.isSafeInteger(id) || requests.has(key)) return client.close(1008);
      const message = denied() || (method === "Target.sendMessageToTarget" ? "Use flattened CDP sessions" : undefined);
      if (message) {
        client.send(JSON.stringify({ id, sessionId, error: { code: -32000, message } }));
        return;
      }
      if (upstream.readyState === WebSocket.CONNECTING) { pending.push(text); return; }
      if (upstream.readyState !== WebSocket.OPEN) return client.close(1011);
      requests.set(key, { method, finish: bridge.transport.begin() });
      upstream.send(text);
      if ((method === "Target.attachToTarget" || method === "Target.activateTarget") && typeof params?.targetId === "string") follow(params.targetId);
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
      http++;
      let finish: ((confirmed: boolean) => void) | undefined;
      try {
        const transport = await ensure();
        const { base } = transport;
        const conflict = denied();
        if (conflict) return new Response(conflict, { status: 409 });
        if (ws) {
          const upstream = new WebSocket(base.replace(/^http:/u, "ws:") + pathname);
          if (listener.upgrade(req, { data: { upstream, transport, pending: [], requests: new Map() } })) return;
          upstream.close();
          return new Response(null, { status: 400 });
        }
        const mutates = /^\/json\/(?:new|close|activate)/u.test(pathname);
        if (mutates) finish = transport.begin();
        const res = await fetch(base + pathname + search, { method: req.method, signal: mutates ? undefined : AbortSignal.timeout(5_000) });
        let body = await res.text();
        finish?.(true);
        finish = undefined;
        if (created && pathname === "/json/new" && res.ok) created(JSON.parse(body).id);
        if (res.ok && pathname !== "/json/protocol" && !/^\/json\/(close|activate)\//u.test(pathname)) {
          const data = JSON.parse(body);
          for (const target of Array.isArray(data) ? data : [data]) {
            if (typeof target.webSocketDebuggerUrl === "string") target.webSocketDebuggerUrl = `ws://${host}${prefix}${new URL(target.webSocketDebuggerUrl).pathname}`;
            delete target.devtoolsFrontendUrl;
          }
          body = JSON.stringify(data);
        }
        const ended = denied();
        if (ended) return new Response(ended, { status: 409 });
        return new Response(body, { status: res.status, headers: { "Content-Type": res.headers.get("content-type") ?? "application/json" } });
      } catch {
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
          const text = String(data);
          const { id, sessionId, result } = JSON.parse(text);
          const key = JSON.stringify([sessionId ?? "", id]);
          const request = requests.get(key);
          if (request?.method === "Target.createTarget" && result?.targetId) created?.(result.targetId);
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
    resume() { paused = false; },
    stop() {
      stopped = true;
      const drained = pause();
      void server.stop(true);
      return drained;
    },
  };
}
