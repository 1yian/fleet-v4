import { createRoot } from "react-dom/client";
import { SettingsView } from "../web/src/components/SettingsView.tsx";
import type { BootstrapPayload } from "../web/src/types.ts";

// Screenshot-only entry point. Accounts loads its own data; no live bootstrap.
createRoot(document.getElementById("root")!).render(
  <SettingsView
    data={{} as BootstrapPayload}
    initialTab="accounts"
    theme="light"
    onRefresh={async () => {}}
    onToggleTheme={() => {}}
    onAskFirstMate={() => {}}
  />,
);
