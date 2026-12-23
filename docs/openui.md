# Open Intelligent UI in Fleet

First Mate uses one OpenUI Lang library for streamed chat and card programs. Ordinary replies are `root = Col([Markdown("...")])`; old plain-text chat still renders as Markdown. OpenUI code blocks display code while syntax highlighting loads and remain readable if it fails to load. Crewmate conversations and reports remain plain text and have no visual authoring commands.

To create a decision, save an OpenUI program (conventionally with an `.oui` extension; any readable file is accepted and validated) like this:

```text
root = Col([Title("Release region", "lg"), Markdown("Staging is ready to verify."), form])
$region = "staging"
form = Form([RadioGroup($region, ["staging", "production"], "Region", "pills"), Button("Confirm rollout", @ToAssistant("Confirm the rollout", {topic: "release"}))])
```

Run `fleet card create --title "Review release" --file release.oui --ask` (or `fleet card ask <id>` for an existing card). Fleet automatically posts the live card inline in chat. To reference another card in a mate reply, use `CardEmbed("#123")` to show its title, status and short description in chat. `CardEmbed` accepts the same [card ID forms](../README.md#card-ids), including an integer literal such as `CardEmbed(123)`. Existing embeds still work. Revise the same card with `fleet card update 123 --file release.oui`. For a plain card, `--body` or `--summary` is enough.

The preview takes one short line from the summary, rendered OpenUI text, or card body, in that order. Updating the card revises the current preview in place. Asking again posts a new preview and keeps the earlier question in its original place. Older chat rows without a saved preview show the title rather than a later question. Status and **Open** always refer to the current card. Click the preview or **Open** to view the card in the same overlay used in Inbox. Captain-held cards open without a separate detail load; other chat embeds fetch the card when opened. Choose **Inspect** for card detail and history, including earlier plans and results even if the card has been reopened. If a refresh fails after the card has loaded, the last loaded version stays visible for inspection, with editing disabled until a refresh succeeds. Use **Try again** to retry the load or refresh. For [Browser takeover cards](../README.md#browser-delegation), skip the manual `CardEmbed`.

`@Set` and `@Reset` change local variables. `@ToAssistant` passes the explicit message, context and form values to the active mate in chat or to First Mate as a card decision. In the card header, turn on **Annotate** to attach numbered DOM pins. In Inbox, use the arrows or the left and right arrow keys to move between cards in the current tab. Plain chat replies have no annotation toggle. Fleet does not infer an action from a button's label.

Fleet adds `Video(src, caption?)`, `Diff(hunks, filename?)`, `CardEmbed(id)`, `SecretInput(scope, name, label?)`, and `SecretLink(scope, name, label?)`. Secrets entered into `SecretInput` go straight to Fleet's secret store, not to the model or OpenUI state. A card holds one `SecretInput`, and saving completes that card, and a reply without a save leaves the card open. `SecretLink` opens a saved HTTP(S) URL on click. Both work only inside a card the captain currently holds and only for the scope and name that card declares; chat replies never get vault access. Use real Fleet attachment URLs for recordings. `@CopyToClipboard` writes through the browser, and `@OpenUrl` opens only HTTP(S) URLs.

The shared catalog, design tokens, and functions come from `@openuidev/intelligent-ui-library`. The clipboard action and shopping-list example come from [Open Intelligent UI](https://github.com/thesysdev/open-intelligent-ui/tree/068982d3135664386641faab7f2c31feebb1969f). Fleet uses its existing model router, not OpenUI Cloud, and does not include the demo image search or routing endpoints.

Run `FLEET_OPENUI_SHOTS=artifacts/openui bun e2e/open-intelligent-ui.ts` after building the web app to exercise the integration and capture desktop and phone screenshots in both themes.

## Submitting and reviewing decisions

Completing a decision closes the overlay. When you submit from a card opened in chat, Fleet refreshes the card and chat and returns you to the bottom so you can see the latest messages. Sending annotated feedback from that overlay also returns you to the bottom.

In a card's own chat, the current OpenUI card or plain-text decision waiting on you appears as a compact preview. Click the preview or **Open** to see the full card without leaving the conversation. If you have pending annotation pins, click their count on the preview to inspect or remove them in the dialog.

If the app shows a pending OpenUI decision with form values (including defaults), sending text, attachments, or dictation from the chat composer opens the dialog for review instead of sending immediately. Dictated text is added to your draft, and your draft, attachments, and pins are available in the dialog. Check the form values and submit from there.

You can reopen a running or finished card from chat without submitting again. If the current question has a saved answer, the overlay shows **Already answered** and displays the submitted values. Form controls and timers are locked, and submit buttons are disabled. Media playback and standalone link and copy actions still work. The **Approved Plan** has its own preview in the transcript. Open it to review the original selections, even if the current question uses the same form.

If the web app is served through an origin Fleet does not recognize for card review, such as the default `bun run dev:web` proxy, the card still opens but shows **Saved answer unavailable** in place of the saved answer. Open the web app directly on the Fleet listener to review it.
