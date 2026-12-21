import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import { FleetTuiApp } from "./app.tsx";
import type { TuiLaunchOptions } from "./types.ts";

export async function launchTui(opts: TuiLaunchOptions): Promise<void> {
  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    useMouse: true,
    enableMouseMovement: true,
    autoFocus: true,
  });

  const root = createRoot(renderer);

  await new Promise<void>((resolve) => {
    let done = false;
    const shutdown = () => {
      if (done) return;
      done = true;
      try {
        root.unmount();
      } catch {}
      try {
        renderer.destroy();
      } catch {}
      resolve();
    };

    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);

    root.render(
      <FleetTuiApp
        apiUrl={opts.apiUrl}
        webUrl={opts.webUrl}
        preview={opts.preview}
        initialView={opts.initialView}
        initialCardId={opts.initialCardId}
        onExit={shutdown}
      />,
    );
  });
}
