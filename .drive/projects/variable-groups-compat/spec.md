# Composer uses variable groups and service variables

## Purpose

A user who creates a branch should get a complete new environment with the right variables in it. Prisma Cloud does this with variable groups, matched to branches by name, and with variables stored on each service. It is removing branch overrides, which Composer relies on for every preview deploy.

In order of priority:

1. Composer stops using branch overrides.
2. Composer works correctly on a branch that receives a custom variable group.

The design is in [design.md](design.md).

## Requirements

- Composer stores the variables it sets for a service on that service, and nothing on the branch.
- The user's variables on the branch are not changed or deleted.
- An existing app upgrades by deploying once, with every service still working.
- A deploy that changes nothing replaces no deployment.
- Nothing merges to `main` that production does not support yet, because every merge publishes a dev build.

## Not included

- Changes to how an app declares or reads a platform variable, or to core.
- Variables a user adds to a service in Console.
- Patch releases for older Composer versions.
- Giving each template Service only the variables it needs.
- Keeping passwords out of deploy state (TML-3816).

## Done when

- A preview deploy makes no request that writes a branch override, checked on the real platform.
- An app upgraded from 0.44.0 keeps every service answering, and Composer's old variables are gone from the branch.
- A deploy to a branch with a custom group reports set and missing variables correctly, and a changed value in that group redeploys the services that read it, checked on the real platform.
- 0.45.0 is released, and Ty knows he can start the notice for overrides.
