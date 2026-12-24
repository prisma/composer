# ADR-0020: Scheduled work is a driver, not a resource

## Decision

Cron is modelled as a **driver**: a scheduler service that *depends on* the endpoint it calls and invokes it when a job is due. It is not a resource, because nothing ever `load()`s a cron binding. The schedule is **build-time configuration**, never runtime state. When a job is due is computed from the schedule and the clock alone.

```ts
// The app declares its jobs:
export const schedule = defineSchedule({
  refresh: '5m',
  deleteOldSessions: { cron: '0 2 * * *', timeZone: 'America/Chicago' },
});

// The reusable scheduler depends on what it calls and receives the jobs as input:
compute({
  name: 'scheduler',
  deps: { trigger: rpc(triggerContract) }, // trigger({ jobId, scheduledAt }): the ONE call edge
  input: /* { jobs: [{ jobId, every } | { jobId, cron, timeZone }, …] } */,
  listens: false,
  build: /* the scheduler's own entrypoint */,
});

// cron() composes a runner the app writes with the scheduler, under stable ids,
// so the addresses end in cron.runner and cron.scheduler whatever runner is passed:
provision(cron({ schedule, runner: myRunner }), { deps: { ingest: ingest.rpc } });
```

The user's runner implements `trigger` and dispatches each job id to real work; the scheduler stays generic. Its deployment keeps one instance always running, because it is the clock.

A **slot** is an instant at which a job is due. An interval has a slot at every whole multiple of itself since the Unix epoch, and a cron expression has one at each time it names in its time zone. Every trigger carries its slot as `scheduledAt`, and the runner runs its handler once per job and slot.

## Reasoning

An ingest service exposes an endpoint that runs one budgeted step of work, and it should be called every five minutes. The instinct is to model "cron" the way the framework models a database, as a resource the service depends on. But the arrow points the wrong way. A resource is something the consumer *calls*: you `load()` a client and invoke it. Cron *calls you*. It exposes nothing a consumer could load; it is a caller.

Seen that way, no new machinery is needed. A caller is an ordinary consumer of the callee's exposed endpoint, the same shape as a storefront depending on an auth service's RPC port. The scheduler is a plain service whose declared dependency is a `trigger` endpoint; at runtime it `load()`s a typed client for it and calls it when a job is due. The scheduler depends on the runner; the runner does not depend on the scheduler. There is no cycle and no "reverse-edge" primitive, and every call path, scheduler to runner to target, is a declared dependency, visible in the static graph the framework derives from source.

**The schedule is build-time data.** Suppose instead the scheduler exposed a `schedule(interval, jobId)` endpoint and jobs registered themselves at runtime. Two things break. Compute instances are stateless and get recycled at the platform's discretion, so a schedule held in a booted instance's memory evaporates on every restart. And the schedule becomes invisible at deploy time: machinery that translates the graph into platform state can only translate what the graph contains, so a runtime-registered schedule can never be lowered into a platform's own scheduling primitives. Passing the jobs as the scheduler's input fixes both. The scheduler reads them again on every boot, and the same static table, plain JSON, is there for a native realization to read ([ADR-0042](ADR-0042-service-input-is-one-standard-schema.md)).

**Due times come from the clock, not from the scheduler's start.** A deploy that changes only the app's code leaves the scheduler running, but a change to the schedule or a Composer version that changes the scheduler replaces it, and the platform can restart it. If it counted 24 hours from its own start, a `'24h'` job would run at whatever time of day that was, the first time a full day later. Each replacement or restart would move that time and could skip a day, and nothing would report it. A slot computed from the clock is the same whichever scheduler computes it, however often it is replaced, so nothing has to be stored to make a job run on time.

A person who wants something to happen every night means a time of day where they are, so a job can take a cron expression and a time zone. Both are what people already know: Vercel, Kubernetes, Trigger.dev and Convex take five-field expressions, and Kubernetes puts an IANA `timeZone` beside one. The zone is required: a default of UTC would give people a time they had not asked for. The clock changes twice a year in many zones. A time that is skipped runs later by the length of the gap (02:30 becomes 03:30), and a time that happens twice runs at the first, as RFC 5545 and Temporal's `compatible` rule both have it. Cron implementations differ: crontab runs a skipped 02:30 at 03:00, as soon as the gap ends, and Kubernetes skips it. We shift each time by the gap so that no run is lost and jobs keep their order and spacing. So each time an expression names gets one run.

