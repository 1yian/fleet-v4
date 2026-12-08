# Antislop audit and Delivery Gate

**FAIL for delivery; ready for review, not approval.** First Mate's [host run 5](host-shots-run-5.log) passed all 8 suites and the complete scripted tour with zero page errors at `ee6192f`, including the wrapped-field focus change at `28b3de7`. It is not a click-through of every control. Typecheck, lint, 139 Bun tests and production web build passed locally for the focus follow-up. A separate isolated Chromium check on the built app verified keyboard focus on the composer, card reply, decision reply and palette in both themes. The audit uses **after** mode, the core Delivery Gate at reference revision `aff9f88`, and [Fleet's existing direction](../DESIGN.md). See the [screenshot ledger and HIG findings](apple-design.md) and [captain decisions](captain-decisions.md).

## Findings and fixes

1. **Critical, contrast:** Closed sidebar rows and the latest chat timestamp used opacity on readable content. Use the muted token at full opacity; keep the active row at primary contrast. Inline prose links now thicken their underline instead of fading on hover, and generated metric tones use theme tokens. Ratios are in the HIG report.
2. **Critical, input and focus:** Add persistent labels to SSH host, optional machine label, new lane and memory rule; name trash actions, composer, card reply and generated table filter. The hidden jump-to-latest button leaves the Tab order. The earlier pass added keyboard focus rings, modal focus return and an inert collapsed form. Review follow-up: keyboard focus on the composer, card reply and decision reply now outlines the wrapper, not the inner field. Standalone palette and Settings fields keep their outline. Other settings label associations and end-to-end AT behavior still need checking.
3. **Critical, mobile:** Keep the composer action and sidebar card rows at least 44 CSS px tall on phones; let the changed settings forms wrap. The earlier pass increased top-bar and decision targets and allowed card headings and trace commands to wrap. Recheck interactive widths and overflow in the browser, not from the image alone.
4. **Medium, hierarchy and copy:** Earlier fixes removed the decision-card sparkle and nested tints, preserved the recommendation and consequences as separate text, flattened verdict findings, simplified theme labels and scoped “Read only” to the trace. This pass replaces the Scan machine sparkle with a search icon and spells out unknown trace duration.
5. **Medium, motion:** Keep brief loading cues and their static end states instead of repeating shimmer and pulse indefinitely. Use an opaque composer backdrop where the browser exposes Reduce Transparency. Existing reduced-motion CSS remains in place; host emulation of both preferences is still due.

## Delivery Gate

PASS below means the evidence supports the specific check on the audited surfaces. FAIL includes unresolved verification; N/A means the pattern is absent. A PASS in one row is not a conformance claim.

### 1. Hard Gate

