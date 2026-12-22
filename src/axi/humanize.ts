import { isIPv4 } from "node:net";
import format from "../../prompts/humanizer/prompt_format.json";
import { refreshTailscaleStatus } from "../runner/hosts.ts";

export async function humanize(draft: string): Promise<string> {
  const status = await refreshTailscaleStatus();
  const host = [status?.Self, ...Object.values(status?.Peer ?? {})].find(peer => peer?.HostName?.toLowerCase() === "p620");
  const ip = host?.TailscaleIPs?.find(isIPv4);
  if (!ip) throw Error("Humanizer unavailable: p620 not found on Tailscale.");
  const response = await fetch(`http://${ip}:8193/completion`, {
    method: "POST", redirect: "error", proxy: false, timeout: false, signal: AbortSignal.timeout(900_000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt: `${format.instr}\n\n${draft.trim()}${format.sep}`,
      temperature: 1, top_p: 0.95, top_k: 0, min_p: 0, repeat_penalty: 1,
    }),
  }).catch(() => { throw Error("Humanizer unavailable. Check fleet-humanizer.service on p620 and retry."); });
  const split = "Draft or rewrite too long. Split at paragraph breaks and retry.";
  if (response.status === 400) throw Error(split);
  if (!response.ok) throw Error(`Humanizer failed (HTTP ${response.status}).`);
  const result = await response.json() as { content?: string; stop_type?: string; truncated?: boolean };
  if (result.truncated || result.stop_type === "limit") throw Error(split);
  if (result.stop_type !== "eos" || typeof result.content !== "string" || !result.content.trim()) throw Error("Humanizer returned no complete rewrite. Retry.");
  return result.content.trim();
}
