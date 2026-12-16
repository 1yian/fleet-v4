# Fleet web design direction

Fleet is a captain’s work console, not a dashboard to browse for its own sake. Keep the existing calm, ChatGPT-like reading and composing experience and the compact, Linear-like workspace navigation. The two are references for rhythm and density, not templates to copy. Fleet's own recurring pattern is the project → card hierarchy, with the same task progressing from a sidebar glyph to a trace, a decision, or a verdict.

- **Energy 1/3:** neutral surfaces, legible type, indigo for links and keyboard focus. Reserve green, orange and red for status. Pair status colors with a glyph or words.
- **Rhythm 2/3:** compact sidebar and settings rows beside a wider, slower-reading transcript. Give decisions more space than metadata. Use borders for grouping; reserve shadow for the composer, floating controls and overlays.
- **Motion 1/3:** short transitions explain disclosure, navigation or a new event. Keep long-running status readable without animation and respect the browser's motion and transparency preferences.

The existing tokens live in [`web/src/index.css`](../web/src/index.css): canvas/sidebar/surface/elevated tiers, primary/secondary/muted text, `--brand`, semantic state colors, and a 768 px chat measure. Use Inter Variable (with system sans fallback) for reading and system monospace for IDs, paths, and commands, where characters need to be distinguishable. Keep the composer pinned without moving the reader's transcript anchor. On phones, show the same workspace hierarchy in a dismissible drawer and let controls and prose reflow rather than shrinking type.

This records the existing direction from card #87. It does not authorize a visual redesign, a new theme default, or changes to task, approval, or navigation behavior.