| Rule | Verdict and evidence |
| --- | --- |
| R-02 Copy | PASS for authored UI strings reviewed: the only literal em dash found in TSX was the trace duration fallback, now “Unknown.” User and model transcripts are data, not rewritten. |
| R-03 Mobile | FAIL: `09`–`09b` show the 390 px Home and drawer; narrow Settings, Decision and Card screens, long generated content and zoom are not covered by the host shots. |
| R-17 Numbers | PASS: numbers in the tour come from the faux board, runtime and machine fixtures, not promotional claims. |
| R-18 Testimonials | N/A: no testimonial section. |
| R-23 Assets | PASS: no new logo, image or navigation structure; the existing icon library supplies the Scan glyph. |
| R-24 Navigation | PASS for recorded routes: the tour opens lane, project, card, Settings, Home and Inbox; history paging stays within its project. |
| R-25 Contrast | FAIL: the measured fixes clear 4.5:1 for the sampled combinations; full control/state/theme coverage is missing. |
| R-26 Controls | FAIL: sampled controls have real actions (e.g. Project update, Snooze, palette selection); the tour does not establish behavior for every enabled control and failure path. |
| R-27 States | FAIL: empty Home and Inbox, busy indicators and failed review are present; consistent load and error feedback is not demonstrated for Settings mutations and every generated block. |
| R-28 FAQ | N/A: no FAQ. |
| R-32 Keyboard | FAIL: [Run 5](host-shots-run-5.log) exercised palette selection, dismissal and drawer focus. A [focused Chromium pass](apple-design.md#keyboard-focus-evidence) confirmed single rings on three wrapped fields and palette search. Complete keyboard traversal of dense settings and sidebar actions remains unverified. |
| R-33 Source edits | PASS: fixes are small direct edits in `web/src` with no post-build patch. |
| R-34 Themes | FAIL: run 5 renders dark desktop/mobile and light Home. The focused Chromium pass also checked the light palette and mobile composer; light Settings, expanded trace diffs and broader light mobile coverage are still missing. |
| R-35 Verification | FAIL: [Host run 5](host-shots-run-5.log) is green at `ee6192f`, with 13 refreshed tour PNGs at `8b9b351`. The tour does not show the wrapped fields with keyboard focus; separate [isolated Chromium captures](apple-design.md#keyboard-focus-evidence) do. The click-through is not exhaustive. |
| R-36 Claims | PASS in reviewed UI: the health/verification statuses refer to fixture-backed events and the audit makes no live performance or compliance claim. |
| R-37 Direction | PASS: c-87 specifies the existing direction; `docs/DESIGN.md` records it rather than designing a new look. |
| R-38 Content | PASS for audited content: faux project, lane and verdict data are test fixtures; no new seeded claims ship in the app. |
| R-39 Semantics, motion and affordances | FAIL: labels/targets/motion improved; accessible name, visible label, focus and state checks across all controls, and AT testing are not complete. |
| R-40 Performance mechanisms | FAIL for full evidence: no hero or marketing media added; chat virtualization and streaming separation unchanged. Generated media sizing and late layout shifts were not covered end to end. |

### 2. Purpose Gate

| Rule | Verdict and reason |
| --- | --- |
| R-01 Color/gradients | PASS: neutral bands guide reading; the composer fade separates text from the fixed input; it is opaque under Reduce Transparency. |
| R-04 Icons | PASS on touched surfaces: the card glyph and status text convey state, chevrons disclose hierarchy, and Search denotes machine discovery. The decorative decision sparkle was removed. |
| R-06 Type | PASS: system sans reads as application text; monospace identifies literal paths, commands, and IDs. |
| R-07 Background | N/A: solid working surfaces, no dot/grid decoration in the tour. |
| R-08 Arrows | PASS: back, disclosure, send and inspect arrows describe distinct actions in the captures. |
| R-09 Badges | PASS: urgency, counts, verdict, and connection badges summarize operational state, not marketing. |
| R-10 Glass | PASS: palette and navigation use solid panels over a scrim rather than stacking translucent surfaces. |
| R-12 Shadows | PASS: elevation marks the overlay and fixed composer; Settings and trace use dividers. |
| R-13 Glow | N/A: no pervasive glow in the shots; the focus outline is an interaction cue. |
| R-14 Feature cards | N/A: the equal-size Fleet Overview metrics are comparable facts, not feature promotions. |
| R-19 Animation | PASS in source for touched cues: entrances or disclosures explain state changes; status cues settle in under five seconds. Reduced-motion rendering still needs a host check. |
| R-22 Illustrations | N/A: no stock illustration introduced. |

### 3. Liveliness

| Check | Verdict and evidence |
| --- | --- |
| Declared dials | PASS: Energy 1, Rhythm 2, Motion 1 in the design notes. |
| Output fits dials | PASS for reviewed frames: subdued chat and short motion beside compact Settings and sidebar rows. |
| Focal point | PASS for tour views: prompt/composer, decision, trace, verdict, configuration group, or focused search. |
| Structural whitespace | PASS: the transcript separates turns; Settings rows group related values without card stacks on every field. |
| Deliberate accent | PASS: indigo indicates focus and navigation, not every panel. |
| Identity motif | PASS: the task hierarchy and its status glyph recur across navigation, open cards and review. |
| Design Read recorded before changes | FAIL for the initiative record: c-87 set direction upfront, but this written design read was recovered in the final pass; no claim it was documented before the earlier edits. |

### 4. Craftsmanship and quality locks

| Check | Verdict and evidence |
| --- | --- |
| C-1 Intentionality | PASS for touched surfaces: borders distinguish groups; emphasis signals decisions, actions and focus. |
| C-2 Functional completeness | FAIL: sample flows work, not an exhaustive control/action audit (R-26). |
| C-3 Content drives composition | PASS: configuration uses settings rows; a decision uses arguments and actions; a verdict uses findings, rather than repeated template cards. |
| C-4 Resilience | FAIL: unverified combinations in mobile and light mode, alternate input, and error states (R-03/R-27/R-32/R-34). |
| C-5 Evidence | PASS: faux runtime output is labeled as test evidence in this report; no testimonials or measured live claims added. |
| R-05 Layout | PASS: chat column, form groups and dense navigation have different rhythms driven by content. |
| R-11 Radii | PASS: round status marks and composer controls differ from settings groups, buttons and review rows. |
| R-15 CTAs | PASS on reviewed screens: “Verify & Land,” “Scan machine,” “Connect,” and “Edit instructions” say what they do. |
| R-16 Buzzwords | PASS for audited copy: “Dreaming” is a named Fleet workflow, not a promotional claim; “Run check” is an action. |
| R-20 Identity | PASS: lane/initiative/card hierarchy, worker trace and captain decisions identify the product without its logo. |
| R-21 Dark mode | FAIL: both modes ship and the preference persists, but first launch defaults to dark without reading system appearance. Existing default is retained pending a captain decision. |
| R-29 Palette | PASS: neutral surfaces and one brand accent; state colors use semantic tokens instead of decorative palettes. |
| R-30 Clone | PASS: familiar chat and sidebar density do not replace Fleet-specific navigation, review and decision flows. |
| R-31 Rationale | PASS for visual decisions in this audit; reasons are recorded in the design notes and Purpose Gate above. |

The remaining verification in the HIG report applies to the UI, human, mobile and copy checks too. The edits did not add decorative code comments. Do not mark the gate PASS merely because refreshed screenshots match the source or the eight suites pass.
