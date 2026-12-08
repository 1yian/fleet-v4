# Fleet UI audit (c-97)

The host baseline is commit `7682d59`. Settings Projects, Machines, and Lanes were caught mid-transition, so their faded content is a capture artifact, not evidence of a theme bug. `01-empty-chat.png` was taken after fixtures arrived; the empty-state capture now precedes them. The old trace, light, and mobile shots predate the host run; they informed source review, not claims about the current rendered UI. See `docs/audits-host-shots.log` for the baseline cutoff.

| Surface | Finding | Change |
| --- | --- | --- |
| Home and Inbox (`01`–`03`) | Nested tinted panels and a decorative sparkle competed with the decision and its actions. | Recommendation and consequences are parallel text blocks; the action and decline styles use the theme tokens. Decision actions have 44 px minimum height on mobile. |
| Lane, project and Settings (`02c`, `04`–`07`) | Instructions actions could squish and wrap; theme copy described colors rather than helping with the choice. | Section headings and actions wrap independently. Theme choices speak for themselves; Settings exposes the current section to assistive technology. |
| Card and review (`02d`, `10`) | Small, nested review tiles buried the findings; mobile header actions crowded the title. | Findings are readable rows with semantic list markup. The card header can wrap, has a named Back action, and labels only the trace as read-only. |
| Worker trace (`02b`, older) | Long commands clipped on narrow screens and diff colors bypassed the light-theme palette. | Mobile commands wrap, diffs use semantic colors, and the transcript is a named keyboard-scrollable region. Completed traces no longer display an irrelevant “Idle” label. |
| Command palette and mobile navigation (`06d`, `09`, `09b`) | Overlays did not contain keyboard focus or restore it on dismissal. | Native modal dialogs, Escape and focus return, visible Close navigation, a labeled command search with announced selection, and scrolling to the selected result. Mobile uses the dynamic viewport and 44 px top controls. |
| Both themes (`08` is older) | Muted text and several light status colors had weak contrast; keyboard focus varied across controls. | Increased shared text and status contrast, added consistent focus outlines, and made collapsed forms inert. |

Review criteria: Apple HIG [Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility), [Layout](https://developer.apple.com/design/human-interface-guidelines/layout), and [Modality](https://developer.apple.com/design/human-interface-guidelines/modality). For example, the muted text token moved from 2.94:1 to 5.46:1 on the light elevated surface and from 3.39:1 to 4.89:1 on the dark message bubble (sRGB relative luminance). These are targeted fixes, not a conformance claim. Full VoiceOver and real-device checks remain open.

Local verification: typecheck, lint, 139 Bun tests, and production web build passed. An isolated Chrome fixture also passed closed-only project navigation, command selection with ArrowDown/Enter, dismissal and focus return with Escape, and mobile drawer navigation and target sizing. The full faux-worker screenshot tour still needs the host rerun.

## Host rerun

Host run 2 at `5ea3f43` refreshed `01`, `02`, `02c`, `02d`, `03`–`07` (including `06b`), and `10` before stopping in sidebar history. [`host-shots-run-2.log`](audits/host-shots-run-2.log) shows that both groups had reached the ten-card page. “Show older…” still exists; it belongs to the project list, not to the open card's initiative list. The tour now scopes paging by project and mate ID and still checks that the other project's page does not change.

The c-109 worktree passed typecheck, lint, 139 Bun tests, and the production web build. The isolated screenshot run stalled at browser startup, and a separate Chrome/CDP launch probe timed out after 10 seconds. The worker browser change (c-98) was not yet on `main` at the time of the probe.

From the card worktree, run `bun run build:web` and then `bun e2e/run-e2e.ts --shots` with the faux model fixture. Confirm the tour completes and refresh `02b` (worker trace), `06c` (project), `06d` (command palette), `08` (light), `09` (mobile), and `09b` (mobile drawer). That rerun completed at `c790298`; see [host run 3](audits/host-shots-run-3.log), the [follow-up host run 4](audits/host-shots-run-4.log), the [post-focus host run 5](audits/host-shots-run-5.log), the [Delivery Gate](audits/antislop.md), and the [Apple re-review and screenshot ledger](audits/apple-design.md) for the final-pass findings and remaining checks.
