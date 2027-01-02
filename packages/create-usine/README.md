# create-usine

Scaffolds a local [usine](https://github.com/basaltbytes/usine) instance folder with an exact-pinned `@usine/server` dependency.

Requires Node.js 22.22 or later.

## Usage

During the beta, usine is published as pre-releases, under the `next` tag on npm. Create an instance folder with the starter essential-mode template using npm:

```sh
npm create --yes usine@next my-factory -- --template essential
cd my-factory
# Replace YOUR_ORG/YOUR_REPO in usine.yaml
npm run usine -- up
```

Or with pnpm:

```sh
pnpm create usine@next my-factory --template essential
cd my-factory
# Replace YOUR_ORG/YOUR_REPO in usine.yaml
pnpm usine up
```

By default, pnpm 12 skips versions published in the last 24 hours and installs an older one ([`minimumReleaseAge`](https://pnpm.io/settings/dependency-resolution#minimumreleaseage)). To install a new release on the day it comes out, name its version: `pnpm create usine@<version>`.

### Templates

- `--template empty` (default): creates an empty instance folder that you configure in the web UI on first start.
- `--template essential` (`-t essential`): copies starter `usine.yaml` (essential mode), `agents/developer.md`, and `projects/main/loops/implement-issue.md` files into the folder. Update `YOUR_ORG/YOUR_REPO` in `usine.yaml` before running `usine up`.

### Generated files

The destination folder must be new or empty. `create-usine` writes:

- `package.json` with `@usine/server` pinned to the matching release and a `usine` script
- `.gitignore` excluding `.usine/`, `node_modules/`, and `.env`
- `.env` with mode `0600` for instance environment variables
- `pnpm-workspace.yaml` when you use pnpm; with pnpm 10.26 and later, it skips the install script of `protobufjs`, which usine doesn't need
- starter configuration files when `--template essential` is selected

It then installs dependencies into an isolated lockfile (`npm install --workspaces=false` or `pnpm install`), independent of any parent workspace. If installation fails, rerun that install command inside the created folder.

On the first start, `usine up` imports any starter files into `.usine/runtime.sqlite` (or initializes an empty configuration revision for the `empty` template) and opens GitHub App setup. Store the instance folder on persistent storage and include `.usine/` in backups. Pass `--detach` to run in the background, and use the local script for `status`, `stop`, `restart`, and `sign-in-link`.

## Documentation

- [Quickstart](https://docs.usine.dev/get-started/quickstart/)
- [CLI reference](https://docs.usine.dev/reference/cli/)
- [Run usine locally](https://docs.usine.dev/guides/run-usine-locally/)

## Contributing

Inside the [usine monorepo](https://github.com/basaltbytes/usine), build, type-check, and test `create-usine` from the repository root:

```sh
pnpm exec turbo run build --filter=create-usine
pnpm exec turbo run check --filter=create-usine
pnpm --filter create-usine test
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) for contributor guidelines and open bugs or feature requests on [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)
