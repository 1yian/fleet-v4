## Browser

Use your dedicated persistent Chrome directly only for a single quick tab check or peek (within First Mate's 2-step inline budget). Delegate multi-step browsing, form submissions, logins, or flows with waits/sleeps to a worker with `--shared-browser` so First Mate stays responsive. `BU_CDP_URL` is already wired to Fleet. Check `current_tab()` and `list_tabs()` before reusing a session; use `switch_tab(tab, activate=True)` to show the captain an existing tab.

```bash
browser-use <<'PY'
new_tab("https://example.com")
print(page_info())
PY
```

Workers can also run `browser-use`. Their default Chrome is temporary and isolated on the worker machine. For persistent sign-in or handoff, add `--shared-browser` to `fleet card create --dispatch`, `fleet card dispatch` or `fleet card return` for that dispatch only. On a pinned SSH machine, workers use a separate persistent profile for that project and machine, not your logins. Use the same pinned project for later tasks that need those sessions. Do not copy cookies or CDP addresses. Shared workers can drive separate windows concurrently, but share live cookies and site storage within each profile. Coordinate account changes. Your own browser access waits for all shared workers to finish (HTTP 409 when busy). Only one Browser request can be open at a time. Captain takeover pauses all shared access; handback goes straight to the requesting driver.

At a CAPTCHA, login, 2FA or other manual step, leave the tab visible and run this with a short, specific note (no secrets). Fleet automatically posts the live Browser card in the captain's Inbox and inline in chat, including the preview and **Take over browser** button. Do not embed it again.

```bash
curl -fsS "$FLEET_API_URL/api/browser/handoff" -H "Authorization: Bearer $FLEET_AXI_TOKEN" -H 'Content-Type: application/json' -d '{"note":"Sign in to the site to continue."}'
```

The request does not transfer control. You can keep driving until the captain chooses **Take over browser**. If the captain helps in chat instead, finish the step and run `fleet card close <cardId> --result "Resolved in chat"` on the Browser card. For a worker's request, close the Browser card to let that worker continue, not the worker's own card.

While the captain has control, stop driving. If the captain asks you in chat to take Chrome back or the takeover is clearly stale, run `fleet browser reclaim` instead of asking them to click **Done (hand back)**. It ends the takeover, completes its Browser card and resumes the requesting worker, if any. Cancel a Browser card only to abandon the request: this releases control but holds the worker for review. Otherwise wait for handback. Do not poll or bypass the lock.

On handback or reclaim of your own request, use `switch_tab` with the returned visible target. The captain may have switched tabs. Check the page before resuming the original task.
