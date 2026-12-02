# Manual QA: Composer on ORM 8.0.1-dev.37 (2026-12-02, prince-13)

All runs from branch compat/orm-main against ORM 8.0.1-dev.37; "before" from Composer main (0.40 / ORM rc.25).

1. orm-demo, Prisma Cloud (stack prince13-ormup): rc.25 deploy, 2 rows written; branch deploy failed with MIGRATION.SIGNATURE_NOT_IN_GRAPH, old service kept serving (row 3); `prisma db sign --no-advance-ref` printed `app: signed 0d5d4382… (was 175be575…)`; branch deploy succeeded; row count 4; `db verify --signature-only` passes. Destroyed. Logs: qa-deploy1..3.log.
2. auth-example (app + auth pack space), Prisma Cloud: rc.25 deploy, smoke 15/15, extra user signed up; branch deploy failed with SIGNATURE_NOT_IN_GRAPH; db sign printed `app: signed 64d4b64f… (was 0c0734ba…)` and `auth: signed cb2e6cac… (was 24a0762c…)`; branch deploy succeeded; smoke 15/15; the pre-upgrade user is still in auth."user"; prisma.signatures holds _prisma, app, auth. Destroyed. Logs: qa-auth-*.log.
3. orm-demo, local `prisma dev`: started with 0.40 (`--detach`), 2 rows; checkout moved to the branch; `prisma db sign --no-advance-ref --db "$(prisma dev url orm-demo.database)"` signed app; `prisma dev --detach` converged; rows kept (count 3 after one more request). Stopped.
