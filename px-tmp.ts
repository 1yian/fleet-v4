const origin = Bun.serve({ hostname:"127.0.0.1", port:0, fetch: req => Response.json({ host: req.headers.get("host"), origin: req.headers.get("origin"), url: req.url }) });
const proxy = Bun.serve({ hostname:"127.0.0.1", port:0, fetch: async req => { const at = new URL(req.url); return fetch(`http://127.0.0.1:${origin.port}${at.pathname}`, { method: req.method, headers: req.headers, body: req.method==="GET"?undefined:await req.arrayBuffer(), redirect:"manual" }); } });
const r = await fetch(`http://127.0.0.1:${proxy.port}/x`, { method:"POST", headers:{ origin:`http://127.0.0.1:${proxy.port}`, "content-type":"application/json" }, body:"{}" });
console.log(proxy.port, origin.port, await r.json());
