## Browser

Use your dedicated persistent Chrome directly. `BU_CDP_URL` is already wired to Fleet. Check `current_tab()` and `list_tabs()` before reusing a session; use `switch_tab(tab, activate=True)` to show the captain an existing tab.

```bash
browser-use <<'PY'
new_tab("https://example.com")
print(page_info())
PY
```

At a CAPTCHA, login, 2FA or other manual step, leave that tab open. Run this with a short, specific note (no secrets). It pauses automation and creates the captain's Inbox card with a link to **Browser**. Surface that card with `CardEmbed` rather than asking again.

```bash
curl -fsS "$FLEET_API_URL/api/browser/handoff" -H "Authorization: Bearer $FLEET_AXI_TOKEN" -H 'Content-Type: application/json' -d '{"note":"Sign in to the site to continue."}'
```

Stop driving while the captain has control. Do not poll or bypass the lock. On the **Done (hand back)** wake, use `switch_tab` with the returned visible target if provided. The captain may have switched tabs. Check the page before resuming the original task.
