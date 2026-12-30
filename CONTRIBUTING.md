# Contributing

Issues and pull requests are in [GitHub Issues](https://github.com/basaltbytes/usine/issues). Coding and writing conventions are in [AGENTS.md](./AGENTS.md). Add a [changeset](https://github.com/changesets/changesets) for each user-visible change; [docs/releasing.md](./docs/releasing.md) describes the release procedure. A change to the API contract also needs a changeset that bumps `@usine/api`, which CI checks; see [API compatibility](./docs/releasing.md#api-compatibility).

## Development

```sh
pnpm install
pnpm build     # turbo: tsc -b per package
pnpm test      # turbo: vitest per package
pnpm check     # typecheck including tests, and check the committed OpenAPI document
pnpm lint      # oxlint
pnpm format    # oxfmt
```

Run `pnpm gate` before you push. It runs lint, formatting checks, Knip, and type checks, fetches `origin/main`, and runs the checks that `scripts/ci/static-checks.mjs` lists. It runs no test: CI runs the tests of every pushed head. Use `pnpm gate --static` to skip the fetch and use your local `origin/main` reference. If a step fails, the gate prints the last 60 lines of output and the path to the full log in `node_modules/.cache/gate/`.

The `static` CI job runs the same list with `node scripts/ci/static-checks.mjs`. To add a check that needs no build and no network, add its name to `staticChecks` in that file, not a step to `ci.yml`.

Keep files under `packages/`, `apps/`, and `tooling/` at 1,000 lines or fewer. Existing longer files have individual limits in `.oxlintrc.json`. In package and server source directories, group files with a shared prefix in a folder named after it, such as `loop/{trigger,matches}.ts`.

Pin download URLs with a version path segment such as `/v1.2.3/`, a `${TOOL_VERSION}` variable, or a SHA-256 digest. Record exceptions by file and URL with a reason in `scripts/ci/download-pins.json`.

Dependency versions in every `package.json` and in the catalogs of `pnpm-workspace.yaml` are exact; record a range that a published package's consumers need, with its reason, in `scripts/ci/exact-versions.json`.

When adding or removing an Effect suppression, update the diagnostic's count in `scripts/ci/effect-suppressions.json`. Remove the entry when its count reaches zero. End each new suppression with `:off -- <reason>`. The gate checks new lines in `git diff origin/main...HEAD`.

When the workspace root is the root of a Git work tree and `CI` is unset, `pnpm install` sets `core.hooksPath` to `.githooks` for the repository. The pre-push hook runs `pnpm gate` and stops the push if a check fails.

The root build, check, and test commands serialize Turborepo tasks to fit attempt containers with at least 6 GiB of memory. Web Vitest uses at most two workers.

Every `check` script type-checks through `scripts/type-check.mjs`, which runs `tsc` with two checkers to limit its memory. Call that script instead of `tsc` in a new package.

Tests import other workspace packages from their `dist`, and the `@usine/server` tests also run its own `dist/main.js`. turbo builds both before it tests. To test one package, run `pnpm turbo run test --filter <package>`; `pnpm --filter <package> test` skips the builds, so it fails or tests stale code until you run `pnpm build`.

The script tests invoke `corepack pnpm` to use the version pinned in `package.json`. Enable Corepack on the test machine; the global pnpm version does not affect these subprocesses.

Published libraries declare `effect` as a peer dependency at the version in the `catalog` of `pnpm-workspace.yaml`. A package that depends on `@effect/platform-node` also depends on `@effect/platform-node-shared` at the catalog version, because the caret range of `@effect/platform-node` can resolve to a release that needs a newer `effect`.

The workspace resolves one `@types/node`, at the version in the `catalog`. Most packages don't declare it and get Node's types from the copy that pnpm hoists, so an override in `pnpm-workspace.yaml` applies the catalog version to every dependency. A package that declares `@types/node` references it as `catalog:`.

The `@usine/api` build writes the OpenAPI document to `packages/api/openapi.json`, and the docs build copies it to `apps/docs/public/openapi.json`; neither file is committed. After an API contract change, rebuild `@usine/api` before you build or run the docs. See the [docs README](apps/docs/README.md#openapi).

SQLite storage fixtures use `tooling/test/sqlite.mts` to select writable `/dev/shm` on Linux when it is mounted as tmpfs. On other hosts, they use the OS temporary directory. Fixtures that execute binaries or Git hooks keep using the OS temporary directory because shared memory can be mounted with `noexec`.

Set `VITEST_MAX_WORKERS=1 pnpm test` to limit Vitest concurrency on a busy worker. Turbo forwards this variable and includes it in the test cache key. To repeat the tests without reading cached results, run `TURBO_CACHE=local:w pnpm test`.

CI runs static checks and root script tests alongside five package test groups covering web, server, engine/orchestrator/durable, executor, and the remaining packages. The `ci` check aggregates their results. Each group runs packages serially, with a 15-minute job limit and a 10-minute test limit. The web and server groups use the Playwright container matching their package version, with browsers and system dependencies preinstalled. The server group installs its CLI tools as root and runs tests as `pwuser` so permission checks run. Pull request pushes cancel earlier runs for the same branch; pushes to `main` finish independently. Turbo caches restore per group and Node version, and only `main` saves them.

The PR suite checks overview response size, task detail, and concurrent overview and desk reads. The fixed 500 ms read budget runs in a separate job on `main`. Local `pnpm test` includes both functional and latency tests. After building, run `pnpm --filter @usine/server exec vitest run --project=server` for the functional suite or `--project=latency` for the timing check.

## Timing-sensitive tests

Add `// @module-tag timing` at the top of a Vitest file that starts a server, a child process, or a browser, or waits in real time. To repeat only one test in a file, give it the option `{ tags: ["timing"] }`. Run `node scripts/ci/test-tags.mjs` to check the required tags. The check follows relative imports through test helpers in the same package outside `src/`. If a helper imports `effect/process` only to stub the spawner, add `// @stub-spawner` to that helper. The check still follows its other imports.

On a pull request, the `flake` job repeats tagged tests in added or modified test files. It skips files whose only change adds or removes the `// @module-tag timing` line. The groups are `web`, `server`, and `node`. Each group runs up to 10 times with no added load and 10 times with one busy worker per CPU. The gate uses the slowest run so far to estimate how many runs fit in 15 minutes. It runs each group at least 3 times, including once under load, unless a test fails. The job summary shows the count when the budget shortens a group.

Three jobs that run at the same time divide the repeats of the `web` group. Each repeat belongs to one job:

| Job   | No added load | Under load |
| ----- | ------------- | ---------- |
| `1/3` | 5             | 3          |
| `2/3` | 5             | 2          |
| `3/3` | 0             | 5          |

The 15 minutes cover the three jobs together. Each job estimates from its own runs which repeats fit, and skips the others. When the budget cuts runs that don't all take equally long, the total can differ from the total of one job. The target for the repeats of each job is 7.5 minutes. A job can take longer, because it can't predict that a run slows down and it always completes its first run.

Each job stops at its first failure. To reproduce a group locally, run `node scripts/ci/flake-gate.mjs web`, `server`, or `node` with `origin/main` up to date. To run the repeats of one `web` job, add its share, such as `1/3`.

At 03:00 UTC, the nightly workflow runs the tagged tests in the package test scripts on `main` twice with no added load and three times under load. It records failing runs in one GitHub issue per test with the `flaky-test` label. You can also run **Nightly timing tests** manually on a branch.

At 04:17 UTC, **Nightly macOS tests** runs on `main`. The `macos` jobs run the server-side test suites, and the `rune` job runs the whole desktop test suite. A manual run starts only the `rune` job, on any branch: `gh workflow run macos-nightly.yml --ref <branch>`.
