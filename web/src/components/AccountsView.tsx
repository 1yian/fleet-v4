import { useEffect, useState } from "react";
import type { AccountStatus } from "../types.ts";
import { Badge, Button, SettingSection } from "./ui.tsx";

const providers = [
  ["openai-codex", "Codex", "ChatGPT"],
  ["xai", "Grok", "xAI"],
  ["anthropic", "Claude", "Anthropic"],
] as const;
interface Challenge {
  id: string;
  state: string;
  url?: string;
  userCode?: string;
}
async function request<T>(
  path = "",
  method = "GET",
  body?: unknown,
): Promise<T> {
  const r = await fetch(`/api/accounts${path}`, {
    method,
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error("Account request failed");
  return r.json();
}
export function AccountsView() {
  const [rows, setRows] = useState<AccountStatus[]>([]),
    [agy, setAgy] = useState<boolean | null>(null),
    [message, setMessage] = useState("Loading accounts…");
  const [flow, setFlow] = useState(""),
    [challenge, setChallenge] = useState<Challenge | null>(null),
    [code, setCode] = useState("");
  async function refresh() {
    const data = await request<{
      accounts: AccountStatus[];
      agy: boolean | null;
    }>();
    setRows(data.accounts);
    setAgy(data.agy);
  }
  useEffect(() => {
    void refresh()
      .then(() => setMessage(""))
      .catch(() => setMessage("Cannot load accounts."));
  }, []);
  useEffect(() => {
    if (!flow) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const c = await request<Challenge>(`/login/${flow}`);
        if (!active) return;
        if (["done", "failed"].includes(c.state)) {
          setFlow("");
          setChallenge(null);
          setMessage(
            c.state === "done"
              ? "Account connected."
              : "Sign-in did not complete. Try again.",
          );
          await refresh();
        } else {
          setChallenge(c);
          timer = setTimeout(poll, 1000);
        }
      } catch {
        if (active) {
          setFlow("");
          setChallenge(null);
          setMessage("Sign-in is no longer available.");
        }
      }
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
      void request(`/login/${flow}`, "DELETE").catch(() => {});
    };
  }, [flow]);
  async function login(provider: string, account?: string) {
    try {
      setCode("");
      const r = await request<{ id: string }>("/login", "POST", {
        provider,
        account,
      });
      setFlow(r.id);
      setMessage("Waiting for provider…");
    } catch {
      setMessage("Could not start sign-in.");
    }
  }
  async function change(id: string, body?: unknown) {
    try {
      await request(
        `/${encodeURIComponent(id)}`,
        body ? "PATCH" : "DELETE",
        body,
      );
      await refresh();
      setMessage("Account updated.");
    } catch {
      setMessage("Could not update account.");
    }
  }
  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-lg font-semibold">Accounts</h2>
        <p className="text-sm text-[var(--text-secondary)]">
          Manage the subscriptions Fleet can use. Preferences apply within a
          provider.
        </p>
      </div>
      {message && <p role="status">{message}</p>}
      {flow && (
        <SettingSection title="Finish sign-in">
          <div className="space-y-2 p-4">
            {challenge?.url && (
              <a
                className="underline"
                href={challenge.url}
                target="_blank"
                rel="noreferrer"
              >
                Open provider sign-in ↗
              </a>
            )}
            {challenge?.userCode && (
              <p>
                Enter this device code: <strong>{challenge.userCode}</strong>
              </p>
            )}
            {challenge?.state === "code" && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void request(`/login/${flow}`, "POST", { code })
                    .then(() => {
                      setCode("");
                      setMessage("Verifying code…");
                    })
                    .catch(() => setMessage("Cannot submit code."));
                }}
              >
                <label>
                  Paste provider code{" "}
                  <input
                    type="password"
                    autoComplete="off"
                    value={code}
                    onChange={(e) => setCode(e.target.value)}
                  />
                </label>
                <Button type="submit">Submit</Button>
              </form>
            )}
            <Button
              onClick={() => {
                setFlow("");
                setChallenge(null);
                setCode("");
                setMessage("Sign-in canceled.");
              }}
            >
              Cancel
            </Button>
          </div>
        </SettingSection>
      )}
      {providers.map(([base, title, brand]) => {
        const accounts = rows.filter(
          (a) => a.id === base || a.id.startsWith(`${base}-`),
        );
        return (
          <SettingSection key={base} title={title} description={brand}>
            <div className="space-y-3 p-4">
              {accounts.map((a) => (
                <div
                  className="border-b border-[var(--border-hairline)] pb-3"
                  key={a.id}
                >
                  <strong>{a.name}</strong>{" "}
                  <Badge tone={a.healthy ? "ok" : "warn"}>{a.status}</Badge>
                  {a.preferred ? " · Preferred" : ""}
                  <p className="text-xs text-[var(--text-muted)]">
                    {a.id} · {a.authType} · {a.requests} Fleet requests · Last
                    used:{" "}
                    {a.lastUsed
                      ? new Date(a.lastUsed).toLocaleString()
                      : "not recorded"}{" "}
                    · {a.allowance?.plan ?? "Plan not reported"}
                  </p>
                  {a.remainingPercent != null ? (
                    <label className="text-xs">
                      Reported allowance: {a.remainingPercent}% left{" "}
                      <meter min={0} max={100} value={a.remainingPercent} />
                    </label>
                  ) : (
                    <p className="text-xs text-[var(--text-muted)]">
                      Allowance not reported
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2 mt-2">
                    {a.authType === "oauth" && base !== "xai" && (
                      <Button
                        onClick={() =>
                          void request(
                            `/${encodeURIComponent(a.id)}/allowance`,
                            "POST",
                          )
                            .then(refresh)
                            .catch(() => setMessage("Allowance unavailable."))
                        }
                      >
                        Check allowance
                      </Button>
                    )}
                    <Button
                      onClick={() => {
                        const name = window
                          .prompt("Account name", a.name)
                          ?.trim();
                        if (name) void change(a.id, { name });
                      }}
                    >
                      Rename
                    </Button>
                    <Button
                      onClick={() =>
                        void change(a.id, { preferred: !a.preferred })
                      }
                    >
                      {a.preferred ? "Clear preference" : "Prefer"}
                    </Button>
                    <Button
                      onClick={() => void change(a.id, { paused: !a.paused })}
                    >
                      {a.paused ? "Resume" : "Pause"}
                    </Button>
                    <Button
                      disabled={!!flow}
                      onClick={() => void login(base, a.id)}
                    >
                      {a.status === "Needs sign-in"
                        ? "Sign in"
                        : "Sign in again"}
                    </Button>
                    <Button
                      onClick={() => {
                        if (
                          window.confirm(
                            "Disconnect this account from Fleet? Pi credentials are not removed.",
                          )
                        )
                          void change(a.id);
                      }}
                    >
                      Disconnect
                    </Button>
                  </div>
                </div>
              ))}
              {!accounts.length && (
                <p className="text-sm text-[var(--text-muted)]">
                  No {title} accounts connected.
                </p>
              )}
              <Button disabled={!!flow} onClick={() => void login(base)}>
                Sign in with {brand}
              </Button>
              {base === "anthropic" && (
                <p className="text-xs">
                  Using Pi? Add a named subscription with /subs add, then /login
                  using the Anthropic auth extension. Fleet links Pi accounts
                  and refreshes their tokens on use.
                </p>
              )}
            </div>
          </SettingSection>
        );
      })}
      <SettingSection
        title="Antigravity"
        description="One active account per computer"
      >
        <p className="p-4 text-sm">
          {agy === null
            ? "Client detection disabled. Set FLEET_ANTIGRAVITY=1 to check this host."
            : agy
              ? "agy detected. Sign in or switch accounts in the installed client."
              : "Install the agy client on this host and sign in there."}{" "}
          Fleet does not route Antigravity requests yet.
        </p>
      </SettingSection>
    </div>
  );
}
