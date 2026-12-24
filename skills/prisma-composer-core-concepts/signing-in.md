# People sign in, or only some people may see something

Don't write a login, a password table or a session cookie. The `auth` module does all of it (it runs Better Auth), and it runs on your machine under `prisma dev`. This page is one whole path through it for a Next.js app made by `npm create prisma` with PostgreSQL. In another framework the same calls apply; the differences are at the end of step 3.

## 1. Settle this with the owner first

**First: does anybody but the owner need an account?** If people only look up something of their own that isn't sensitive, such as a booking, and the owner didn't ask for accounts or a password, a private link is enough. If they did ask, build accounts; don't talk them into a link.

The link is safe only like this: a token of 16 random bytes (`crypto.getRandomValues(new Uint8Array(16))`), never a row's number. The page finds the data by the token alone and shows one person's data. Give the page `robots: { index: false }` and `referrer: "no-referrer"` in its metadata. To withdraw a link, replace the token. Send it through a channel the business already uses with that person. **Never build a page where one types an email address or a phone number and gets the link or the data:** anybody can type somebody else's. Don't use a link for payment or health data. The owner's own pages, such as one with all bookings, still need signing in: follow the first case below, without `addMember` and its form, and keep "New link" for the owner.

**Otherwise ask the owner, and wait for the answer, before you write any code: "Who may get in: only people you add yourself, people who ask and you say yes to, or everybody who signs up?"** The answer decides who sees what. Only if nobody can answer you, build the first and say so: it lets in nobody by mistake, and opening it later is a small change.

