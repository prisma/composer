# ADR-0076: A brand is one symbol and one type in every installed copy of Composer

```ts
// node.ts: a brand, at run time and in the types
declare global {
  interface PrismaComposerBrands {
    readonly 'prisma:node': unique symbol;
  }
}
const NODE: PrismaComposerBrands['prisma:node'] = brand('prisma:node'); // Symbol.for('prisma:node')

export interface DependencyEnd {
  readonly [NODE]: true;
  readonly [COMPOSER_VERSION]?: ComposerVersion; // '0.48.0'
  // …
}
```

## Decision

A **brand** is a symbol that must mean the same in every installed copy of Composer. There are four uses:

| Use | Examples | What there is at run time |
| --- | --- | --- |
| It marks an object as something Composer made | a node, a value, a pointer, a secret box, a provision need | a property with the symbol as its key |
| It is the key of data that only Composer reads | a value's origin | a property with the symbol as its key |
| It exists only in the types | the data type of a value or a pointer, the version of Composer | nothing |
| It names a kind of provision need ([ADR-0031](ADR-0031-provisioned-param-values-are-a-need-resolved-through-a-target-registry.md)) | the key of an RPC connection | the symbol, as a value |

- **At run time** a brand is `Symbol.for(text)`. JavaScript keeps one symbol per text for the whole process, so what one installed copy of a package made is recognised by another. Code checks the brand, never `instanceof`.
- **In the types** it is a `unique symbol` declared on one global interface, `PrismaComposerBrands`, under the same text. TypeScript merges the declarations of all copies, so every copy names one type. `brand(text)` returns the registered symbol with that type.
- **Each package declares its own brands**, in the module that owns them. The framework lists none of a target's.
- **The interface is for Composer's own packages, and its keys start with `prisma:`.** An extension from another publisher declares its symbols on a global interface of its own, because two things under one key would become one type.
- **A released key never changes its meaning or its text.** Every version that can meet in one program shares it. A new meaning gets a new key.
- **A class that the two packages an app imports export has no private member.** A private member makes a class a different type in every copy, brand or no brand. `hiddenState()` keeps such state beside the instances: `SecretBox`, `ComputeService`, `StreamsClient` and `StreamHandle` use it.

Two **versions** of Composer in one app still fail the type check. Every node type carries its Composer version in a type-only property, so the error on `[COMPOSER_VERSION]` ends with both: `Type '"0.48.0"' is not assignable to type '"0.49.0"'`.

`@prisma/composer-prisma-cloud` contains its own copy of `field()` and `secretString()` for ArkType, bound to the ArkType it depends on, and does not import `@prisma/composer/arktype`.

## Reasoning

**One app often holds two copies of one version of `@prisma/composer`.** ArkType and Zod are optional peer dependencies of it, so pnpm and Yarn install a copy for each version of them that a dependent sees. `@prisma/composer-prisma-cloud` sees the ArkType it depends on, and the app sees its own. An app with ArkType 3, or an older ArkType 2 in its lockfile, therefore has two copies, and so does a workspace whose packages have different versions.

**The run time was already built for that, and the types were not.** TypeScript treats two copies of one version as one package, except when a peer that the package lists differs beside them. Then a `unique symbol` constant is a new type in each copy, and correct code failed with "Property '[NODE]' is missing", which names neither the cause nor a remedy. An app's schema library should not matter to Composer: [ADR-0042](ADR-0042-service-input-is-one-standard-schema.md) lets an app use any Standard Schema library and never looks inside a schema.

**The error used to do one useful job by accident.** It was the only thing that refused two different versions of Composer in one app, a combination nobody tests. Once the brands are shared, something has to say so on purpose, and it can now name the versions. The property is type-only because nothing at run time reads it: a node still holds `true` under its brand.

**Helpers and the schemas they go into must share one ArkType.** `email()` and `auth()` build their input schemas with the Prisma Cloud package's ArkType. With `field()` from `@prisma/composer/arktype`, which uses the app's, importing either module failed as soon as the two majors met in one schema. What crosses between the copies is a pointer or a secret box, and those are recognised by their brands.

**The version check fits exact versions.** While Composer is `0.x`, an application lists its Composer packages at one exact version ([ADR-0072](ADR-0072-composer-stays-0x-until-ga-then-follows-prismas-versioning-policy.md)), so any difference is a mistake. From GA an application may use ranges, and two patch releases that work together would then fail the type check. This has to be decided again before the first GA release.

## Limits

