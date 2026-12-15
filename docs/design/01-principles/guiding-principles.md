# Guiding Principles

Long-lived product constraints that shape most decisions.

## Compose, don't special-case

Sophisticated behavior is built by composing a few simple, generic primitives —
never by baking special-case types into the core. There is no built-in "Prisma
Postgres" type: a generic **data** resource composed with a **data contract** *is*
a Prisma Postgres resource satisfying that contract. Keep the primitives few and
general; let composition produce the richness.

## Don't reinvent the wheel

Where an established solution exists in the ecosystem — Alchemy for provisioning, Prisma ORM for data contracts, Prisma Cloud for hosting — use it rather than building our own. The framework builds only the composition layer that's genuinely missing. The one exception is the Alchemy resources for Prisma Cloud, which Composer owns because they call our own platform's API; the engine stays Alchemy's ([ADR-0071](../90-decisions/ADR-0071-composer-owns-its-prisma-cloud-resources.md)).

## Thin core, fat targets

Keep the core small and stable — the model of Modules, dependencies and exposed interfaces, the topology, the
lowering machinery. Target specifics (resource types, providers) live in extension
packs and are swappable without touching the core.

## Agnostic of deployment targets

The core knows nothing about any specific deployment target. The framework provides
the affordances — Module, dependencies and exposed interfaces, Resource, the lowering SPI — and a target's
specifics (Prisma Cloud's resource types, or another cloud's) come *only* from an
extension pack. The framework never branches on target identity.

## Agent-first

A required property, like mobile-first for a website. Agents need deterministic,
machine-readable, statically analyzable surfaces and tight feedback loops, so
the framework keeps the topology explicit, inspectable, and queryable. Humans get
the same.

## Realtime/async-first

Design for the hard case — asynchronous, durable, message-driven flow — from day
one (durability, ordering, backpressure, partial failure), so realtime is native
rather than retrofitted. Request/response is the synchronous special case; both
transports are first-class.
