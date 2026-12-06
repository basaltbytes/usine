# create-usine

Create an instance folder with an exact-pinned `@usine/server` installation. Requires Node.js 22 or later.

```sh
npm create usine@latest my-factory -- --template essential
cd my-factory
# Replace YOUR_ORG/YOUR_REPO in usine.yaml
npm run usine -- up
```

With pnpm:

```sh
pnpm create usine my-factory --template essential
cd my-factory
# Replace YOUR_ORG/YOUR_REPO in usine.yaml
pnpm usine up
```

Pass `--template essential` (or `-t essential`) to include the starter `usine.yaml` (essential mode), `agents/developer.md` (Claude Code), and `projects/main/loops/implement-issue.md` files from `examples/essential/`. Omit `--template` (or pass `--template empty`) for an empty instance folder configured from the web UI.

The destination must be new or empty. The command writes `package.json`, `.gitignore`, and a mode-0600 `.env` template (plus the starter files when `--template essential` is selected), then runs the invoking package manager's install command to create its lockfile and `node_modules/`. Both installers run independently of any enclosing workspace. Direct invocation defaults to npm. If installation fails, run `npm install --workspaces=false` or `pnpm install --ignore-workspace` in the destination to retry.

With `--template essential`, the first `usine up` imports the starter files into `.usine/runtime.sqlite` and opens GitHub App setup; without a template (or with `--template empty`), it creates an empty configuration revision. Configuration and credentials are saved under `.usine/`. `.gitignore` excludes that directory, `.env`, and `node_modules/`. Keep the instance folder on persistent storage and include its runtime data in backups.

Use `npm run usine -- up --detach` or `pnpm usine up --detach` to run in the background. Run the local CLI with the same package manager for `status`, `stop`, `restart`, and `sign-in-link`. See [Quickstart](https://docs.usine.dev/get-started/quickstart/) for setup and [the CLI reference](https://docs.usine.dev/reference/cli/) for lifecycle commands.

## Releases

Changesets releases `create-usine` and `@usine/server` together. The build copies the server's release version into the published artifact; the scaffold uses that exact version, including the prerelease suffix for `create-usine@next`. The release workflow publishes this public package with npm provenance, using the same trusted-publisher configuration as the other packages.

## Validation

After `pnpm build`, `pnpm --filter create-usine test` runs the compiled CLI in temporary folders. A process fixture substitutes the registry install and links the built server; the startup test runs that server, checks setup mode and the stored revision, then stops it. npm and pnpm integration tests install a fixture package from a local registry inside an enclosing workspace and check that the lockfile and dependencies stay in the destination. `pnpm check:packed-install` checks installation of the published package contents with npm.

## Schema contracts

Scaffold operations decode configuration inside Effects and report failures through the scaffold error channel.

Run `pnpm --filter create-usine check` after building dependencies to check TypeScript and Effect diagnostics with the patched compiler.
