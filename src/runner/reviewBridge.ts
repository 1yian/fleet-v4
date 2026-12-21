import { once } from "node:events";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import type { HostConfig } from "../config/schema.ts";
import type { ConfigStore } from "../config/store.ts";
import { reviewAgent } from "../harness/reviewAcp.ts";
import type { ModelRouter } from "../router/modelRouter.ts";
import { runOnHost } from "./hosts.ts";
import { forwardUnixSocket, resolveRemotePathExpr } from "./ssh.ts";

async function forward(host: HostConfig, local: string, signal: AbortSignal) {
  const prepare = `set -eu; dir=${resolveRemotePathExpr(host.fleetHome)}/review; mkdir -p -m 700 "$dir"; chmod 700 "$dir"; path="$dir/acp.sock"; if [ -S "$path" ]; then rm "$path"; fi; printf %s "$path"`;
  while (!signal.aborted) {
    const remote = await runOnHost(host, prepare, { signal });
    if (remote.ok && remote.stdout.startsWith("/") && !signal.aborted) {
      await forwardUnixSocket(host, remote.stdout, local, signal).catch(() => {});
    }
    if (signal.aborted) break;
    console.warn(`Fleet ACP forwarding to ${host.id} unavailable. Retrying in 15s.`);
    await delay(15_000, undefined, { signal }).catch(() => {});
  }
}

export async function startReviewBridge(store: ConfigStore, router: ModelRouter, scrub: (text: string) => string, signal: AbortSignal) {
  const { hosts, reviewAcpHosts } = store.get();
  const targets = hosts.filter((host) => host.enabled && reviewAcpHosts?.includes(host.id));
  if (!targets.length) return;
  const dir = join(store.fleetHome, "review"), path = join(dir, "acp.sock");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) unlinkSync(path);
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    const streams = Duplex.toWeb(socket);
    const conn = reviewAgent(router, scrub).connect(ndJsonStream(streams.writable, streams.readable as unknown as ReadableStream<Uint8Array>));
    socket.once("close", () => { sockets.delete(socket); conn.close(); });
    void conn.closed.finally(() => socket.destroy());
  });
  await once(server.listen(path), "listening");
  const forwarding = targets.filter((host) => host.sshTarget).map((host) => forward(host, path, signal));
  return async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([new Promise<void>((done) => server.close(() => done())), ...forwarding]);
  };
}