That is wrong for an expression that repeats through the day, such as `*/15 * * * *`: it would bunch up after a gap and stop for the repeated hour. An expression that allows all 24 hours therefore follows elapsed time, with nothing extra for skipped times and runs in both passes of a repeated hour. Every other expression names fixed times. Crontab's manual draws a similar line, at jobs that run at least hourly, but cronie, a common crontab, looks for a `*` in the minute or hour field, so that `*/15 2 * * *` loses its day at the gap. We decide it from the hours the expression allows and not from how it is written, so `0 0-23 * * *` and `0 * * * *` behave the same.

The syntax is that of crontab's five fields, without the forms whose meaning differs between implementations. Six fields, macros such as `@daily`, and `L`, `W` and `#` are refused. So is a step such as `*/2` in one day field when the other is restricted too: crontab then requires both to match, and Kubernetes either one. For a `*` in a list, such as `5,*`, it is the other way round. A form that is refused can be allowed later; one that is accepted can't change its meaning.

**A scheduler starts with the first slot after its process started, and never looks back further.** A new scheduler can't know whether the previous one made the last run, so making it again at boot could repeat it each time the scheduler is replaced or restarted. The cost is that a run due while no scheduler is running is missed. A deploy does not normally cause that, because when it replaces the scheduler it starts the new one before it stops the old one. What the deploy waits for is that the platform reports the new scheduler as running, which can be before its code runs, so the scheduler counts from the start of its process. When a running scheduler was paused or woke late, it knows what it has done, so it makes the latest due run and skips the older ones.

**The trigger carries the slot, because two schedulers run while a deploy replaces one.** Both trigger the same run at almost the same moment. Service RPC's idempotency key does not help: it identifies one logical call ([ADR-0037](ADR-0037-service-rpc-calls-carry-an-idempotency-key.md)), and these are two calls. Only cron knows that they mean the same run, so the contract says it: both schedulers compute the same `scheduledAt`, and the runner lets a second trigger wait for the first and share its answer. A failed run is forgotten, so a retry of the trigger runs it again. This stays in the cron module; service RPC and core learn nothing about jobs.

The runner's memory can't cover triggers, or retries of one trigger, that reach different instances of the runner, or a restart between them. The handler therefore receives `scheduledAt`, and work that must happen at most once records it in its own database. This is the same division as in ADR-0037: the framework absorbs the usual duplicate, and the handler has what it needs for the rest. `scheduledAt` is optional in the contract, so a person can trigger a job by hand; a trigger without it always runs. Its handler gets the current time, where ADR-0037 gives a handler `undefined` for a missing key: a `Date` that is always there keeps handlers simple, and a run by hand should not be taken for a scheduled one. A retry of such a trigger is therefore not recognized as the same run.

**One clock serves every job.** The job id travels as *data* through the single fixed `trigger` dependency, so adding a job never adds a service or a port: the runner's dispatch grows by one case and the job list by one entry. That matters because the scheduler must run always-on. The platform has no timer primitive and idle services scale to zero, so the emulated realization pays for exactly one warm instance per app, never per job.

**The authoring surface keeps jobs and handlers in sync.** Declaring a job in the schedule and forgetting its handler, or the reverse, should not be expressible. The framework already has this pattern: `serve()` forces a handler for every method a service exposes. Scheduling gets the same pair, a schedule definition and a `serve()`-analog that is exhaustive over it:

```ts
// The runner's entry. Omitting a job id is a type error, like a missing serve() method:
export default serveSchedule(service, schedule, {
  refresh: ({ ingest }) => ingest.refresh({}),
  deleteOldSessions: ({ ingest }, { scheduledAt }) =>
    ingest.deleteOldSessions({ before: scheduledAt.toISOString() }),
});
```

