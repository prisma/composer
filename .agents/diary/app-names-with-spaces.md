# App names with spaces

- **Unrelated bug:** `assertAppName` accepts upper-case letters (`Shop2`), but the platform's `POST /v1/projects` allows only lower-case letters, digits, `-` and `_` in `logicalId`. The first deploy of a new app with such a name fails when `resolveProject` creates the Project (`packages/1-prisma-cloud/0-lowering/lowering/src/container.ts`), not at Load. Core can't refuse it, because apps in existing Projects use such names; the target could, before it creates the Project.
- **Out of scope:** Projects whose display name has other punctuation (`Sampo's app`, `a & b`, accented letters) are still refused, and so are ones that make a database's Connection address longer than 52 characters. Only names with spaces were reported.