- **A contract from a second copy of the package that defines it is refused at Load.** An RPC contract is satisfied only by the same object. If the app's root provisions `email()` from one copy of `@prisma/composer-prisma-cloud` and a service gets `emailSender()` from another, the types fit and Load says "The deps for "shop.signup.email" do not satisfy the slot's required contract." Two copies of that package arise when its own peers differ between workspace packages, for example when only one of them lists `ws`. This is older than this record.
- **`secretString()` needs the ArkType that its schema uses.** `field()` is built from the schema it is given, so it always uses the app's ArkType. `secretString()` gets no schema and uses the ArkType that its copy of Composer sees. In a workspace where npm, Bun, or pnpm with `nodeLinker: hoisted` installs one Composer, a service with another version of ArkType mixes the two in one schema. If Composer sees ArkType 3 and the service has 2, ArkType 2 throws when the schema is defined: "Cannot read properties of undefined (reading 'shell')". If both are releases of ArkType 2, it can confuse their checks, because each release numbers its checks from one, by kind. What that did in our trials, in a small share of the schemas:
  - `secretString()` by itself, also as an optional key or in a nested object, refused every plain string. It is an `instanceof` check for that reason: it can only be confused with another `instanceof` check, and those all refuse a string. It can accept what the other check accepts, and did accept a plain array.
  - `secretString()` with `.or()` or `.array()` accepted a plain value, and an error printed one. Those methods add checks of other kinds.
  - Every form refused a real secret at times.

  Nothing in Composer can detect such a schema: it never looks inside one, and two releases of ArkType 2 in one process are normal with pnpm. One version of ArkType in the workspace is what prevents all of it.
- **A package that writes declaration files needs one copy of Composer, or annotations.** When a package has two copies, pnpm nests the one that `@prisma/composer-prisma-cloud` sees, and TypeScript refuses to write an inferred type from a nested package into a declaration file: "The inferred type of 'default' cannot be named without a reference to 'DependencyEnd'" (TS2883). It is TypeScript's rule for any nested package, and Composer 0.47.0 gave the same error. Annotate the export, or install the version of ArkType that `@prisma/composer-prisma-cloud` gets.
- **The `prisma` CLI needs the project's copy.** `prisma dev` and `prisma deploy` refuse to run (`CLI.SECOND_PACKAGE_COPY`) when the `prisma` that runs has another copy of `@prisma/composer` than the project. In a pnpm workspace with `prisma` in the root and ArkType only in the packages it does. Install `prisma` in the package that holds `prisma.config.ts`.

## Consequences

- If a released declaration file used a brand without declaring it, the brand would be `any`, everything would fit it, and `skipLibCheck` would hide that. `scripts/check-schema-library-versions.mjs` checks the packed declaration files for it, type-checks code that must not fit, and installs an app with two versions of ArkType with each package manager.
- `scripts/set-version.ts` writes the version type with the manifests, and `check:publish-deps` compares the two in what is about to be published. A preview build keeps the version of the last release, so its version type also gets the commit.
- When a schema transforms something, ArkType writes out every object in its inferred type member by member, except a class with a private member. So `typeof schema.infer` shows a secret field as an object with the members of `SecretBox` where it used to show `SecretBox<string>`, and an app's own type that walks such a type now walks into the secret. The object fits `SecretString` both ways. `service.input()` still gives a `SecretBox`, because `InputValueOf` names it again, and `ModuleInput` stops at a secret. The type of the box's key, `SECRET_BOX`, is exported, so that a package can write the inferred type into its declaration files.
- An extension that implements a node interface as a class declares `[COMPOSER_VERSION]` beside `[NODE]`. Without it, its nodes are accepted by any version.
- `@prisma/composer-prisma-cloud` still takes `@prisma/composer` as a regular dependency, although [ADR-0016](ADR-0016-a-module-has-the-same-boundary-as-a-service.md) asks a module from another publisher to declare it as a peer. As a peer, it would make pnpm install one copy of the Prisma Cloud package per version of ArkType in a workspace, where there is one today, and two copies meet the first limit above. The type check does what the peer would do for versions.

## Alternatives considered

- **Take `@prisma/composer` as a peer of `@prisma/composer-prisma-cloud`.** Rejected for now: it gives one copy in an app of one package, but not in a workspace with two versions of ArkType, and `email()` and `auth()` would then fail to load with ArkType 3 under every package manager.
- **Register `SecretBox` with ArkType's own hook for types it should not write out**, `ArkEnv.prototypes`. Tried: it works until an app registers a type of its own the same way. ArkType reads the return type of one global method, so only one of the two registrations counts, and the other is lost without an error.
- **String keys, as Standard Schema's `~standard`.** Rejected: the types would name a key that is not there, or the brands would show up in `Object.keys` and `JSON.stringify`.
- **Move the ArkType and Zod helpers into packages of their own**, so that `@prisma/composer` has no schema library as a peer. Rejected: two more packages to install and explain, against [ADR-0027](ADR-0027-two-packages-compose-and-compose-prisma-cloud.md), and every import of the helpers changes.
- **The version as the value of the node brand**, `readonly [NODE]: '0.48.0'`. Rejected: the type would state a value the object does not hold, and an extension's class that writes `true` would stop compiling.
- **The version in the brand's key.** Rejected: the error stays "Property '[NODE]' is missing".
- **Ask users to align the versions of their schema library.** Rejected: it is a workaround for our own defect.

## Related

- [ADR-0042](ADR-0042-service-input-is-one-standard-schema.md): any Standard Schema library.
- [ADR-0016](ADR-0016-a-module-has-the-same-boundary-as-a-service.md): how a module from another publisher declares Composer.
- [ADR-0046](ADR-0046-the-orm-facade-is-a-peer-dependency.md): why the ORM is a peer.
- [ADR-0072](ADR-0072-composer-stays-0x-until-ga-then-follows-prismas-versioning-policy.md): exact versions until GA.
