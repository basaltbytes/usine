# Releasing

[Changesets](https://github.com/changesets/changesets) handles releases: add a changeset for each user-visible change. CI opens a **Version Packages** PR. Merging it stages the changed versions for npm's `latest` dist-tag; an npm maintainer approves them before they become installable. 0.x APIs change without notice.

The repository pins pnpm 11.20.0, which supports [`pnpm stage`](https://pnpm.io/11.x/cli/stage) and OIDC trusted publishing. The `release` job uses `pnpm stage publish -r --tag latest --no-git-checks`. The `next` job runs `pnpm prerelease:publish <run number> <commit sha> <run attempt>` to publish snapshots directly with provenance, so keep **Allow npm publish** enabled on every `@usine` trusted publisher. Both jobs use `release.yml`, the workflow registered with npm.

## API compatibility

`@usine/api` has its own version, which is the API's version, and each version on npm ships the contract as two files: `openapi.json`, the OpenAPI document, and `messages/en.json`, the core's message catalog. The package build writes both, and neither is committed.

On every pull request and push to `main`, the `static` job of CI runs `node scripts/ci/api-compatibility.mjs` after the build. It packs `@usine/api`, downloads the tarball of its `latest` version from npm, and compares the two files, except for `info.version`:

- Before 1.0.0, any difference needs a `minor` bump of `@usine/api`. From 1.0.0, a catalog change needs the bump of its kind: removing a code, removing an argument from an entry's data, or changing an argument's type needs `major`; a new code or a new optional argument needs `minor`; a changed pattern or title alone needs `patch`. Until the check runs `oasdiff breaking` on the document, any difference of the document needs `minor`.
- The bump comes from a pending changeset in `.changeset/` that names `@usine/api`, or, in the **Version Packages** pull request, from the version that `changeset version` wrote.
- A packed tarball without either file fails the check.
- When the latest version on npm ships neither file, as the versions published before the check did, the check passes with a warning: there is nothing to compare with until a version that ships them is published.
- When the registry can't be read after three attempts, the check fails. Run the job again. A pass would let a contract change merge without its bump, unseen.
- When the registry answers HTTP 404 for `@usine/api`, the check fails too: npm publishes the package, so the registry or its mirror is at fault. Check `npm_config_registry`, or run the job again.

When the check fails, it lists the differences and names the bump that they need. If the change of the contract is intended, add a changeset:

```md
---
"@usine/api": minor
---

Describe the change of the contract for the readers of the API.
```

If it isn't, the pull request changed the contract by mistake, for example a schema that a view reuses: change the code back. To run the check locally, build `@usine/api` first:

```sh
pnpm turbo run build --filter=@usine/api
node scripts/ci/api-compatibility.mjs
```

## Approval

After the Version Packages release job succeeds, use a local npm account with publish access and 2FA enabled:

```sh
pnpm stage list
pnpm stage view <stage-id>
pnpm stage approve <stage-id> --otp <code>
```

Review the package name, version, and source commit before approving each stage ID from the release job's output. Approve workspace dependencies before their dependents. You can also review and approve versions in the **Staged Packages** tab on npmjs.com. Approve every package in the release before continuing.

Check that the new version is public and that `latest` points to it. For example, for `@usine/core`:

```sh
curl --fail --silent --show-error https://registry.npmjs.org/@usine%2fcore | jq '."dist-tags".latest'
pnpm view @usine/core@<version> version
```

Rerun only the `release` job of the original Version Packages workflow run. Use `gh run view <run-id> --json jobs` to find its database ID, then:

```sh
gh run rerun <run-id> --job <release-job-id>
gh run watch <run-id> --exit-status
```

The rerun skips versions that npm already exposes. The tag step checks every publishable workspace version against the public npm registry before running `changeset git-tag`. Changesets then pushes the tags and creates GitHub releases. A pending approval skips all tags and releases, and a registry error fails the job. Rerunning the original job preserves the source commit. Stable retries run independently of `next`. Do not run `changeset git-tag` directly or dispatch a new release at a newer commit to finalize an older release.

If a release fails after staging some packages, inspect its stage IDs and approve the valid artifacts before retrying that job. Use `pnpm stage reject <stage-id> --otp <code>` for artifacts that need replacement. The retry stages any versions that are still absent from the public registry; repeat approval and rerun until all versions are public and the GitHub releases exist.

## Snapshot publish retries

Each snapshot uses a version such as `0.4.1-next.312.g1a2b3c4.1.2`: workflow run 312, commit `1a2b3c4`, job run attempt 1, and publish attempt 2. The `next` job retries Sigstore transparency-log 409s and previously staged-version conflicts up to three publish attempts, waiting 15 and 30 seconds before retrying. Each retry versions and rebuilds every published package from the original manifests so workspace dependencies refer to the same snapshot. Provenance remains required on every publish.

After an upload succeeds, the job checks every snapshot version on the public registry for up to ten minutes. It waits 10 seconds after the first check and 5 seconds longer after each later check, up to 30 seconds. The job never republishes a successful upload. If versions are still unavailable after ten minutes, npm has accepted them but does not serve them yet: the job logs `next_publish_slow` with the pending versions, adds a warning annotation and a step summary that name them, and succeeds. Check them later with `pnpm view <package>@<version> version`. Registry errors, unrelated publish errors, and build errors fail the job immediately. Logs report the snapshot versions, retry reason, delay, and final outcome.

Retries use fresh versions because a staged version is occupied but absent from public registry metadata. npm requires interactive authentication to approve or reject it; the job's OIDC credentials cannot perform those operations. Failed attempts can leave partial or staged snapshots. An npm maintainer can inspect and reject abandoned stage IDs with the commands above. This retry policy applies to `next`; stable releases keep the approval procedure above.

## Prereleases

After push CI passes on the tip of `main`, the Release workflow checks for changes since the [published Next app](https://github.com/basaltbytes/usine/releases/tag/desktop-next). Changes to desktop sources, Cargo dependencies, desktop runtime bundling or macOS/Linux packaging, or the generated API fingerprint trigger a release. The workflow publishes npm snapshots under the `next` dist-tag, then builds and signs the macOS and Linux desktop apps from the same commit at the server's version.

The `plan-next` job summarizes why the workflow publishes or skips a build. A failed release leaves unpublished changes eligible for the next successful push. A queued run skips a commit that a newer merge has replaced. See [desktop release planning](../apps/rune/docs/releasing.md#automatic-next-releases) for the comparison and retry rules.

To publish changes that only affect the server or web UI, start a paired Next release manually from `main`.

```sh
gh workflow run release.yml --ref main
```

The dogfood instance upgrades from `next`. Wait for the paired desktop release to finish before upgrading the instance.

## Preview packages

The `Preview packages` workflow (`preview.yml`) builds every public package and uploads it to [pkg.pr.new](https://pkg.pr.new) for each commit on `main` and each pull request from a branch of this repository. It publishes nothing to npm and needs no npm approval. The [pkg.pr.new GitHub App](https://github.com/apps/pkg-pr-new) must be installed on the repository; without it the publish step fails. When pkg.pr.new stores every package but answers with an error, the step passes with a warning.

A preview is addressed by commit or by pull request number:

```sh
pnpm add https://pkg.pr.new/@usine/server@1a2b3c4   # a commit
pnpm add https://pkg.pr.new/@usine/server@1580      # the newest commit of pull request 1580
```

The packages of one preview depend on each other by their pkg.pr.new URLs, so installing `@usine/server` installs the other packages of the same commit. On a pull request, the app comments the install commands and updates the comment on each push.

Use a preview to try a change on an instance before it is merged or released: pin `@usine/server` to the URL in the instance's `package.json`, install, and restart. A preview carries no provenance and its version is the one in the manifest, so don't leave an instance on one: return to the `next` or `latest` version afterwards.
