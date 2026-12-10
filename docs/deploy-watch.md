# Deployment watches

Set `deploy` on a repo in `fleet.yaml`, or use First Mate's `fleet setup update-repo --id <project> --deploy '<json>'`. Pass `null` to disable future watches. Existing watches keep the commands and deadlines they started with. Existing cards from before this feature finish under the old workflow.

The commands run in the managed checkout on its clone host. `liveVersion` must print a single deployed Git SHA; Fleet resolves it there and accepts only the landed commit or a descendant. Use read-only `health` and `smoke` commands that exit nonzero on failure. `timeoutMinutes` is measured from the merged report; `windowMinutes` starts when Fleet first confirms deployment. Both default to 30 minutes. Checks resume from durable card state after a Fleet restart.

## Fleet on maverick

After the new server is live, apply the checked-in project settings with:

```sh
fleet setup update-repo --id fleet-v4 --deploy "$(cat docs/fleet-v4-maverick-deploy.json)"
```

This reads the last successful restart SHA, checks Fleet's own bootstrap endpoint and the web shell, and surfaces errors or rollbacks since the last restart. It does not pull, build, restart or revert Fleet. First Mate's existing two-minute origin/main routine still advances the managed checkout. No change is needed for Cleo.
