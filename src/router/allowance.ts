import type { Credential } from "@earendil-works/pi-ai";
import { z } from "zod";

const percent = z.number().min(0).max(100);
const window = z
  .object({ used_percent: percent, reset_at: z.number().optional() })
  .nullish();
const period = z
  .object({ utilization: percent, resets_at: z.string().nullable().optional() })
  .nullish();
const plans = z.enum([
  "free",
  "plus",
  "pro",
  "team",
  "business",
  "enterprise",
  "edu",
]);
export interface Allowance {
  remaining: number | null;
  resetAt: number | null;
  plan: string | null;
  checkedAt: number;
}
/** Read only explicit usage fields from fixed provider endpoints. Do not follow
 * redirects with auth headers, serialize upstream bodies, or infer plan from spend. */
export async function readAllowance(
  base: string,
  credential: Credential | undefined,
): Promise<Allowance> {
  if (
    credential?.type !== "oauth" ||
    credential.expires <= Date.now() ||
    !["anthropic", "openai-codex"].includes(base)
  )
    throw new Error("No supported subscription");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${credential.access}`,
    Accept: "application/json",
  };
  const claude = base === "anthropic";
  if (claude) headers["anthropic-beta"] = "oauth-2025-04-20";
  else if (typeof credential.accountId === "string")
    headers["chatgpt-account-id"] = credential.accountId;
  const opts = {
    headers,
    redirect: "error" as const,
    signal: AbortSignal.timeout(5000),
  };
  const res = await fetch(
    claude
      ? "https://api.anthropic.com/api/oauth/usage"
      : "https://chatgpt.com/backend-api/wham/usage",
    opts,
  );
  if (!res.ok) throw new Error("Provider allowance unavailable");
  const raw = await res.json();
  let plan: string | null = null;
  let windows: { used: number; reset: number }[];
  if (claude) {
    const data = z.object({ five_hour: period, seven_day: period }).parse(raw);
    windows = [data.five_hour, data.seven_day].flatMap((w) =>
      w ? [{ used: w.utilization, reset: Date.parse(w.resets_at ?? "") }] : [],
    );
    const profile = await fetch(
      "https://api.anthropic.com/api/oauth/profile",
      opts,
    )
      .then(async (r) => (r.ok ? await r.json() : null))
      .catch(() => null);
    if (profile?.account?.has_claude_max === true) plan = "Max";
    else if (profile?.account?.has_claude_pro === true) plan = "Pro";
  } else {
    const data = z
      .object({
        rate_limit: z.object({
          primary_window: window,
          secondary_window: window,
        }),
      })
      .parse(raw);
    plan = plans.safeParse(raw?.plan_type).data ?? null;
    windows = [
      data.rate_limit.primary_window,
      data.rate_limit.secondary_window,
    ].flatMap((w) =>
      w ? [{ used: w.used_percent, reset: (w.reset_at ?? 0) * 1000 }] : [],
    );
  }
  const limited = windows.sort(
    (a, b) => b.used - a.used || b.reset - a.reset,
  )[0];
  return {
    remaining: limited ? 100 - limited.used : null,
    resetAt:
      limited && Number.isFinite(limited.reset) && limited.reset > Date.now()
        ? limited.reset
        : null,
    plan,
    checkedAt: Date.now(),
  };
}
