# ADR-0070: Users write one `config()` function, from a list of Services to connected Services

## Decision

The `deploy` section of `prisma.config.ts` is written with one function, `config(name, …)`, from `@prisma/composer-prisma-cloud/control`, at every stage of an app. The name and the function stay the same as the app grows. Only the second argument changes.

```ts
// A list of Services, databases and buckets: Composer runs the commands written here
deploy: config('shop', {
  database: prismaPostgres({ migrate: 'npx prisma db migrate --to production --db "$DATABASE_URL"' }),
  uploads: bucket(),
  api: service({ install: 'npm ci', build: 'npm run build', start: 'node dist/server.js' }),
  web: service({ install: 'npm ci', build: 'npm run build', start: 'npm start' }),
})

// Connected Services. The object becomes a function that provisions each part
deploy: config('shop', ({ provision }) => {
  const api = provision(apiService, { id: 'api' });
  provision(webService, { id: 'web', deps: { orders: api.rpc } });
})
```

In a list, a value that differs per environment is a function on that value, not on the whole list: `migrate: ({ environment }) => resolve([environment.name], …)`. The function receives `environment` as an app body does ([ADR-0062](ADR-0062-environment-values-come-from-resolve-and-config-adapters.md)). So when the second argument of `config()` is a function, it is always the connected-Services form, which calls `provision()`.

`config()` returns the whole `deploy` section. It supplies the Prisma Cloud extension and the hosted state store, and builds the root node with `appRoot()` ([ADR-0014](ADR-0014-one-authoring-primitive.md)). With a function, it also loads the Node build extension, which Services written in code use, and it takes an options object, so a user can list an extension the defaults do not include, such as a third-party module's. An extension the user lists replaces the default with the same id. `defineConfig()` with `appRoot()` or `entry` stays for apps that set every field themselves.

## Reasoning

A user meets the `deploy` section first as a short list of Services. Later some of them need what only a function gives: typed connections, and Services that accept calls only from the Services connected to them. If the list and the function had different names, the user would have to learn why at the moment they move, and that reason is Composer's internal design. The argument already shows the difference: a list names commands, a function calls `provision()`. With one name, moving means replacing the object with a function. The app's name, each entry's id, and therefore every address, URL and database stay the same ([ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md)). The type checker checks both shapes, because `config()` is an overload: a string and an object, or a string and a function.

The word is `config` because the `deploy` section describes the infrastructure the user wants, as a configuration. Other words already mean something else to our users:

- **`app`** has meant a Service in Console, and reads as one Service.
- **`service`** is one Compute Service.
- **`project`** is the platform's Project.

Deployment tools that grow from a short config to code use one top-level word in both forms. Railway's `railway.ts` writes `project('acme', { resources })`. Vercel's `vercel.ts` uses the same keys as `vercel.json`. Vite's `defineConfig` accepts an object or a function. An AI agent writing the config reads one word.

The defaults follow [ADR-0011](ADR-0011-targets-supply-the-deploy-state-layer.md): a value every Prisma Cloud app needs comes from the target, not from a line the user must remember. The config file still imports every extension's deploy code, as [ADR-0017](ADR-0017-control-plane-loads-through-the-app-config.md) requires, because `config()` is imported from the `/control` entry and imports the default extensions there. A third-party extension cannot be known in advance, so the user lists it.

## Consequences

- The onramp, the guides and the examples show `config()` and never `appRoot()` or `defineConfig()`.
- `config()` takes an object of entries. Accepting a function and an options object for extensions are additions to the same signature, so no list breaks.
- Connected Services are written with `config(name, function)`. Before it accepted a function, they were written with `defineConfig()` and `appRoot()` or `entry`, which still work.
- `defineConfig()`, `entry` and `appRoot()` keep working, so existing Composer apps need no change.
- `config()` and the section's `config` field, which lists config adapters, share a word. The guide says which is which. A list user never writes the field.

## Alternatives considered

- **`simpleConfig()`.** Describes how simple the config is, not what it creates, and gives the function form a different name.
- **`app()`.** Console has used "app" for a Service, and the word reads as one Service.
- **`project()`.** Already the name of the platform's Project, a different thing.
- **`config()` for the list and `composition()` for the function.** Naming the two shapes apart makes the user learn Composer's internal distinction at the moment they move. The argument and the types already tell them apart.

## Related

- [ADR-0014](ADR-0014-one-authoring-primitive.md): the root node and `appRoot()`.
- [ADR-0049](ADR-0049-composers-configuration-is-the-composer-section-of-prisma-config.md): the `deploy` section.
- [ADR-0069](ADR-0069-template-services-read-their-configuration-from-the-environment.md): template Services read their configuration from the environment.
