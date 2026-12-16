# Domain deep dives

Lower-level, per-domain deep dives live here. They are written in the
architecture/design phase that comes *after* the high-level model is settled.

- [`core-model.md`](core-model.md) — how core and an extension work together: how an app is
  described, checked, deployed and started.
- [`deploy-cli.md`](deploy-cli.md) — Prisma Composer's deploy entrypoint
  (`prisma deploy`, and the `destroy` operation): the pipeline,
  environments and container (Project/Branch) resolution, the pack CLI seam and
  per-kind assembly contracts, and the error surface. Rests on ADR-0003 …
  ADR-0006, ADR-0023, ADR-0024, ADR-0049, ADR-0050 and ADR-0059.
- [`module-composition.md`](module-composition.md) — module boundaries
  (deps/expose), forwarding, nesting, and the packaged reusable module. Rests
  on ADR-0016.
- [`config-params.md`](config-params.md) — how service config is declared
  (a caller-owned schema), carried through deploy, serialized to platform
  storage by the target (over key/value string pairs), and read back at boot.
  Rests on ADR-0018 and ADR-0019.
- [`local-dev.md`](local-dev.md) — the local dev loop (`prisma dev`):
  how it stays close to a deploy, what stands in for each Prisma Cloud
  resource, and what outlives a session. Rests on ADR-0041 and
  ADR-0050.
- [`email-module.md`](email-module.md) — why the `email` module is a
  separate service with consumer-side templates and separate `send`/`outbox`
  interfaces.
- [`auth-module.md`](auth-module.md) — why the `auth` module ships its schema
  as a Prisma ORM extension pack, checks it at deploy time, proxies browsers
  through the app's origin, and uses stateless JWTs.

The settled high-level model is recorded in:

- [`../00-purpose/`](../00-purpose/) — purpose and goals
- [`../01-principles/`](../01-principles/) — guiding and architectural principles
- [`../03-domain-model/`](../03-domain-model/) — glossary, domain map, and layering (Prisma Composer → Alchemy → Prisma Cloud)
- [`../02-example-app/`](../02-example-app/) — a worked example

The earlier brain-dump and stub deep-dives were removed once their content was
factored into the docs above. Fresh deep dives will be added here as we design
each domain in detail.
