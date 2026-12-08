import { accountBase, bases } from "./accountStore.ts";
import type { ModelRouter } from "./modelRouter.ts";

interface Progress {
  id: string;
  state: "starting" | "authorize" | "code" | "done" | "failed";
  url?: string;
  userCode?: string;
}
/** Only browser-facing challenges cross the API. Never serialize provider events/errors. */
export class AccountSignIn {
  private current?: {
    view: Progress;
    controller: AbortController;
    answer?: (value: string) => void;
  };
  constructor(private router: ModelRouter) {}
  view(id: string) {
    return this.current?.view.id === id ? this.current.view : null;
  }
  cancel(id: string) {
    if (this.view(id)) {
      this.current?.controller.abort();
      this.current = undefined;
    }
  }
  submit(id: string, value: string) {
    if (!this.view(id) || !this.current?.answer)
      throw new Error("No pending prompt");
    this.current.answer(value);
    this.current.answer = undefined;
  }
  start(base: string, existing?: string) {
    if (
      !bases.some((b) => b === base) ||
      (existing && accountBase(existing) !== base)
    )
      throw new Error("Invalid provider");
    const oauth = this.router.models.getProvider(base)?.auth.oauth;
    if (!oauth) throw new Error("Provider unavailable");
    this.current?.controller.abort();
    const controller = new AbortController();
    const id = crypto.randomUUID();
    const flow: NonNullable<typeof this.current> = {
      view: { id, state: "starting" },
      controller,
    };
    this.current = flow;
    const timeout = setTimeout(() => controller.abort(), 15 * 60_000);
    timeout.unref();
    void oauth
      .login({
        signal: controller.signal,
        prompt: async (p) => {
          if (p.type === "select") {
            const method = base === "anthropic" ? "copy_code" : "device_code";
            if (p.options.some((o) => o.id === method)) return method;
          }
          if (
            base !== "anthropic" ||
            !["text", "manual_code", "secret"].includes(p.type)
          )
            throw new Error("Unsupported prompt");
          flow.view.state = "code";
          return new Promise<string>((resolve, reject) => {
            controller.signal.throwIfAborted();
            controller.signal.addEventListener(
              "abort",
              () => reject(new Error("Canceled")),
              { once: true },
            );
            flow.answer = resolve;
          });
        },
        notify: (e) => {
          if (e.type !== "device_code" && e.type !== "auth_url") return;
          const url = new URL(
            e.type === "device_code" ? e.verificationUri : e.url,
          );
          if (url.protocol !== "https:" || url.username || url.password)
            throw new Error("Invalid provider URL");
          // Defend against unexpected upstream query fields (including token fields).
          const allowed =
            e.type === "device_code"
              ? ["user_code", "userCode", "code"]
              : [
                  "client_id",
                  "response_type",
                  "scope",
                  "redirect_uri",
                  "code",
                  "code_challenge",
                  "code_challenge_method",
                  "state",
                ];
          const publicParams = new URLSearchParams();
          for (const key of allowed) {
            const value = url.searchParams.get(key);
            if (value !== null) publicParams.set(key, value);
          }
          url.search = publicParams.toString();
          url.hash = "";
          flow.view = {
            id,
            state: "authorize",
            url: url.href,
            ...(e.type === "device_code" ? { userCode: e.userCode } : {}),
          };
        },
      })
      .then((credential) => {
        controller.signal.throwIfAborted();
        if (existing && this.router.accounts.meta(existing).detached)
          throw new Error("Account disconnected");
        const target = existing ?? `${base}-${id}`;
        this.router.accounts.put(target, credential);
        this.router.didSignIn(target);
        flow.view = { id, state: "done" };
      })
      .catch(() => {
        flow.view = { id, state: "failed" };
      })
      .finally(() => clearTimeout(timeout));
    return { id };
  }
}
