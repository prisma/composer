# Letting someone try a change before release

Someone who wants to try a change before release often can't run the app: they may have nothing but your messages. So plan the copy as part of the work. When the change is built, deploy it to a new environment, which leaves production's services and data alone, and make your first report one they can act on. Commands to run, a `localhost` address or a path to a file on your machine stop them, and each one costs them another message.

If they work on the code and run the app themselves, `prisma dev` is enough, unless they ask for a link or a copy; see "Local development" in `SKILL.md`. If you can't tell, plan the online copy and say in your report that you made it.

Make the copy with `prisma deploy --environment <new name>`. In a project where Prisma builds every push, a pushed branch is better, because deleting it later removes the copy. Take that way when `prisma build list` (with `--project <id or name>` unless the directory is linked) shows recent builds with the source `webhook`, and the user has agreed to a push. Push a new branch, never the default one, which deploys production. The environment gets the branch's name. Wait until `prisma build list` shows that the branch's build succeeded; if none appears within a few minutes, use `prisma deploy`. The push is the first deploy, so do what has to come before it first.

Either way, `prisma deploy list --environment <name>` shows the URL. If the project has another name than the app's root, add `--name <project name>` to both commands; without it, `prisma deploy` creates a second project.

Neither way gives the person a sign-in or data. That part is yours.

If the ORM's `targetRef` uses the environment's name, commit a ref for the new name first (see "Databases and migrations" in `SKILL.md`).

## What they need

1. **The URL** of the service they open.
2. **A sign-in**, if the app has one, with the username and password written in the message. The databases are new, so accounts stored in production's don't exist there. Make up a password for this copy; production's, or one from `.env`, would hand out a real credential, and the person may not know it anyway. If the app creates its first user from a platform variable, set that variable before the first deploy, because the app may read it only once. A new environment normally receives the `preview` variable group, which others share: when that group already holds the variable, give this environment its own group (see "Values that differ per environment" in `SKILL.md`). No command shows a stored value again, so save the password until you have sent it, and copy it from there into the message.
3. **Made-up data** that shows the change on the page they land on after signing in, or one obvious click from it. Look at what that page shows by default, such as today's items or the newest ones, and make the data fit. Enter it through the app. Write what the app can't enter, such as a record with a past date, to this environment's database: `prisma postgres connection create @<environment>:<address> --name <name> --json` prints a connection string, which is a secret and stays out of the message. Data about real people doesn't belong in a copy whose URL gets passed around.

Then do what they will do: open the URL, sign in with that password, and find the change without typing an address. What stops you would stop them.

## Afterwards

Say in the message that the copy stays online until it is removed. When the change is released or dropped, remove it: delete its branch on GitHub if a push made it, otherwise see "Destroying one environment" in `SKILL.md`. Then delete a variable group you made for it with `prisma project variable group delete <name> --confirm <name>`, and say that the URL has stopped working. In a project connected to GitHub or Vercel, the platform may remove the copy by itself after a few days without a build, even while someone is trying it. Deploying again brings it back with empty databases.
