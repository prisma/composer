# An app where people sign in gets a domain of its own

This is for an app built with [`signing-in.md`](signing-in.md). Set the domain up as "Public URLs" in [`SKILL.md`](SKILL.md) describes, and deploy that alone. Signing in works only at the address in `baseUrl`, so wait until the app answers at the domain, and only then change `module.ts` and deploy again:

```diff
# module.ts
-import { serviceOrigin, variable } from "@prisma/composer-prisma-cloud";
+import { variable } from "@prisma/composer-prisma-cloud";
@@
 import { postgres } from "@prisma/composer-prisma-cloud/orm";
+import { type } from "arktype";
@@
-export default appRoot("gym", ({ environment, provision }) => {
+const input = type({ APP_URL: "string = 'http://localhost:3000'" });
+export default appRoot("gym", { input }, ({ environment, input, provision }) => {
+  const baseUrl = resolve([environment.name, input.APP_URL], ([name, url]) =>
+    name === "production" ? "https://gym.example" : url,
+  );
@@
-    input: { baseUrl: serviceOrigin("gym.app") }, // <appRoot name>.<name in service.ts>
+    input: { baseUrl },
```

Every other environment reads `APP_URL` from the shell or `.env`. For `prisma dev`, set it to what `npx prisma dev url gym.app` prints and start again. For a preview, deploy once, then again with the address that the first deploy printed: `APP_URL=https://… npx prisma deploy --environment <name>`. While it is wrong, signing in answers `403 INVALID_ORIGIN`.
