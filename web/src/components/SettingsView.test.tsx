import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FleetConfigSchema } from "../../../src/config/schema.ts";
import type { BootstrapPayload, SecretMeta } from "../types.ts";
import { SettingsView } from "./SettingsView.tsx";

function renderProjectSettings(projectId: string, secrets: Pick<SecretMeta, "scope" | "name">[]) {
  const data: BootstrapPayload = {
    triggers: [], cards: [], initiatives: [], inbox: [], snoozed: [], accounts: [], recentEvents: [],
    pulse: { working: 0, needsYou: 0, snoozed: 0, queued: 0, waiting: 0, done: 0 },
    jev: { jevStatus: "unconfigured", answered: 0, abstained: 0, failed: 0, fallbackCalls: 0, lastReason: null },
    sandbox: { platform: "fixture", tool: "none", available: false },
    scrubber: { totalRedactions: 0, registeredSecrets: 0 },
    config: FleetConfigSchema.parse({ repos: [
      { id: "fleet", name: "Fleet v4", path: "/fixture/fleet" },
      { id: "cleo", name: "Cleo", path: "/fixture/cleo" },
    ] }),
    diagnostics: {
      overallStatus: "healthy",
      server: { localHostId: "local", running: false, url: "", tailscaleUrl: null },
      setupProgress: { completed: 0, total: 0, steps: [] },
      issues: [], hosts: [], discoveredPeers: [], repos: [], checkedAt: 0,
    },
    secrets: secrets.map((s) => ({ ...s, masked: "MASK_PLACEHOLDER", updatedAt: 0 })),
  };
  return renderToStaticMarkup(<SettingsView data={data} initialTab="projects" projectId={projectId} theme="dark" charterRevision={0}
    onToggleTheme={() => {}} onOpenLane={() => {}} onRefresh={async () => {}} onAskFirstMate={() => {}} />);
}

const secrets = [
  { scope: "fleet", name: "BUILD_SETTING" },
  { scope: "global", name: "SHARED_SETTING" },
  { scope: "global", name: "E1__SHARED" },
  { scope: "cleo", name: "E1__FIRST" },
  { scope: "cleo", name: "E1__SECOND" },
  { scope: "cleo", name: "E2__THIRD" },
];

test("project Settings lists only selected-project and global secret names", () => {
  const markup = renderProjectSettings("fleet", secrets);
  expect(markup).toContain("BUILD_SETTING");
  expect(markup).toMatch(/>SHARED_SETTING<\/div><div[^>]*>Global<\/div>/);
  expect(markup).toContain("E1__SHARED");
  expect(markup).not.toMatch(/E1__FIRST|E1__SECOND|E2__THIRD|MASK_PLACEHOLDER/);
  expect(markup).toContain('<option value="fleet" selected="">fleet</option>');
});

test("project Settings shows an empty state when only another project has secrets", () => {
  const markup = renderProjectSettings("fleet", [{ scope: "cleo", name: "E1__FIRST" }]);
  expect(markup).toContain("No secrets for this project");
  expect(markup).not.toContain("E1__FIRST");
});

test("numbered secret names are grouped by scope and prefix, collapsed by default", () => {
  const markup = renderProjectSettings("cleo", secrets);
  expect(markup).not.toMatch(/BUILD_SETTING|MASK_PLACEHOLDER|<details[^>]*\bopen\b/);
  expect(markup).toContain("E1__ · 2 secrets</summary>");
  expect(markup).toContain("E1__ · 1 secret · Global</summary>");
  expect(markup).toContain("E2__ · 1 secret</summary>");
  expect(markup).toContain("E1__FIRST");
  expect(markup).toContain("E1__SECOND");
  expect(markup).toContain("E2__THIRD");
  expect(markup).toContain('<option value="cleo" selected="">cleo</option>');
});
