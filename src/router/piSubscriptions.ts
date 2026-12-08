import { existsSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import type { Provider } from "@earendil-works/pi-ai/models";

/** Fleet embeds pi-ai, not Pi's TUI extension host. Use the same installed
 * transport factory as pi-anthropic-auth's registerProvider handler; the
 * extension itself delegates login/refresh to Pi's native Anthropic OAuth. */
export function piClaudeTransport(base: Provider, agentDir: string): Provider {
  const factory = join(
    agentDir,
    "npm/node_modules/@gotgenes/pi-anthropic-auth/src/oauth-transport.ts",
  );
  if (!existsSync(factory)) return base;
  const { createAnthropicOAuthStreamSimple } = createRequire(import.meta.url)(
    factory,
  ) as {
    createAnthropicOAuthStreamSimple(
      stream: Provider["streamSimple"],
    ): Provider["streamSimple"];
  };
  return {
    ...base,
    streamSimple: createAnthropicOAuthStreamSimple(base.streamSimple),
  };
}
