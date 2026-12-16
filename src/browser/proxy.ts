const lockedMessage = "Captain is currently controlling the browser";
const discovery = new Set(["Browser.getVersion", "Target.getTargets", "Target.getTargetInfo", "Target.setDiscoverTargets", "Target.getBrowserContexts", "Target.attachToTarget", "Target.detachFromTarget"]);
type Bridge = { upstream: WebSocket; pending: string[] };

export function startProxy(ensure: () => Promise<string>, locked: () => boolean, follow: (id: string) => void) {
  function forward(client: Bun.ServerWebSocket<Bridge>, text: string) {
    const { upstream, pending } = client.data;
    if (upstream.readyState === WebSocket.CONNECTING) { pending.push(text); return; }
    try {
      const { method, id, sessionId, params } = JSON.parse(text);
      if (typeof method !== "string") return client.close(1008);
      if (locked() && !discovery.has(method)) {
        client.send(JSON.stringify({ id, sessionId, error: { code: -32000, message: lockedMessage } }));
        return;
      }
      upstream.send(text);
      if (!locked() && (method === "Target.attachToTarget" || method === "Target.activateTarget") && typeof params?.targetId === "string") follow(params.targetId);
    } catch { client.close(1008); }
  }

  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req, listener) {
      const { pathname, search } = new URL(req.url);
      if (req.headers.has("origin") || req.headers.get("host") !== `127.0.0.1:${listener.port}`) return new Response(null, { status: 403 });
      try {
        if (/^\/devtools\/(browser|page)\/[\w-]+$/u.test(pathname) && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
          const upstream = new WebSocket((await ensure()).replace(/^http:/u, "ws:") + pathname);
          if (listener.upgrade(req, { data: { upstream, pending: [] } })) return;
          upstream.close();
          return new Response(null, { status: 400 });
        }
        if (!/^\/json(?:\/(?:version|list|protocol|new|(?:close|activate)\/[\w-]+)?)?$/u.test(pathname)) return new Response(null, { status: 404 });
        const base = await ensure();
        if (locked() && /^\/json\/(?:new|close|activate)/u.test(pathname)) return new Response(lockedMessage, { status: 409 });
        const res = await fetch(base + pathname + search, { method: req.method, signal: AbortSignal.timeout(5_000) });
        const body = (await res.text()).replaceAll(new URL(base).host, `127.0.0.1:${listener.port}`);
        return new Response(body, { status: res.status, headers: { "Content-Type": res.headers.get("content-type") ?? "application/json" } });
      } catch { return new Response("Chrome unavailable", { status: 503 }); }
    },
    websocket: {
      data: {} as Bridge,
      idleTimeout: 0,
      open(client) {
        const { upstream, pending } = client.data;
        upstream.onopen = () => { for (const msg of pending.splice(0)) forward(client, msg); };
        upstream.onmessage = ({ data }) => client.send(String(data));
        upstream.onclose = upstream.onerror = () => client.close();
      },
      message(client, data) { forward(client, String(data)); },
      close(client) { client.data.upstream.close(); },
    },
  });
  server.unref();
  return { env: { BU_CDP_URL: `http://127.0.0.1:${server.port}`, BU_NAME: `fleet-${server.port}` }, stop: () => server.stop(true) };
}
