# Release notes

Each Composer release has a file here, `v<version>.md`, written in its release pull request. The publish workflow puts it at the top of the release's [GitHub Release](https://github.com/prisma/composer/releases), above GitHub's list of the pull requests merged since the previous release. [ADR-0072](../design/90-decisions/ADR-0072-composer-stays-0x-until-ga-then-follows-prismas-versioning-policy.md) says why.

`pnpm bump-minor` writes the file with one section, `## Breaking changes`, and a placeholder comment. Filled in, it looks like this:

```md
## Breaking changes

- `prisma deploy --stage` is removed. Run `prisma deploy --environment <name>`.
- Deploy state moved to the platform. Destroy each environment with the previous release, then deploy it with this one. Destroying an environment deletes its databases: see [Destroying](https://www.prisma.io/docs/composer/deploying#destroying).
```

List every change since the previous release that can break an app, and what the user does about it. Say when an environment must be destroyed and deployed again. Write "None." when there is none. CI's `check:release-notes` step fails the release pull request while the file is missing, has no text under its headings, or still holds the placeholder.

A pull request may start the next release's file when users should know something before they upgrade that is not a breaking change, or that whoever makes the release could miss. It leaves the placeholder in place. CI refuses only the release pull request, the one that raises the version, while the placeholder is there.
