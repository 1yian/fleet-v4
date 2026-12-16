# Open Intelligent UI in Fleet

First Mate and lane mates use one OpenUI Lang library for streamed chat and card programs. Ordinary replies are `root = Col([Markdown("...")])`; old plain-text chat still renders as Markdown. Crewmate conversations and reports remain plain text and have no visual authoring commands.

To create a decision, save an OpenUI program (conventionally with an `.oui` extension; any readable file is accepted and validated) like this:

```text
root = Col([Title("Release region", "lg"), Markdown("Staging is ready to verify."), form])
$region = "staging"
form = Form([RadioGroup($region, ["staging", "production"], "Region", "pills"), Button("Confirm rollout", @ToAssistant("Confirm the rollout", {topic: "release"}))])
```

Run `fleet card create --title "Review release" --file release.oui --ask`. Use `CardEmbed("c-123")` in a mate reply to show the card's title, status and short description in chat. Click the preview or **Open** to see the full card in the same overlay used in Inbox. Revise the same card with `fleet card update c-123 --file release.oui`. For a plain card, `--body` or `--summary` is enough. Inbox, card detail, and chat embeds all read the same card program.

`@Set` and `@Reset` change local variables. `@ToAssistant` passes the explicit message, context and form values to the active mate in chat or to First Mate as a card decision. In the card header, turn on **Annotate** to attach numbered DOM pins or use **Expand** to go fullscreen. **Inspect** opens card detail. Completing a decision closes the overlay. A fullscreen decision from Inbox or card detail returns to First Mate; a card opened from chat returns to that chat. Plain chat replies have neither toggle. Fleet does not infer an action from a button's label.

Fleet adds `Video(src, caption?)`, `Diff(hunks, filename?)`, `CardEmbed(id)`, `SecretInput(scope, name, label?)`, and `SecretLink(scope, name, label?)`. Secrets entered into `SecretInput` go straight to Fleet's secret store, not to the model or OpenUI state. A card holds one `SecretInput`, and saving completes that card, and a reply without a save leaves the card open. `SecretLink` opens a saved HTTP(S) URL on click. Both work only inside a card the captain currently holds and only for the scope and name that card declares; chat replies never get vault access. Use real Fleet attachment URLs for recordings. `@CopyToClipboard` writes through the browser, and `@OpenUrl` opens only HTTP(S) URLs.

The shared catalog and functions come from `@openuidev/intelligent-ui-library`. The clipboard action, design tokens and shopping-list example come from [Open Intelligent UI](https://github.com/thesysdev/open-intelligent-ui/tree/068982d3135664386641faab7f2c31feebb1969f). Fleet uses its existing model router, not OpenUI Cloud, and does not include the demo image search or routing endpoints.

Run `FLEET_OPENUI_SHOTS=artifacts/openui bun e2e/open-intelligent-ui.ts` after building the web app to exercise the integration and capture desktop and phone screenshots in both themes.
