# Release process

Switchyard publishes one public npm package: `@vepando/switchyard`.

The internal workspaces remain separate for ownership and testing, but are bundled into the public package during `npm run build` and are marked private to prevent accidental publication.

## One-time npm setup

In the npm package settings for `@vepando/switchyard`, configure a GitHub Actions trusted publisher with:

- Organization or user: `LeonardSEO`
- Repository: `switchyard`
- Workflow: `release.yml`
- Allowed action: enable direct `npm publish`

The workflow uses OpenID Connect and `id-token: write`; it does not require a long-lived `NPM_TOKEN` secret.

## Publish a release

1. Update the version in the root `package.json`, `packages/adapter-pi/package.json`, `plugins/omp/package.json` (also its `@vepando/switchyard` dependency), and `.omp-plugin/marketplace.json`. A test fails when the OMP plugin differs from the root version.
2. Run `npm run build`, `npm run typecheck`, `npm test`, `npm run check:live`, and `npm run pack:check`.
3. Merge the release commit to `main`.
4. Create a GitHub Release targeting that commit with tag `vX.Y.Z` right away: the OMP marketplace reads `main` and cannot install the new version until npm has it.

Publishing the GitHub Release triggers npm publishing. The workflow stops if the Git tag does not exactly match the public package version, preventing a lower or unrelated tag from publishing a newer commit.

Do not manually create a second version tag for the same commit. Existing historical tags should remain immutable; document mistakes in release notes instead of moving published tags.