- **Only people the owner adds** (members, staff): follow steps 2 to 5 and 7. The app sends no mail.
- **People ask, and the owner says yes:** the same, and step 6. The app still sends no mail.
- **Everybody who signs up,** such as customers who come back and manage what they ordered: use `auth()` without `signUp: "closed"`, as [the module's README](https://github.com/prisma/composer/blob/main/packages/1-prisma-cloud/2-shared-modules/auth/README.md) describes it, and follow steps 3 to 5 and 7 for the rest and for who may do what. The app has to send mail, so the owner needs an account with an email provider, and a domain of their own to send from. Make a person's `Member` row, with `role: "member"`, at their first visit. **The owner's account never comes from signing up, but from `ensureFirstOperator()`.** An account doesn't make somebody a member: if only members may see something, it is one of the first two.

## 2. What it adds

Two services (`auth` and `email`) and a small database for mail. You write none of them. The accounts' tables go into the app's database, beside your own. You set two secrets: the owner's first password, and a key for sending mail, which can be any text while the app sends none.

## 3. Wire it

Below, the app is called `gym`. Use the name that is already in your `module.ts`, also in `serviceOrigin("gym.app")`, and the owner's real email address. Keep what your files already have beside this. Install the schema library: `npm install arktype@2`. Then change `prisma.config.ts`:

```diff
# prisma.config.ts
 import { defineConfig as composer } from "@prisma/composer/config";
+import authPack from "@prisma/composer-prisma-cloud/auth/pack";
@@
   orm: ormConfig({
+    extensions: [authPack],
```

`src/prisma/db.ts` makes a client in two places, and both need the extension:

```diff
# src/prisma/db.ts
 import postgres from "@prisma/orm-postgres/runtime";
+import authRuntime from "@prisma/composer-prisma-cloud/auth/runtime";
@@
-  if (database) return database.client;
+  if (database) return database.clientWith({ extensions: [authRuntime] });
@@
-  if (url) return postgres({ contract, url });
+  if (url) return postgres({ contract, url, extensions: [authRuntime] });
```

```ts
// module.ts
import { appRoot, resolve } from "@prisma/composer";
import { serviceOrigin, variable } from "@prisma/composer-prisma-cloud";
import { auth } from "@prisma/composer-prisma-cloud/auth";
import { email } from "@prisma/composer-prisma-cloud/email";
import { postgres } from "@prisma/composer-prisma-cloud/orm";
import app from "./service.ts";
import { appContract } from "./src/prisma/composer.ts";

export default appRoot("gym", ({ environment, provision }) => {
  const database = provision(
    postgres({
      name: "database",
      contract: appContract,
      config: "./prisma.config.ts",
      targetRef: resolve([environment.name], ([name]) =>
        name === "production" ? "production" : "@contract",
      ),
    }),
    { id: "database" },
  );
  const mail = provision(email(), {
    id: "mail",
    input: {
      deliveryMode: "none", // Mail is stored and never sent.
      from: "gym@example.com",
      deliveryCredential: provision(variable.secret({ name: "EMAIL_DELIVERY_CREDENTIAL" })),
    },
  });
  const identity = provision(auth({ signUp: "closed" }), {
    id: "auth",
    deps: { db: database, email: mail.send },
    input: { baseUrl: serviceOrigin("gym.app") }, // <appRoot name>.<name in service.ts>
  });
  provision(app, {
    deps: { database, authProxy: identity.api, authApi: identity.api, authAdmin: identity.admin, outbox: mail.outbox },
    input: {
      ownerEmail: "owner@example.com",
      ownerPassword: provision(variable.secret({ name: "OWNER_PASSWORD" })),
    },
  });
});
```

```ts
// service.ts
import { secretString } from "@prisma/composer/arktype";
import { rawHttp } from "@prisma/composer/http";
import nextjs from "@prisma/composer/nextjs";
import { rpc } from "@prisma/composer/service-rpc";
import { compute } from "@prisma/composer-prisma-cloud";
import { authAdminContract, authProxy } from "@prisma/composer-prisma-cloud/auth";
import { emailOutboxContract } from "@prisma/composer-prisma-cloud/email";
import { postgres } from "@prisma/composer-prisma-cloud/orm";
import { type } from "arktype";

import { appContract } from "./src/prisma/composer.ts";

export default compute({
  name: "app",
  deps: {
    database: postgres(appContract),
    authProxy: authProxy(),
    authApi: rawHttp(),
    authAdmin: rpc(authAdminContract),
    outbox: rpc(emailOutboxContract),
  },
  input: type({ ownerEmail: "string", ownerPassword: secretString() }),
  build: nextjs({ module: import.meta.url, appDir: "." }),
});
```

```ts
// src/app/api/auth/[...all]/route.ts
import service from "../../../../../service.ts";

export const dynamic = "force-dynamic";
// `load()` stays inside the function: a build imports this file without a deployment.
const forward = (request: Request) => service.load().authProxy(request);
export { forward as GET, forward as POST };
```

This service can now act on every account and read every link. If your app has a service of its own for operators, wire `authAdmin` and `outbox` there instead.

**The table that says who may do what.** Add it to `src/prisma/contract.prisma`, and point your own tables at `Member`. The template's `User` is a sample, not an account: don't use it for signing in. Its home page shows those samples to everybody, so replace them as the project's `README.md` describes.

```prisma
// src/prisma/contract.prisma, at the end
model Member {
  id     Int            @id @default(autoincrement())
  user   auth:auth.User @relation(fields: [userId], references: [id], onDelete: Cascade)
  userId String         @unique
  name   String
  email  String
  role   String
}
```

Then, with the directory that the second command prints:

```sh
npm run contract:emit
npx prisma migration plan --name accounts --from production
npx prisma migration ref set production <directory>
# The two secrets, in a file that git ignores:
node -e 'console.log(`\nEMAIL_DELIVERY_CREDENTIAL="unused"\nOWNER_PASSWORD="${crypto.randomBytes(18).toString("base64url")}"`)' >> .env
# Commit migrations/, with the new migrations/auth/ in it.
```

**Another framework:** `service.ts` keeps its own `build`. Send every request whose path starts with `/api/auth/` to `service.load().authProxy(request)`, which takes a `Request` and returns a `Response`. In `session.ts` below, read the cookie from your request, and answer with your framework's redirect and 404.

## 4. Who is signed in, and who may do what

```ts
// src/lib/session.ts
import { type } from "arktype";
import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";

import service from "../../service.ts";
import { db } from "../prisma/db.ts";

const sessionAnswer = type({ user: { id: "string", name: "string", email: "string" } }).or("null");

async function signedInUser() {
  const cookie = (await headers()).get("cookie");
  if (!cookie) return null;
  const { authApi } = service.load();
  const path = "/api/auth/get-session?disableRefresh=true";
  const response = await authApi.fetch(path, { headers: { cookie } });
  // A failed check doesn't mean "signed out", so it must not lead to the sign-in page.
  if (!response.ok) throw new Error(`The session check answered ${response.status}`);
  return sessionAnswer.assert(await response.json())?.user ?? null;
}

export async function requireMember() {
  const user = await signedInUser();
  if (!user) redirect("/sign-in");
  const member = await db.orm.public.Member.first({ userId: user.id });
  if (member?.role !== "member" && member?.role !== "operator") notFound();
  return member;
}

export async function requireOperator() {
  const member = await requireMember();
  if (member.role !== "operator") notFound();
  return member;
}
```

**Call one of the two first in every page, every server action and every route handler** that isn't for everybody. A check in a layout, or only in the page, protects nothing: anybody can call a server action directly. Take the person from what the function returns, never from the form or the address bar, and put it into each query, so that nobody reads somebody else's row by changing a number: `db.orm.public.Booking.first({ id, memberId: member.id })`.

```ts
// src/lib/accounts.ts
import { type } from "arktype";

import service from "../../service.ts";
import { db } from "../prisma/db.ts";

type Account = { email: string; name: string; role: "member" | "operator"; password?: string };
export type LinkResult = { link?: string; message: string };

const emailAddress = type("string.email");
/** Replaces any account with this address, so that only whoever gets the link chooses its password. */
async function createAccount({ email, name, role, password }: Account) {
  const { authAdmin } = service.load();
  const { user: old } = await authAdmin.findUser({ email });
  if (old) await authAdmin.removeUser({ userId: old.id });
  const { user } = await authAdmin.createUser({ email, name, password, emailVerified: true });
  await db.orm.public.Member.create({ userId: user.id, email: user.email, name, role });
  return user.email;
}

/** Adds somebody, and gives the link with which they choose their password. */
export async function addAccount(account: Account): Promise<LinkResult> {
  if (!emailAddress.allows(account.email)) return { message: "This is not an email address." };
  const { user } = await service.load().authAdmin.findUser({ email: account.email });
  if (user && (await db.orm.public.Member.first({ userId: user.id })))
    return { message: "This person already has an account. Use “New link”." };
  return passwordLink(await createAccount(account));
}

export async function ensureFirstOperator() {
  if (await db.orm.public.Member.first({ role: "operator" })) return;
  const { ownerEmail: email, ownerPassword } = service.input();
  await createAccount({ email, name: "Owner", role: "operator", password: ownerPassword.expose() });
}

/** Whoever has the link can take over the account, so only an operator's action may call this. */
export async function passwordLink(email: string): Promise<LinkResult> {
  const { authApi, outbox } = service.load();
  const request = crypto.randomUUID();
  const response = await authApi.fetch("/api/auth/request-password-reset", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, redirectTo: `/choose-password?request=${request}` }),
  });
  if (response.status === 429) return { message: "Wait a minute, then press “New link”." };
  if (!response.ok) throw new Error(`The password link request answered ${response.status}`);
  const { emails } = await outbox.listEmails({ to: email, templateId: "passwordReset", limit: 10 });
  const link = emails.find(({ text }) => text?.includes(request))?.text;
  if (!link) throw new Error("The password link was not stored");
  return { link, message: `Send this link to ${email}. It works once, for an hour.` };
}
```

The operator adds a person without a password and gets a link, with which that person chooses their own. A forgotten password goes the same way. **`emailVerified: true` says that somebody you trust knows this address.** Never call `addAccount`, `createUser` or `setEmailVerified` from a page that is open to everybody: whoever types the owner's address first would become the owner. Never decide who somebody is by comparing email addresses either, also not a verified one: use `userId`. **Changing a role, or shutting somebody out** (`banUser`, step 7), each needs an action of its own that finds the member by `id`. Both must refuse the operator's own row: if the only operator is shut out, nobody can let them in again.

```ts
// src/app/members/actions.ts
"use server";

import { revalidatePath } from "next/cache";

import { addAccount, type LinkResult, passwordLink } from "../../lib/accounts.ts";
import { requireOperator } from "../../lib/session.ts";
import { db } from "../../prisma/db.ts";

export async function addMember(_: LinkResult | null, form: FormData): Promise<LinkResult> {
  await requireOperator();
  const [name, email] = ["name", "email"].map((field) => String(form.get(field)).trim());
  const role = form.get("role") === "operator" ? "operator" : "member";
  const result = await addAccount({ email, name, role });
  revalidatePath("/members");
  return result;
}

export async function newLink(_: LinkResult | null, form: FormData): Promise<LinkResult> {
  await requireOperator();
  const member = await db.orm.public.Member.first({ id: Number(form.get("id")) });
  return member ? passwordLink(member.email) : { message: "This person has no account." };
}
```

Now write these pages. Each has `export const dynamic = "force-dynamic"`. The forms that post to `/api/auth/…` are client components, and send JSON with `fetch`:

- **`/sign-in`:** calls `await ensureFirstOperator()` first, so the owner's account exists before anybody signs in. The form posts `{ email, password }` to `/api/auth/sign-in/email`. `200`: go to `/` with `window.location.assign`. `401`: wrong email or password. `429`: wait ten seconds. Anything else: show the answer's `message`. Say below it whom to ask for a new link.
- **`/choose-password`:** reads `token` from the address. The form posts `{ token, newPassword }` (8 to 128 characters) to `/api/auth/reset-password`, then goes to `/sign-in`. No token, or `400`: the link was used or is too old, ask for a new one.
- **`/members`:** calls `await requireOperator()` first. It lists the members, each with a "New link" form (`newLink`, with a hidden `id`), and has a form for `addMember` (`name`, `email`, `role`). Use `useActionState` in a client component, and show `message` and `link` to copy.
- **On every page for signed-in people:** a "Sign out" button that posts `{}` to `/api/auth/sign-out`, and `useEffect(() => void fetch("/api/auth/get-session"), [])`. That request keeps people signed in. Without it, everybody is signed out seven days after signing in.

The owner signs in with `OWNER_PASSWORD`, then makes a "New link" for themselves and chooses their own. Keep `OWNER_PASSWORD` secret after that too: if no operator is left, for example because the only one deleted their account, the next visit to `/sign-in` makes the owner's account again with it. Advise a second operator: with only one, nobody can make a link when that person forgets their password. The way out is then to ask for a link without signing in, with `curl -H 'content-type: application/json' -d '{"email":"<address>","redirectTo":"/choose-password"}' <the app's address>/api/auth/request-password-reset`, and to read it from the mail database with the last command of step 5. Online, give that command the connection string of `gym.mail.db` from the Prisma Console, instead of `$(npx prisma dev url gym.mail.db)`.

## 5. Try it

Run `npm run dev:composer -- --detach`, not `npm run dev`, which has no accounts. `npx prisma dev url gym.app` prints the address, and `npx prisma dev stop` stops it. Try all of these, and wait ten seconds after three sign-ins and a minute after three links, because everybody shares one limit here. Online, each visitor has their own limit for signing in, but all operators together can still make only three links a minute:

| Do | Expect |
| --- | --- |
| Open `/` signed out | the sign-in page |
| Sign in as the owner with a wrong password, then with `OWNER_PASSWORD` | refused, then in |
| Add a member, open the link in a private window, choose a password, sign in | in as the member |
| Open the same link again and choose another password | refused |
| As the member, open `/members`, and send its form (copy the owner's request with the member's cookie) | 404 both times, nobody added |
| As the member, ask for a row of somebody else's | 404 |
| Add the member again, then your own address, then `ann@example` | twice "already has an account" and no role changes, then "This is not an email address" |
| Post an address and a password to `/api/auth/sign-up/email` | `400 EMAIL_PASSWORD_SIGN_UP_DISABLED` |
| `npx prisma dev stop`, start again, open `/sign-in` | the same people, nobody twice |

All mail is stored in the database `gym.mail.db`. This prints the newest link for one address, under `prisma dev`:

```sh
node -e 'const c = new (require("pg").Client)(process.argv[1]); c.connect().then(() => c.query("select text from emails where $1 = any(to_addrs) order by created_at desc limit 1", [process.argv[2].toLowerCase()])).then((r) => { console.log(r.rows[0]?.text); return c.end(); })' "$(npx prisma dev url gym.mail.db)" ann@example.com
```

## 6. People ask, and the owner says yes

A public page `/request-account`, to which `/sign-in` links, takes a name and an email address, and stores them. It makes no account, asks for no password and sends nothing. So only whoever gets the link chooses a password. Plan the migration for its table as in step 3, under another name.

```prisma
// src/prisma/contract.prisma, also at the end
model AccountRequest {
  id    Int    @id @default(autoincrement())
  name  String
  email String @unique
}
```

```ts
// src/app/request-account/actions.ts
"use server";

import { type } from "arktype";
import { db } from "../../prisma/db.ts";

const emailAddress = type("string.email");

export async function requestAccount(_: string | null, form: FormData): Promise<string> {
  const [name, email] = ["name", "email"].map((field) => String(form.get(field)).trim());
  // Anybody can send this form, as often as they like: without limits, a script fills the database.
  if (!name || name.length > 100 || email.length > 254) return "Give a name and an address, not too long.";
  if (!emailAddress.allows(email)) return "This is not an email address.";
  const requests = db.orm.public.AccountRequest;
  const { waiting } = await requests.aggregate((all) => ({ waiting: all.count() }));
  if (waiting >= 200) return "We can't take requests just now. Please ask us directly.";
  const create = { name, email: email.toLowerCase() };
  await requests.upsert({ create, update: {}, conflictOn: ["email"] });
  // The same answer for everybody: it must not tell who has an account.
  return "Thank you. When we say yes, you get a link by email.";
}
```

On `/members`, list the requests with name and address, each with a form for "Approve" (`approve`, a hidden `id`) and one for "Refuse", an operators' action that deletes the request. Show the `message` and `link` of `approve` outside the list, because the request disappears from it. Below the list, a "Delete all requests" button is for the day a script has filled it: an operators' action with `db.orm.public.AccountRequest.where((request) => request.id.gt(0)).deleteAll()`. **Tell the owner:** approve only an address that you know belongs to that person. Anybody can type any name. If you don't know the address, ask them in a way you already use. Send the link to exactly that address, never to a phone number or another address that comes with the request. The link lasts an hour, so approve when the person is likely to read their mail. If it is too old, send them a "New link".

Add this to `src/app/members/actions.ts`:

```ts
export async function approve(_: LinkResult | null, form: FormData): Promise<LinkResult> {
  await requireOperator();
  const id = Number(form.get("id"));
  const request = await db.orm.public.AccountRequest.first({ id });
  if (!request) return { message: "Nobody is waiting here any more." };
  const result = await addAccount({ name: request.name, email: request.email, role: "member" });
  await db.orm.public.AccountRequest.where({ id }).deleteFirst();
  revalidatePath("/members");
  return result;
}
```

If the app sends mail one day (`deliveryMode`), the link also goes out by itself. Try it: ask, approve, open the link, choose a password, sign in. Then ask with the owner's address: the page gives the same answer, and "Approve" changes nobody.

## 7. Before it goes online

- **Secrets.** The deploy copies nothing from `.env`. The first one stops, and prints a `prisma project variable add` command for `OWNER_PASSWORD` and `EMAIL_DELIVERY_CREDENTIAL`. Run it with a newly generated password, give that to the owner, and deploy again. Both must stay set.
- **Nothing in front of `/api/auth/*`,** such as a CDN: all visitors would share one limit of three sign-ins in ten seconds, and one of them could keep out the rest.
- **Somebody must not get in any more:** `authAdmin.banUser({ userId })`, from an operators' action. It ends their sessions, keeps their data, and signing in then answers `403 BANNED_USER`. `unbanUser` undoes it.
- **Deleting an account** deletes the `Member` row (`Cascade`), and what points at it by its own `onDelete`. An operators' action does it with `authAdmin.removeUser({ userId })`. **Any signed-in person can also do it to their own account,** through `/api/auth/delete-user`, without a button in your app. Give rows that the business must keep, such as payments, a relation to `Member` with `onDelete: Restrict`, which refuses the deletion. Somebody who tries it themselves then gets an error and loses their password: a new link lets them in again.
- **Privacy notice:** the address (IP) from which somebody signs in is stored with their session.
- **A domain of your own,** now or later: signing in breaks unless you follow [`signing-in-own-domain.md`](signing-in-own-domain.md).

Everything else the module does (magic links, tokens for an API) is in its [README](https://github.com/prisma/composer/blob/main/packages/1-prisma-cloud/2-shared-modules/auth/README.md), and mail in [the email module's](https://github.com/prisma/composer/blob/main/packages/1-prisma-cloud/2-shared-modules/email/README.md).
