# Fleet self-deploy on maverick

Run `bash deploy/install.sh` from a checkout of the landed version. This replaces the old ref-watching LaunchAgent, starts the queue listener, and queues the first update. It does not reinstall the Fleet daemon. The daemon must already be managed by launchd with KeepAlive, and the deploy checkout must be a linked worktree of `~/.fleet-v4/repos/fleet-v4`.

A `merged` worker report for `fleet-v4` queues an update. For merges outside Fleet, run `fleet deploy` on maverick. Both triggers coalesce into the same request file. The listener drains existing requests at startup and watches the directory for new ones, including requests received during a deploy. It never checks origin on a timer.

The managed clone is disposable: deploy resets its checkout to `origin/main` and removes untracked, non-ignored files. Keep development work in worker worktrees. The separate deploy checkout stays detached. A failed validation restores the previous version there, not in the managed clone. Fix the failure upstream and trigger another update.

Follow `~/.fleet-v4/logs/deploy.log` for validation, quiet-point restart and host refresh. `fleet deploy` acknowledges queuing, not rollout success.
