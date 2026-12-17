const lockedMessage = "Captain is currently controlling the browser";
const discovery = new Set(["Browser.getVersion", "Target.getTargets", "Target.getTargetInfo", "Target.setDiscoverTargets", "Target.getBrowserContexts", "Target.attachToTarget", "Target.detachFromTarget"]);
type Bridge = { upstream: WebSocket; pending: string[]; requests: Map<number, string> };

export function startProxy(ensure: () => Promise<string>, locked: () => boolean, follow: (id: string) => void, busy: () => string | undefined, created?: (id: string) => void) {
  const connections = new Set<Bridge>();
  let http = 0, stopped = false;
  const denied = () => stopped ? "Browser lease ended" : busy();
  function forward(client: Bun.ServerWebSocket<Bridge>, text: string) {
    const { upstream, pending, requests } = client.data;
    if (upstream.readyState === WebSocket.CONNECTING) { pending.push(text); return; }
    try {
      const { method, id, sessionId, params } = JSON.parse(text);
      if (typeof method !== "string") return client.close(1008);
      const message = denied() || (locked() && !discovery.has(method) ? lockedMessage : undefined);
      if (message) {
        client.send(JSON.stringify({ id, sessionId, error: { code: -32000, message } }));
        return;
      }
      requests.set(id, method);
      upstream.send(text);
      if (!locked() && (method === "Target.attachToTarget" || method === "Target.activateTarget") && typeof params?.targetId === "string") follow(params.targetId);
    } catch { client.close(1008); }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req, listener) {
      const { pathname, search } = new URL(req.url);
      if (req.headers.has("origin") || req.headers.get("host") !== `127.0.0.1:${listener.port}`) return new Response(null, { status: 403 });
      const ws = /^\/devtools\/(browser|page)\/[\w-]+$/u.test(pathname) && req.headers.get("upgrade")?.toLowerCase() === "websocket";
      if (!ws && !/^\/json(?:\/(?:version|list|protocol|new|(?:close|activate)\/[\w-]+)?)?$/u.test(pathname)) return new Response(null, { status: 404 });
      const conflict = denied();
      if (conflict) return new Response(conflict, { status: 409 });
      http++;
      try {
        const base = await ensure();
        if (stopped) return new Response(null, { status: 410 });
        if (ws) {
          const upstream = new WebSocket(base.replace(/^http:/u, "ws:") + pathname);
          if (listener.upgrade(req, { data: { upstream, pending: [], requests: new Map() } })) return;
          upstream.close();
          return new Response(null, { status: 400 });
        }
        if (locked() && /^\/json\/(?:new|close|activate)/u.test(pathname)) return new Response(lockedMessage, { status: 409 });
        const res = await fetch(base + pathname + search, { method: req.method, signal: AbortSignal.timeout(5_000) });
        const body = (await res.text()).replaceAll(new URL(base).host, `127.0.0.1:${listener.port}`);
        if (created && pathname === "/json/new" && res.ok) created(JSON.parse(body).id);
        return new Response(body, { status: res.status, headers: { "Content-Type": res.headers.get("content-type") ?? "application/json" } });
      } catch { return new Response("Chrome unavailable", { status: 503 }); }
      finally { http--; }
    },
    websocket: {
      data: {} as Bridge,
      idleTimeout: 0,
      open(client) {
        connections.add(client.data);
        const { upstream, pending, requests } = client.data;
        upstream.onopen = () => { for (const msg of pending.splice(0)) forward(client, msg); };
        upstream.onmessage = ({ data }) => {
          const text = String(data);
          const { id, result } = JSON.parse(text);
          if (requests.get(id) === "Target.createTarget" && result?.targetId) created?.(result.targetId);
          requests.delete(id);
          client.send(text);
        };
        upstream.onclose = upstream.onerror = () => client.close();
      },
      message(client, data) { forward(client, String(data)); },
      close(client) { connections.delete(client.data); client.data.upstream.close(); },
    },
  });
  server.unref();
  return {
    port: server.port,
    env: { BU_CDP_URL: `http://127.0.0.1:${server.port}`, BU_NAME: `fleet-${server.port}` },
    active: () => http > 0 || [...connections].some(c => c.requests.size > 0),
    stop() {
      stopped = true;
      for (const c of connections) c.upstream.close();
      return server.stop(true);
    },
  };
}
