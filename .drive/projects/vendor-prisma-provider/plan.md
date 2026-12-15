# Plan

**Spec:** [spec.md](spec.md)

One slice, one pull request. A package that nothing uses yet has no value alone, and the proof that nothing breaks needs the copy and the switch together.

## Slice: Composer deploys with its own copy of the resources

- [x] **1. Copy.** Add `@internal/prisma-provider` with the copied files, a short `Providers.ts` of our own, the licence, and the layering and lint entries. Add the comparison script. Done when the package builds, typechecks, and the script lists only the differences we made.
- [x] **2. Switch.** Every import of `@alchemy.run/prisma` moves to the new package, including tests and the test that reads upstream's error messages. The dependency leaves every manifest, the catalog and the npm resolution check. Done when the touched tests pass and a packed install contains neither package.
- [x] **3. Tests.** Bring over upstream's tests for the copied resources from the matching Alchemy commit, run through the scratch-stack harness, which moves into `@internal/prisma-provider` so the package does not depend on `@internal/lowering`. Done when each copied resource's create, update, replace and delete paths are covered, and a changed type id or `triggers` salt fails a test.
- [x] **4. Docs.** The new decision record, the amendments, the lowering document and the upgrade skill.
- [x] **5. Review.** `/drive-code-review` without the walkthrough, and the upgrade skill tried by a fresh agent.
- [ ] **6. Manual QA** against the real platform: the first three "Done when" conditions in the spec.

## Close-out

- [ ] Check every "Done when" condition.
- [ ] Delete `.drive/projects/vendor-prisma-provider/`.
