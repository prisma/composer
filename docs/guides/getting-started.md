# Getting started

In this guide you build an app of two small servers. `quotes` returns a random quote, and `gateway` asks `quotes` for one and passes it on. You list both servers in one file, run them together on your machine with one command, and deploy them with another.

They are ordinary HTTP servers, with no Composer code in them. In the next guide, [Add a typed contract](add-a-contract.md), you connect them through Composer, so that `quotes` answers only `gateway`. If you already have an app, see [Porting an existing app](#porting-an-existing-app).

## First: give your agent the skill

If a coding agent works on your app, give it the Composer skill. The skill teaches it the API of the version you installed, so it doesn't have to guess. It comes inside `@prisma/composer`, and one command copies it to where your agent reads it. [Step 1](#1-project-setup) installs both.

## What you need

- **Node.js 22.18 or newer on the 22 line, 24.11 or newer on the 24 line, or 26 or newer.** Check with `node --version`. Composer needs a version that runs TypeScript files directly. Older versions stop with `ERR_UNKNOWN_FILE_EXTENSION`.
- **[Bun](https://bun.sh).** Prisma Compute runs Bun, so the servers in this guide use it (`Bun.serve`).
- **[pnpm](https://pnpm.io).** npm works too.

You need a Prisma account only for the last step, the deploy. Prisma Compute, which runs your services, and Prisma Postgres, which hosts databases, are both parts of Prisma Cloud.

## 1. Project setup

Create a directory for the app. Every command in this guide runs in it:

```sh
mkdir hello-composer && cd hello-composer
pnpm init
pnpm pkg set type=module
```

`"type": "module"` tells Node that your `.ts` files are ES modules, which is how Composer loads `prisma.config.ts`. Without it, every Composer command prints a `MODULE_TYPELESS_PACKAGE_JSON` warning.

If you use pnpm 11 or later, create this file before you install anything. Skip it with an older pnpm or with npm:

```yaml
# pnpm-workspace.yaml
allowBuilds:
  esbuild: false
```

Some packages run a build script when they are installed. pnpm 11 and later fail an install until you allow or skip each of these scripts. The packages you install next bring `esbuild`, which has a build script but works without it. `false` tells pnpm to skip the script.

Install the two Composer packages, the Prisma CLI, and TypeScript with the types for Bun:

```sh
pnpm add -E @prisma/composer @prisma/composer-prisma-cloud
pnpm add -D -E prisma
pnpm add -D typescript @types/bun
```

`-E` saves exact versions. Composer is `0.x`, so any release may break, and each `prisma` release works with one exact Composer version. Upgrade them together.

Copy the skill to where your agent reads it, and add a `postinstall` script that copies the matching skill again after every upgrade:

```sh
pnpm prisma skills sync
pnpm pkg set scripts.postinstall="prisma skills sync || exit 0"
```

`|| exit 0` keeps an install without dev dependencies, which has no `prisma` command, from failing. Commit the copies, so that agents have the skills on a fresh clone.

In a monorepo (a pnpm, npm or Yarn workspace), put the `postinstall` script in the `package.json` at the workspace root, and list `prisma` there as a dev dependency, at the version your packages use. It installs the skills of every workspace package. Don't put it in a workspace package's own `package.json`: scripts in several packages run at the same time and can leave the skill copy at the root missing a file. If `prisma` warns with `SKILLS.MEMBER_LEFTOVER`, a workspace package still has something an earlier `prisma` put there: move the script to the root, and delete the other files the warning names, such as old skill copies.

Add a `tsconfig.json`, so that TypeScript can check your code:

```jsonc
// tsconfig.json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "Preserve",
    "moduleResolution": "bundler",
    "moduleDetection": "force",
    "allowImportingTsExtensions": true,
    "noEmit": true,
    "strict": true,
    "skipLibCheck": true,
    "types": ["bun"]
  }
}
```

Add a `.gitignore`, so that installed packages and the files that Composer and your build generate stay out of Git:

```text
# .gitignore
node_modules/
dist/
.prisma/
.prisma-composer/
.alchemy/
```

By the end of this guide, you will have added these files:

```text
hello-composer/
├── prisma.config.ts     # lists the services of the app
├── quotes/
│   └── server.ts
└── gateway/
    └── server.ts
```

## 2. Write the quotes service

`quotes` answers every request with a random quote as JSON. Composer tells each server which port to use in the `PORT` environment variable:

```ts
// quotes/server.ts
const QUOTES = [
  'Simplicity is prerequisite for reliability.',
  'Make it work, make it right, make it fast.',
];

Bun.serve({
  port: Number(process.env.PORT),
  hostname: '0.0.0.0',
  fetch: () => Response.json({ quote: QUOTES[Math.floor(Math.random() * QUOTES.length)] }),
});
```

The host name `0.0.0.0` makes the server accept requests from outside its own machine, which it needs on Prisma Compute.

## 3. Write the gateway service

`gateway` fetches a quote from `quotes` and returns its text. It reads the address of `quotes` from the `QUOTES_URL` environment variable, which Composer sets:

```ts
// gateway/server.ts
const quotesUrl = process.env.QUOTES_URL!;

Bun.serve({
  port: Number(process.env.PORT),
  hostname: '0.0.0.0',
  fetch: async () => {
    const response = await fetch(quotesUrl);
    const { quote } = (await response.json()) as { quote: string };
    return new Response(quote);
  },
});
```

## 4. List the services

`prisma.config.ts` is the file the Prisma CLI reads. Its `deploy` section names the app, `hello-composer`, and lists its services:

```ts
// prisma.config.ts
import { config, service } from '@prisma/composer-prisma-cloud/control';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  deploy: config('hello-composer', {
    quotes: service({ dir: './quotes', install: null, build: null, start: 'bun server.ts' }),
    gateway: service({ dir: './gateway', install: null, build: null, start: 'bun server.ts' }),
  }),
});
```

Each entry says which folder the service is in and which commands install, build and start it. These two servers have no packages to install and nothing to build, because Bun runs TypeScript files directly, so `install` and `build` are `null`.

Every service receives the URL of each service in the list, its own included, in a variable named after its entry. The entry `quotes` becomes `QUOTES_URL`.

Check the types of your code:

```sh
pnpm tsc
```

It prints nothing when it finds no mistakes.

## 5. Run it locally

Start the whole app:

```sh
pnpm prisma dev
```

It prints each step, and then the local URL of each service once both accept requests:

```text
dev: ready
hello-composer.gateway: http://localhost:3001
hello-composer.quotes: http://localhost:3000
```

Each service gets the lowest free port from 3000 up, so your ports can differ. `prisma dev` keeps running in this terminal.

Open a second terminal in the same directory and call `gateway`. `prisma dev url` finds the URL of a running service, so the command works whichever port the service got:

```sh
curl "$(pnpm prisma dev url hello-composer.gateway)"
```

```text
✔ The service hello-composer.gateway is running at http://localhost:3001
Make it work, make it right, make it fast.
```

`prisma dev url` shows the first line in your terminal, and passes only the URL to `curl`. The second line is the answer of `gateway`: one of the two quotes, which it fetched from `quotes`. If the command fails with `DEV.NOT_RUNNING`, start `prisma dev` again in the first terminal.

Now call `quotes` directly:

```sh
curl -i "$(pnpm prisma dev url hello-composer.quotes)"
```

```text
✔ The service hello-composer.quotes is running at http://localhost:3000
HTTP/1.1 200 OK
...
{"quote":"Simplicity is prerequisite for reliability."}
```

`quotes` answers you as well, because it does not check who is calling. The same is true after a deploy: `quotes` gets a public URL and answers anybody who has it. The [next guide](add-a-contract.md) changes that.

`prisma dev` does not watch the folders of these services. After you edit a server, press `Ctrl-C` in the first terminal and run `pnpm prisma dev` again. `prisma dev` does not run a service's `install` command either, so in an app whose services have packages, install those yourself first. [Running locally](running-locally.md) describes the rest of `prisma dev`.

## 6. Deploy it

Stop `prisma dev` with `Ctrl-C`, or use the second terminal. Then sign in to your Prisma account. This opens your browser:

```sh
pnpm prisma auth login
```

In CI, set `PRISMA_SERVICE_TOKEN` instead ([Credentials](deploying.md#credentials)).

If a project named `hello-composer` already holds an app that `prisma deploy` put there, this deploy replaces that app and deletes the databases that were deployed with it. So if `pnpm prisma project list` already shows that name, add `--name <another-name>` to every deploy command of this app.

The first deploy creates the project, and a new project needs a region. This example uses `us-east-1`; [Limitations](https://www.prisma.io/docs/compute/limitations#runtime) lists the others. Deploy the app:

```sh
PRISMA_REGION=us-east-1 pnpm prisma deploy
```

The deploy creates a project named `hello-composer` in your workspace, starts both services in it, and prints their public URLs:

```text
hello-composer.quotes: https://xkw6y4gm2qv8znzygdjwilzz.ewr.prisma.build
hello-composer.gateway: https://y1vs4u8zzy48jfqolxns682d.ewr.prisma.build
✔ Deployed hello-composer to production in 8.6s.
```

Open the URL of `gateway` in your browser, and you get a quote.

Later deploys need no region: `pnpm prisma deploy` updates the same two services. To get a separate copy of the whole app, for example to try out a change, deploy it to another environment:

```sh
pnpm prisma deploy --environment demo
```

The copy has its own services with their own URLs. [Deploying and operating](deploying.md#environments) explains environments.

To remove everything you deployed here, find the project's id with `pnpm prisma project list` and delete the project:

```sh
pnpm prisma project delete <id> --confirm <id>
```

To remove only the `demo` environment, see [Removing an app or an environment](deploying.md#removing-an-app-or-an-environment).

## Porting an existing app

You don't rewrite an app to use it with Composer. The server code you have stays the server. There are two ways to start, and an app uses one of them for all its services:

- **List your services** if they read their settings from environment variables. Their code stays almost as it is.
- **Write your services in Composer code** if you want typed connections between them, or calls that only your own services can make.

You can start with the list and move to Composer code later. The services keep their URLs as long as you keep their names. Move databases and buckets in the same change, or the next deploy deletes them with their data ([Add a typed contract](add-a-contract.md#5-compose-the-app)).

### List your services

Install the packages as in [step 1](#1-project-setup). Then add an entry for each service to `prisma.config.ts`, with the commands you already use:

```ts
// shop/prisma.config.ts
import { config, prismaPostgres, service, variable } from '@prisma/composer-prisma-cloud/control';
import { definePrismaConfig } from 'prisma/config';

export default definePrismaConfig({
  deploy: config('shop', {
    database: prismaPostgres(),
    stripe: variable.secret({ name: 'STRIPE_SECRET_KEY' }),
    api: service({ dir: './api', install: 'npm ci', build: 'npm run build', start: 'node dist/server.js' }),
    web: service({ dir: './web', install: 'npm ci', build: 'npm run build', start: 'npm start' }),
  }),
});
```

Then check four things in the code of each service:

1. Everything it imports is in its own folder or its `node_modules`. The deploy refuses a service that imports a file from elsewhere, such as a shared package of a monorepo; write such an app in Composer code instead.
2. It listens on the port in `PORT`, on the host name `0.0.0.0`.
3. It reads the URL of another service from the variable named after that service's entry: `API_URL` for `api`.
4. It reads its database from the variable named after the database's entry: `DATABASE_URL` for `database`. Composer creates a new, empty database. To create its tables, give `prismaPostgres()` your migration command. To keep the database you have, leave `prismaPostgres()` out and declare its connection string with `variable.secret()`. The name `DATABASE_URL` is reserved, so use another, such as `APP_DATABASE_URL`, and read that one in the service.

A deploy does not upload `.env` files. Declare each other setting that a service reads, such as an API key, with `variable()` or `variable.secret()`, and set its value on Prisma Cloud. Your services read it from `process.env`, as before. A deploy stops while a declared variable has no value, and prints the command that sets it.

Under `prisma dev`, the value comes from your shell. To use the values in `.env`, add `import 'dotenv/config'` as the first line of `prisma.config.ts`, and install `dotenv` if your app doesn't have it.

Then run the app as in [step 5](#5-run-it-locally) and deploy it as in [step 6](#6-deploy-it). Read the warning there about the project's name first. Set the region only for the first deploy: a later deploy with another region replaces your database with a new, empty one.

The reference calls a listed service a template Service. [Template Services](deploying.md#template-services) describes every option, with [databases and buckets](deploying.md#databases-and-buckets) and [variables](deploying.md#variables).

### Write your services in Composer code

[Add a typed contract](add-a-contract.md) shows this way on a small app. The first contract needs a schema library, and so does the first secret or setting that a service reads through Composer: `pnpm add arktype@2`, or another library that [Service input](building-an-app.md#service-input) names.

**A Node/Bun service.** Add a `service.ts` with `compute({ name, deps, build: node({ module, entry }) })` pointing `entry` at your built server file, then make three changes to the server itself:

1. Read the port from `service.port()` (never `process.env`), and bind `0.0.0.0`.
2. Replace every other `process.env` read with what it really is: a field of the service's input schema for config and credentials, or a dependency for anything another service provides. If a value differs per environment and the deploy reads it — an external URL, a sender address — declare it as a field of your root's `input`. If the service reads it at boot, such as a credential, declare a platform variable in your root and pass its value in:

   ```ts
   export default appRoot('shop', ({ provision }) => {
     const apiKey = provision(variable.secret({ name: 'STRIPE_SECRET_KEY' }));
     provision(web, { input: { apiKey } });
   });
   ```

   `variable` comes from `@prisma/composer-prisma-cloud`; `variable({ name })` declares a plain value, `variable.secret({ name })` a secret. You set its value on the platform with `prisma project variable add`. [Building an app § Two ways to get a value](building-an-app.md#two-ways-to-get-a-value) has the how-to-choose table and both shapes.
3. If it talks to Postgres: declare `deps: { db: rawPostgres() }` and build your existing client (`pg`, Bun's `SQL`, whatever you use today) from the injected `db.url` instead of a connection-string env var.

Your build must produce a self-contained entry file — keep your own build if it already does.

**A Next.js app.** Use the `nextjs` build adapter instead of `node`; `next build` with `output: 'standalone'` is the whole build:

```ts
export default compute({
  name: 'web',
  deps: { api: rpc(apiContract) },
  build: nextjs({ module: import.meta.url, appDir: '..' }),
});
```

Add `nextjsBuild()` from `@prisma/composer/nextjs/control` to the deploy config's `extensions`. Any page or server action that calls `service.load()` needs `export const dynamic = 'force-dynamic'`, because the runtime environment doesn't exist at build time.

Locally there is nothing to build: `prisma dev` runs `next dev` for the service, on its URL, with hot reload and its output in your terminal, and `service.load()` and `service.input()` return what they will in production. Drop any `process.env` fallback you kept for plain `next dev` — run the app through `prisma dev` instead. A secret the app reads must be where a `secrets` adapter in `prisma.config.ts` reads it: the shell by default, or `.env.dev` with `dotenv()`; Next's own `.env` loading comes too late ([Dev servers](running-locally.md#dev-servers)). `next build` is only needed for `prisma deploy`. [`examples/storefront-auth`](../../examples/storefront-auth/) is a complete ported-shaped app: a Next.js frontend calling a Bun API service that owns a Postgres.

**More than one service.** Port them into one `module.ts` and replace the URLs they used to reach each other with contracts — that's the payoff: the edges become typed, and every environment (production, staging, tests) gets the wiring for free.

## Where to go next

- [Add a typed contract](add-a-contract.md): let only `gateway` call `quotes`, and have TypeScript check the calls between them.
- [Building an app](building-an-app.md): databases, reusable Modules, scheduled jobs, storage and streams, settings and secrets.
- [Testing](testing.md): unit tests with `mockService`, integration tests with `bootstrapService`.
- [Running locally](running-locally.md): everything `prisma dev` does, and how to read the logs.
- [Deploying and operating](deploying.md): environments, removing an app, CI, and how the app behaves in production.
- [`examples/`](../../examples/): complete apps. Start with [orm-demo](../../examples/orm-demo/), one service and one database, or [store](../../examples/store/), four modules and a Next.js storefront.
