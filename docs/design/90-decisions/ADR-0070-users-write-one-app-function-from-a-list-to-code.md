# ADR-0070: Users write one `app()` function, from a list of Services to full code

## Decision

The `deploy` section of `prisma.config.ts` is written with one function, `app(name, …)`, from `@prisma/composer-prisma-cloud/control`, in every form an app takes. The name and the function stay the same as the app grows. Only the second argument changes.

```ts
// A list of Services
deploy: app('shop', {
  web: service({ install: 'npm ci', build: 'npm run build', start: 'npm start' }),
})

// Planned: Composer code, where the object becomes a function
deploy: app('shop', ({ provision }) => {
  const api = provision(apiService, { id: 'api' });
  provision(webService, { id: 'web', deps: { api } });
})

// Planned: the same code in its own file, with an extension the defaults do not include
// shop.ts
export default app('shop', ({ provision }) => { … }, { extensions: [authPack] });
// prisma.config.ts
import shop from './shop';
export default definePrismaConfig({ deploy: shop });
```

Databases and buckets join the list form in a later change.

`app()` returns the whole `deploy` section. It is not a node. It supplies the Prisma Cloud extension and the hosted state store. When it accepts code, it also supplies the Node and Next.js build adapters, so a user lists only an extension those defaults do not cover. `appRoot()` stays the constructor of the root node ([ADR-0014](ADR-0014-one-authoring-primitive.md)), and `app()` builds that node for the user. `defineConfig()` with `appRoot()` or `entry` stays for apps that set every field themselves.

## Reasoning

A user meets the `deploy` section first as a short list of Services. Later some of them need what only code gives: typed connections, Services that accept calls only from the Services wired to them, packaged modules such as auth. If the list and the code used different functions, the user would have to learn a second set of words at the moment they move. With one function, moving to code means replacing the object with a function. The app's name, each entry's id, and therefore every address, URL and database stay the same ([ADR-0057](ADR-0057-a-nodes-address-is-its-full-path-from-the-app-name.md)).

The word is `app` because the user is describing their App: everything that is deployed together into one Project ([ADR-0023](ADR-0023-a-prisma-app-is-one-project-a-stage-is-a-branch.md)). ADR-0014 keeps "App" for that deployed result and builds the root node with `appRoot()`, so that no node constructor is named after the whole App. `app()` keeps that rule's purpose. It is not a node constructor. It returns the deploy setup of the whole App, which is exactly what "App" names. The user sees one word for one thing, and `appRoot()` becomes a detail of the advanced form.

Deployment tools that grow from a short config to code use one top-level word in both forms. Railway's `railway.ts` writes `project('acme', { resources })` with `service()` and `postgres()` inside it. Vercel's `vercel.ts` uses the same keys as `vercel.json`. Convex, Encore and Fly call the top level the app. None asks the user to tell apart two words for the app, as `app` and `appRoot` would. An AI agent writing the config reads the same single word.

The defaults follow [ADR-0011](ADR-0011-targets-supply-the-deploy-state-layer.md): a value every Prisma Cloud app needs comes from the target, not from a line the user must remember. The config file still imports every extension's deploy code, as [ADR-0017](ADR-0017-control-plane-loads-through-the-app-config.md) requires, because `app()` is imported from the `/control` entry and imports the default extensions there. A third-party extension cannot be known in advance, so the user lists it.

## Consequences

- The onramp, the guides and the examples show `app()` and never `appRoot()` or `defineConfig()`.
- `app()` takes an object of entries. Accepting a function and an options object for extensions are additions to the same signature, so no list config breaks.
- Until `app()` accepts a function, an app written in code uses `defineConfig()` with `appRoot()` or `entry`.
- `defineConfig()`, `entry` and `appRoot()` keep working, so existing Composer apps need no change.

## Alternatives considered

- **`simpleConfig()`.** Describes the shape of the config, not what it creates, and gives the code form a different name.
- **`project()`.** The platform's word, and Railway's. It names the platform resource rather than Composer's App, and the code form would still say `appRoot()`.
- **`config()`.** Names what it returns, but sits in the same place as `defineConfig()` and is easy to confuse with it.
- **Renaming `appRoot()` to `app()`.** `appRoot()` returns a node, which ADR-0014 keeps distinct from the App, and the list form would still need its own name.

## Related

- [ADR-0014](ADR-0014-one-authoring-primitive.md): the root node and `appRoot()`.
- [ADR-0049](ADR-0049-composers-configuration-is-the-composer-section-of-prisma-config.md): the `deploy` section.
- [ADR-0069](ADR-0069-template-services-read-their-configuration-from-the-environment.md): template Services read their configuration from the environment.
