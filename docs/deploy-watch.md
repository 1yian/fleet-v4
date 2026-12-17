# Deployment watches

Set `deploy` on a repo in `fleet.yaml`, or use First Mate's `fleet setup update-repo --id <project> --deploy '<json>'`. Pass `null` to disable future watches. Existing watches keep the commands and deadlines they started with. Existing cards from before this feature finish under the old workflow.

The watch commands run in the managed checkout on its clone host. Only projects that do not name a clone host default to the local machine. If a project names a host that is not registered, Fleet reports it as unavailable and neither verifies nor refreshes on another machine. This also applies to older projects that saved the daemon's implicit local host ID: explicitly register that ID as a local host to restore deployment. `liveVersion` must print a single deployed Git SHA; Fleet resolves it there and accepts only the landed commit or a descendant. Use read-only `health` and `smoke` commands that exit nonzero on failure. `timeoutMinutes` is measured from the merged report; `windowMinutes` starts when Fleet first confirms deployment and `endsAt` stays fixed for that watch. Both default to 30 minutes. Checks, waking reasons, and evidence resume from durable card state after a Fleet restart.

## When Fleet checks

Fleet checks pending deployments at startup and requests a check of the affected watch when it starts, resumes or completes a successful [refresh on merge](#refresh-the-managed-checkout-on-merge). When Fleet uses `~/.fleet-v4` as its home, changes to `~/.fleet-v4/logs/deploy.log` request checks only for pending local watches with the exact bundled Maverick live-version command. These signals do not prove that a deployment landed: Fleet still verifies the live version and ancestry and uses the configured health and smoke checks. The 15-second sweep covers all watches, including missed signals, other deployment agents, ongoing health checks and deadlines.

Each sweep limits concurrent checks to the host's heavy command slots. Lowering the limit during a sweep lets checks already in flight finish but restricts admission of queued checks immediately. Before starting a queued check, Fleet resolves the deployment target again. If the watch now points to a different host, that check waits for a later sweep. Commands within a watch stay ordered; if the target or watch changes during a check, Fleet does not launch further commands or apply a stale result. Signals received during a sweep are combined for the next pass.

## Pre-landing failures and timeout resume

Before the target commit or a descendant is live, health failures (including an unavailable deployment machine) are recorded durably on the watch without waking the worker. Fleet waits until `timeoutMinutes` expires, then wakes the worker with `timeout` so it can report `blocked`.

Once the underlying deployment issue is resolved, First Mate can explicitly re-park a timeout-blocked watch with `fleet card return <id> --resume-watch --summary "..."`. This sets a fresh deploy timeout from the watch's stored config, grants no merge approval, keeps the same worker conversation parked in Watching, and lets the scheduler wake it when the release lands or times out again. `--resume-watch` is rejected for cards that are not timeout-blocked watches.

## Post-landing health alarms and recovery

After the target lands, a health, smoke, or version failure wakes the same worker with `unhealthy` while keeping the original `endsAt` and waking evidence across restarts. If checks still fail, the worker opens a revert PR and reports `regressed --pr <url> --evidence "..."` for mate review. If the alarm was transient, reporting `watching` with evidence triggers fresh live-version ancestry, health, and smoke checks before re-parking. The verified evidence is saved without extending `endsAt`. Once the window ends, `done` requires the same fresh checks. A failed check prompts the worker to report `regressed`; a target or watch change during verification invalidates the result and prompts the worker to retry the original report.

## Merge approval rules

Only First Mate may pass `--approve` on `fleet card return <id>`. `ready-to-merge` or `regressed` cards stay approvable after an Inbox decision (using the current worker epoch's latest report, never stale reports from earlier attempts). Active merge approvals survive automatic worker retries and restarts, and clear on `merged` or any hold (including a fresh `ready-to-merge`).

## Refresh the managed checkout on merge

Set `refreshOnMerge: true` in a project's `deploy` settings when advancing its managed checkout should trigger deployment. It is off by default, so existing watches remain read-only unless you opt in.

When an approved `merged` report starts a deployment watch, Fleet acknowledges the report without waiting for Git. It makes one attempt to fetch the configured base branch from `origin` and fast-forward the managed checkout on the clone host, even when the worker ran on a replica. After fetching, it rechecks that the checkout is clean and on the base branch in the same host command as the fast-forward. If the configured clone host is no longer registered, Fleet records the reason on the card and does not use another machine. Fleet also records checkout update failures on the card for manual recovery. Resuming the watch does not retry the update. Merges made outside Fleet do not send a worker report and are not covered by this trigger.

## Fleet on maverick

After the new server is live, apply the checked-in project settings to opt in:

```sh
fleet setup update-repo --id fleet-v4 --deploy "$(cat docs/fleet-v4-maverick-deploy.json)"
```

This reads the last successful restart SHA, checks the web shell, and surfaces errors or rollbacks since the last restart. The health command checks `/api/bootstrap` to verify the board snapshot is served, not just that the process responds. Machine and model diagnostics are not part of that check. The watch checks do not pull, build, restart or revert Fleet. The existing deploy agent handles deployment when the managed checkout advances. No change is needed for Cleo.
