# Releasing

Every package and crate of Spark is released together, at one version, from a
tag. Nothing is published by hand.

1. Make sure `canary` is green, including the end-to-end job.
2. Set the version and date the changelog:

   ```sh
   node scripts/release.ts version 0.1.0
   cargo check --workspace   # updates Cargo.lock
   ```

3. Review the `[0.1.0]` section of `CHANGELOG.md`, commit ("Release 0.1.0"),
   and push.
4. Tag and push the tag:

   ```sh
   git tag v0.1.0
   git push origin v0.1.0
   ```

The `Release` workflow then:

- checks that the tag, every `package.json`, `Cargo.toml` and the changelog
  agree (`node scripts/release.ts check v0.1.0`);
- builds the `spark` server for each platform (macOS on Apple silicon, Linux
  x64 and arm64 with glibc) and checks each binary starts;
- checks that the crates package;
- waits for approval of the `release` environment, then publishes:
  - the platform packages `@jaldis/spark-<platform>`, then `@jaldis/spark`
    (which depends on them) and `@jaldis/create-spark` to npm, with
    provenance;
  - the crates to crates.io in dependency order: `spark-macros`,
    `spark-router`, `spark-transport`, `spark-runtime`, `spark-kv`,
    `spark-build`, `spark-framework`;
  - a GitHub release with the changelog section and the binaries.

Publishing uses trusted publishing on both registries: the workflow proves
who it is with GitHub's OIDC token, so no registry token is stored. Each
registry needs the trusted publisher set up once (repository
`jaldisdev/spark`, workflow `release.yml`, environment `release`), and the
`release` environment should require a reviewer.

## The first release

Both registries set up trusted publishing per package, so only for packages
that exist. The first release publishes with tokens instead, stored as
secrets of the `release` environment:

- `NPM_TOKEN`: a granular npm token that can publish the `@jaldis`
  organisation's packages without two-factor authentication, expiring soon.
- `CARGO_REGISTRY_TOKEN`: a crates.io token with the `publish-new` scope.

Once the release is out, delete both secrets and revoke the tokens, and set
up the trusted publisher for each of the seven crates. Without the secrets,
the workflow publishes through trusted publishing.

npm drops a trusted publisher that is not used within two days of being set
up. So set up the five npm packages' trusted publishers (allowing
`npm publish`, which the workflow runs) right before the second release, and
tag it within those two days.

`workflow_dispatch` runs everything but the publishing, to try a release
without making one.

A version cannot be published twice. If a release fails halfway, fix the cause
and use "Re-run failed jobs": the publishing jobs skip what is already
published. crates.io lets an account publish only a few new crates in a row,
then one every ten minutes, so a release that adds crates may need a re-run
after that wait.
