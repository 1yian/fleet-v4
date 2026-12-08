# Apple Design re-review: Fleet web

**Result: hold accessibility sign-off.** The desktop-style web shell has clearer hierarchy, focused overlays and quieter decisions than the baseline. The [fifth host run](host-shots-run-5.log) completed at `ee6192f` (8/8, zero page errors), including the UI patch at `b87688d` and keyboard-outline follow-up at `28b3de7`. The numbered ledger distinguishes refreshed from carried-forward images. Separate [keyboard-focus captures](#keyboard-focus-evidence) show the wrapped fields focused, which the scripted tour does not. This is a browser UI reviewed against Apple's desktop conventions, not a claim of native macOS or WCAG conformance.

References are the local Apple Design Skill at `f3379ac`; filenames below are under `references/hig/` unless noted. `cross-platform.md` → **Conventions to check** guides the translations: site navigation instead of an app menu bar, browser viewport instead of a native window, CSS media preferences instead of AppKit appearance. Use the web's native controls and browser zoom; do not simulate system chrome.

## Eight principles

| Principle (`design-principles.md`) | Re-review |
| --- | --- |
| Purpose | Home presents the Mate and composer, Inbox the next decision, and a card its work and verification. Empty Home offers a next action. |
| Agency | Compare recommendation and consequences before choosing; Snoozed signals a reversible defer. Destructive or immediate actions still need explicit policy review. |
| Responsibility | Trace is labeled read-only; failed review has words, severity, and evidence rows; project config separates secret names from values. Verify & Land and cancellation deserve clear impact feedback. |
| Familiarity | Sidebar, settings list, native select, marked search and keyboard shortcut suit desktop web. Use standard focus and dismissal behavior before adding new shortcuts. |
| Flexibility | Drawer preserves navigation on phones, both themes render in sampled flows, command palette provides a second route. Zoom and assistive technology coverage are incomplete. |
| Simplicity | Removed decorative emphasis from decisions and flattened review findings so users can scan the recommendation or verdict first. |
| Craft | Shared tokens separate text, surfaces and status. Muted history was too faint and tight targets needed another pass; see measured evidence below. |
| Delight | “Captain” and “First Mate” make the voice recognizable. Use short, useful transitions, not continuous effects to manufacture energy. |

## Findings: what / why / fix

Counts by highest severity: **4 Critical, 2 High, 3 Medium**. Four Critical items have fixes in source but remain open for the stated validation. High policy items are for the captain, not implemented. Medium describes a mix of fixed craft and open feedback/prose checks.

| Severity | What | Why (reference and heading) | Fix / status |
| --- | --- | --- | --- |
| Critical | Closed sidebar and latest timestamp dimmed readable text; light prose links lost contrast on hover. | `accessibility.md` → Vision; `color.md` → Best practices. | Replace row/timestamp opacity with fully opaque text; preserve link color on hover, vary underline thickness. Use semantic tone colors for generated metrics. Recheck composited states. |
| Critical | Drawer and palette previously leaked focus; some forms relied on placeholders and trash icons had no name. Invisible jump button could take focus. | `accessibility.md` → Mobility; `modality.md` → Best practices; `text-fields.md` → Best practices. | Earlier modal dialogs trap and return focus. Current patch names reply/search and destructive controls, gives Machines and Lanes visible labels, and removes the invisible button from tabbing. Review follow-up puts the keyboard ring on the composer and both reply forms rather than also outlining the nested fields. The standalone palette search and Settings inputs keep their own ring. A local CSS fixture verified one outline for the Send button. A second check on the built app verified one outline on each keyboard-focused field in both themes. Walk tab order including Settings child forms and perform VoiceOver checks; not every field is verified. |
| Critical | Mobile chat/drawer main actions were larger than other frequent targets; too little evidence at zoom or with long content. | `accessibility.md` → Mobility and Vision; `typography.md` → Ensuring legibility; `layout.md` → Best practices. | Increase phone card rows and composer action to 44 CSS px minimum height; wrap changed settings groups. Earlier pass increased top-bar/drawer and decision targets, wraps card headers and commands. Check the rest of the targets, 320 px reflow and 200% zoom; do not equate a 390 px screenshot with a pass. |
| Critical | Loading effects ran indefinitely and the composer fade remained translucent. | `motion.md` → Best practices; `accessibility.md` → Vision. | Cap pulse/shimmer/stream dot at under 5 s with static equivalents; retain reduced-motion overrides and honor reduced transparency on supporting browsers. Verify busy/loading remains legible with preferences enabled. |
| High | A new browser profile opens in dark regardless of system appearance. | `dark-mode.md` → Best practices; `designing-for-macos.md` → Best practices. | Keep manual choices intact for now. Captain: system-first or deliberate dark-first? |
| High | Card Cancel and settings Remove actions need a clear product policy on impact, confirmation and undo; the main screenshots do not show recovery. | `alerts.md` → Best practices; `undo-and-redo.md` → Best practices. | Captain to decide which actions require confirmation, offer recovery, or can stay direct; do not add confirmations by default. |
| Medium | Decision surface, flattened verdict and machine discovery icon competed with actual content before the audit. | `design-principles.md` → Simplicity/Craft; `icons.md` → Best practices. | Parallel recommendation/consequences and list findings, then replace Scan sparkle with Search. Run 4 shows the search icon and the revised layout in the captured views; verify the remaining mobile decision and verdict states. |
| Medium | Feedback is uneven: Project updated, failed verification and Snoozed are evident; not all async mutation failures are surfaced or announced. | `feedback.md` → Best practices; `loading.md` → Best practices. | Keep visible progress and empty state. On the next functional accessibility pass, exercise network failures on an isolated fixture, retain input on failure and make resulting notices perceivable without moving focus. |
| Medium | Older theme explanations were redundant, trace status was misleading when complete, and some diagnostics still read like raw fields (`warn`, `ready`, `redaction(s)`). | `writing.md` → Best practices. | Earlier pass shortened theme choices and limited read-only chrome to the trace; this pass uses “Unknown” for missing duration. Normalize diagnostic labels/plurals only at presentation boundaries; do not rewrite logs or model content. |

### Contrast and interaction evidence

Modelled sRGB relative luminance from CSS tokens, compositing the previous element opacity over the listed background. These are **normal-text samples**, not pixel measurements or whole-app results. AA for those samples is 4.5:1. Status colors also need verification in tinted, hovered and selected states.

| Pair | Background | Before → after |
| --- | --- | --- |
| Light closed row | light sidebar `#f9f9f9` | 2.90 → 5.71 |
| Dark closed row | dark sidebar `#000000` | 4.35 → 7.46 |
| Light latest timestamp | light canvas `#ffffff` | 3.45 → 6.01 |
| Dark latest timestamp | dark canvas `#0e0e0e` | 4.31 → 6.86 |
| Light prose link on hover | light canvas `#ffffff` | 4.19 → 6.29 |
| Dark prose link on hover | dark canvas `#0e0e0e` | 4.51 → 6.47 |

Earlier audit token samples: muted text on light elevated surface 2.94 → 5.46; on dark chat bubble 3.39 → 4.89. The calm chat aesthetic does not justify dim text. Similarly, prefer HIG's larger touch targets over matching the desktop's tighter row density. Both choices preserve the existing direction.

## Screenshot ledger

The run 5 review below is historical. For the exact reviewed images, use `git show 044eb67:e2e/screenshots/<filename>`. During the rebase, shared screenshot paths kept main's captures; audit-only images and the keyboard-focus crops still predate the rebase. Refresh host shots against the rebased worktree using the isolated fixture, not a running Fleet board.

Reviewed all **17 numbered tour captures** in `e2e/screenshots/`. The [run 5 images](host-shots-run-5.log), committed at `8b9b351`, cover `ee6192f` after the focus-outline follow-up. Thirteen PNGs changed relative to [run 4](host-shots-run-4.log). Four unchanged paths are marked by their last change: **R2** at `45a3cc4` (Inbox and General), **R4** at `ae2d300` (Projects and Machines). For before comparisons use `git show 7682d59:e2e/screenshots/<filename>` where applicable. The [baseline log](../audits-host-shots.log) and [earlier audit](../ui-audit-c97.md) explain why the baseline empty shot contains fixtures, why some transitional Settings captures are faded, and why older trace/light/mobile files are not paired before evidence. `06c`, `06d`, and `09b` have no numbered baseline counterpart. The [run 3 log](host-shots-run-3.log) and `git show 7570c2a:e2e/screenshots/<filename>` are the comparison point for `b87688d`.

| Capture | What the frame shows |
| --- | --- |
| [01 Empty Home](../../e2e/screenshots/01-empty-chat.png) | Actual empty workspace, setup link and unfocused composer; not evidence of the wrapper ring. |
| [02 Chat/activity](../../e2e/screenshots/02-chat-activity-and-ui.png) | Generated metrics, expanded thought summary, wake update and pinned composer. The decision is visible in Inbox. |
| [02b Worker trace](../../e2e/screenshots/02b-worker-trace.png) | Read-only/done trace without Idle, readable task text and collapsed tool/command groups; does not prove expanded diffs. |
| [02c Lane](../../e2e/screenshots/02c-lane-view.png) | Instructions, allowed projects, child lanes and no active cards; action clear of copy. |
| [02d Card/initiative](../../e2e/screenshots/02d-initiatives-and-deps.png) | Needs list, satisfied dependencies, normal card reply and timeline. |
| [03 Inbox](../../e2e/screenshots/03-inbox.png) · R2 | One decision, parallel recommendation/consequences, approve/decline/defer; Snoozed is visible as a view, not an open chooser. |
| [04 General](../../e2e/screenshots/04-settings-general.png) · R2 | Appearance, health and charter hierarchy; selected section and named controls. |
| [05 Projects](../../e2e/screenshots/05-settings-projects.png) · R4 | Project updated notice, focus outline on review rounds, field descriptions and the Search icon for Scan machine. |
| [06 Machines](../../e2e/screenshots/06-settings-machines.png) · R4 | Probe, connection and persistent SSH host and optional label fields. |
| [06b Lanes & Memory](../../e2e/screenshots/06b-settings-lanes.png) | Lane actions, scopes and a memory summary; New lane name and Memory rule labels persist. |
| [06c Project](../../e2e/screenshots/06c-project.png) | Read-only grouped settings, startup script disclosure, secret names and work states. |
| [06d Palette](../../e2e/screenshots/06d-command-palette.png) | Search shows one outline on the input; destinations sit above a scrim. The picture alone cannot prove focus containment. |
| [07 Models & Safety](../../e2e/screenshots/07-settings-models.png) | Runtime and account state shown as words with color; mixed-case raw diagnostics remain. |
| [08 Light Home](../../e2e/screenshots/08-light-mode.png) | Shared light tokens, overview, focus, composer and clearer historical rows and timestamp. |
| [09 Mobile](../../e2e/screenshots/09-mobile.png) | 390 × 844 CSS px: transcript wraps, secondary summaries truncate, and the larger composer action is visible. This frame is scrolled past the metrics and shows the composer unfocused. |
| [09b Mobile drawer](../../e2e/screenshots/09b-mobile-navigation.png) | Visible Close with focus, same hierarchy and dimmed background. Taller card rows show fewer items at once. |
| [10 Verdict](../../e2e/screenshots/10-review-verdict.png) | Failed verification and separate finding rows; severity is text plus color. |

Also inspected **13 unnumbered legacy captures**, comparison only: `card-status-glyphs` documents static shape-first state; `closed-sidebar-before`, `closed-sidebar-after`, `closed-sidebar-expanded` compare the old toggle, collapsed history and pager; `dependency-sidebar-before`, `dependency-sidebar-after`, `dependency-sidebar-hover` show the old ordering, rail and emphasis; `project-detail`, `project-sidebar-before`, `project-sidebar-after` chart project-first grouping; `worker-trace-before`, `worker-trace-after`, `worker-trace-after-expanded` compare raw tool steps with grouped and expanded detail. None represent the final app. The host run now exercises per-project history paging and reload, but the numeric tour still does not capture all control and content variants.

## Keyboard focus evidence

A separate local pass used the production web build from `8b9b351` (same app source as `ee6192f`), Chromium, a temporary Fleet home and synthetic cards on an ephemeral loopback port. Tab reached all four wrapped-field states below; the palette opened by keyboard shortcut. In dark and light, Chromium reported `:focus-visible` and one solid outline: on the wrapper for the three field types, on the input for palette search. No page errors were recorded. The draft was not sent. These dark-mode crops supplement the numbered host shots; they are not replacements or additional full tours.

- [Empty composer](keyboard-focus/composer-empty.png) and [mobile composer with a draft](keyboard-focus/composer-mobile-draft.png)
- [Card reply](keyboard-focus/card-reply.png) and [decision reply](keyboard-focus/decision-reply.png)
- [Standalone palette search](keyboard-focus/palette.png)

## Recheck before a PASS

1. Extend the isolated tour beyond run 5 and the focused checks above. Check the remaining Settings fields and sidebar actions by keyboard, then exercise expanded trace/diff, the open Snooze chooser, generated search, loading and failure states. The host `01` and `09` frames are unfocused; use the focused crops above for the composer comparison. Never capture against the live board.
2. At 320 and 390 CSS px and at 200% browser zoom, walk long card names, settings forms, decisions and code/table scrolling. Measure target rectangles, including row disclosures and icon actions; verify at least 44 CSS px for primary phone targets. Verify text resizing, visible focus with keyboard only, and modal focus entry/exit. Repeat in light and dark; emulate reduced motion and reduced transparency where supported.
3. With macOS VoiceOver and an iPhone/Safari or equivalent real device, test announcements for focus, drawer navigation, form labels, send/stop, generated results, loading and errors. Check named controls and landmarks outside the recorded tour; verify text and status contrast on actual state backgrounds. Record omissions instead of promoting assumptions to PASS.

See [captain decisions](captain-decisions.md) for items outside this patch. The [antislop gate](antislop.md) remains FAIL despite the green run 5; the remaining coverage and policy questions are separate.
