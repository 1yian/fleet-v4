import { resolveApiUrl } from "./client.ts";

function parseFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

export async function runTui(args: readonly string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      [
        "Fleet Terminal UI (fleet tui) - OpenCode-styled keyboard & mouse cockpit",
        "",
        "Usage: fleet tui [options]",
        "  --url <http://...>        Fleet server API URL (defaults to $FLEET_API_URL or local daemon)",
        "  --web-url <http://...>    Base Web UI URL opened by 'o' hotkey (defaults to --url)",
        "  --preview                 Read-only safe preview mode (simulates chat send & Inbox submit)",
        "  --card <id>               Jump directly to a card (e.g. #454 or c-454)",
      ].join("\n"),
    );
    return;
  }

  const apiUrl = resolveApiUrl(parseFlag(args, "--url"));
  const webUrl = parseFlag(args, "--web-url");
  const preview = args.includes("--preview");
  const initialCardId = parseFlag(args, "--card");

  const { launchTui } = await import("./launch.tsx");
  await launchTui({ apiUrl, webUrl, preview, initialCardId });
}

if (import.meta.main) {
  await runTui(process.argv.slice(2));
}