`defineSchedule` produces the scheduler's job list; `serveSchedule` produces the runner's `trigger` handler. The job ids have one source of truth, checked by the compiler. `defineSchedule` also checks every interval, time and time zone when it is called, so a mistake fails on the author's machine and not when the deployed scheduler boots.

**Native later is a realization swap, not an app change.** The runner only speaks the `trigger` interface, and the schedule is static data that says when each job runs without reference to our scheduler. A native realization lowers the same job list into platform triggers that call the runner directly, and the always-on service disappears.

What a platform timer must do to take over, written so that it can be read without the rest of this record:

A scheduled job has an id and either an interval or a cron expression with a time zone. Each instant at which it is due is a *slot*. A platform timer that takes over must:

- **Call the runner's `trigger` with `{ jobId, scheduledAt }`** for each slot, authenticated as a service of the app, and wake the runner if it sleeps. `scheduledAt` is the slot as a UTC ISO timestamp, not the time of the call: the runner uses it to recognize a second call for the same run, and apps store it.
- **Call at the slot,** never earlier, and without spreading calls over a window. [Vercel's Schedules](https://vercel.com/docs/schedules/concepts#jitter) spread them over 1 to 15 minutes.
- **Compute slots from the schedule and the clock alone.** A deploy or restart does not move, repeat or skip one.
- **Try a failed call again a few times soon after,** with the same `scheduledAt`, and not hours later: how long a late run is useful differs per job. Runs that were due during an outage may be dropped, as ours are; a platform that catches up makes at most the latest one of each job. A run that is still going does not hold back the job's next slot.
- **Run an interval at every whole multiple of itself since 1970-01-01T00:00Z.** The shortest is one second. A five-field expression can't say `'30s'`, or intervals that do not divide an hour, a day or a week evenly, such as `'7m'`, `'36h'` and `'10d'`.
- **Take five-field expressions** (minute, hour, day of month, month, day of week) with `*`, lists, ranges and steps. When neither day field is `*`, a day that matches either one counts. Composer can rewrite names, and 7 for Sunday, as numbers from 0 to 6, and `*/1` as `*`. [Kubernetes's library](https://github.com/robfig/cron/blob/v3.0.1/parser.go) refuses 7. Vercel's [Cron Jobs](https://vercel.com/docs/cron-jobs#cron-expression-limitations) and [Schedules](https://vercel.com/docs/schedules/configuration#cron-expressions) refuse names and expressions that restrict both day fields.
- **Take an IANA time zone for each job,** in any letter case. Vercel's Cron Jobs always use UTC.
- **Follow these rules when the clocks change.** If the hour field allows all 24 hours, the job runs whenever the local time matches: not in the skipped hour, and in both passes of a repeated one. Otherwise each time it names runs once that day: a skipped time runs later by the length of the gap (02:30 becomes 03:30), a repeated time runs at the first pass, and two times that fall on the same instant make one run. [Kubernetes's library](https://github.com/robfig/cron/blob/v3.0.1/doc.go) does not run a skipped time.
- **Show each job's recent runs, their results and the next due time.** Our scheduler logs them, and that log goes away with it.

## Consequences

- **Cron composes from existing primitives.** A service depending on a sibling's exposed endpoint, wrapped with a runner in a module, is nothing new in the composition model. If an implementation reaches for a new primitive, that is a signal the design is being misread.
- **The scheduler holds no state.** The schedule is input and the slots are arithmetic. A run history, catch-up after downtime, exactly-once execution and schedules registered at runtime are excluded; they are a different, stateful feature.
- **A run that keeps failing is lost until the next slot.** Only the RPC client retries, up to five times, which takes a few seconds when each attempt fails quickly. So when something a nightly job needs is down for longer than that at its time, that night is lost. The scheduler does not try for longer, for three reasons. Each retry repeats whatever the failing handler had already done. How long a late run is still useful differs per job: a reminder for eight in the morning is useless at three in the afternoon. And an app that must not lose a run needs nothing from the scheduler: it runs the job more often than needed and claims the period, such as the local date, in the same transaction as the work.
- **A run is one request.** The platform ends a request after about a minute. The RPC client's retries then wait for the run in progress for a few minutes, and a failure in that time runs the handler again; after that nothing does. A longer job records its work and returns.
- **Jobs fire together.** Every app's `'24h'` job is due at midnight UTC, and all jobs that share a slot reach one runner at the same moment. That is accepted as the price of predictable times; an expression is how an author moves a job away from the peak.
- **An interval does not run at a chosen time of day.** `'24h'` is midnight UTC. A job that needs another time uses an expression.
- **The emulated realization keeps one instance always on**, because the platform offers no timer and scales idle services to zero. One standing instance per app is the accepted cost; a platform timer primitive would eliminate it.
- **Cron and resources do not share a mould.** Object storage is a resource (you load a client and call it); cron is a driver (it calls you). Modelling them identically would force one of them through the wrong shape.

## Alternatives considered

- **Counting each interval from the scheduler's start.** Rejected: a job runs at a time of day nobody chose, and every change of the schedule, Composer upgrade or restart moves it and can skip a run.
- **Looking back at boot for a run that was missed.** Rejected: without a record of what ran, the scheduler can't tell a missed run from one its predecessor made, so it would repeat runs whenever the scheduler is replaced or restarted, to cover rare downtime.
- **Storing the last run of each job.** Rejected: it puts a database behind every app's scheduler. The clock already gives the right times, and a handler that needs a durable record can keep one beside its own data.
- **A form of our own for a time of day,** such as `{ daily: '02:00', timeZone }`. It is easier to read. Rejected: it can't say weekdays, weekly or monthly, so expressions would have to be added beside it, leaving two ways to say the same thing. Convex has both.
- **A default time zone.** Rejected for now: a default can be added later without breaking an app, and can't be removed.
- **A library for the expressions.** `cron-schedule` 8.0.1 comes closest. It has no dependencies, uses only `Intl`, finds the latest time as well as the next, and draws the same line at 24 hours. It differs in one behaviour we want: it makes one run at the end of a gap for all the skipped times, where we make each. Its time zone support is also new, and it accepts forms we refuse, so a strict parser of our own would stand in front of it. What it would then save is under a hundred lines, and a new version could move the times of existing jobs. Look at it again if our code needs a fix for a zone nobody foresaw. `croner` 11.2.0 loses the run of a day whose gap ends at midnight. `cron-parser` 5.11.0 needs a date library, and throws on `0 23 * * *` when Lord Howe's half-hour clock change is near.
- **Deduplicating the two schedulers in service RPC.** Rejected: that layer would have to know what a job run is.
- **A stateful cron server with runtime registration** (a `schedule(interval, jobId)` RPC). Rejected: the schedule dies with each stateless instance, the call edges vanish from the static graph, and the scheduler and the runner depend on each other in a cycle.
- **One scheduler service per job.** Rejected on cost: every scheduler is an always-on instance. Job-id-as-data fans one clock out to any number of jobs.
- **A "resource that calls you", a reverse-edge composition primitive.** Rejected as unnecessary: reframing the scheduler as an ordinary consumer of the target's endpoint makes the inversion disappear.
- **Cron as a loadable resource with a client** (`load()` returns a cron handle). Rejected: there is nothing meaningful for the consumer to call; the interaction is entirely inbound.

## Related

- [ADR-0042](ADR-0042-service-input-is-one-standard-schema.md): the service input the job list travels in.
- [ADR-0037](ADR-0037-service-rpc-calls-carry-an-idempotency-key.md): retries of one call, which the slot does not replace.
- [ADR-0013](ADR-0013-resources-are-provisioned-by-modules-deps-are-declarations.md): the resource model cron deliberately is *not*.
- [ADR-0016](ADR-0016-a-module-has-the-same-boundary-as-a-service.md): the module composition the cron wrapper uses.
- [ADR-0060](ADR-0060-public-traffic-reaches-a-service-through-a-public-url.md): a public URL is a resource by kind and a driver by role.
