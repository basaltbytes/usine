# @usine/server

The `usine` CLI and headless orchestrator server for [usine](https://github.com/basaltbytes/usine). It runs coding-agent loops against GitHub repositories, exposes the operator HTTP API, and serves the bundled `@usine/web` UI.

Requires Node.js 22.22 or later.

## Installation

During the beta, usine is published as pre-releases, under the `next` tag on npm. Install the CLI globally with npm:

```sh
npm install --global @usine/server@next
```

To pin `@usine/server` inside a dedicated instance folder instead of installing globally, scaffold one with `create-usine`:

```sh
npm create usine@next my-factory
```

## Quick start

Create an instance folder on persistent storage and start the server:

```sh
mkdir my-factory
cd my-factory
usine up
```

The server listens on `http://127.0.0.1:7331` by default, loads unset environment variables from `.env` in the instance folder, and writes runtime state, configuration revisions, and credentials to `.usine/`. On a fresh instance without GitHub App credentials, `usine up` starts in setup mode and prints a one-time sign-in link so you can connect GitHub and choose repositories in the browser.

If you scaffolded a pinned folder with `create-usine`, run local commands through `npm run usine -- <command>` or `pnpm usine <command>`.

## CLI commands

| Command | Description |
| --- | --- |
| `usine up` | Start the orchestrator and web UI (`--detach`, `--port`, `--host`, `--origin`, `--web`, `--no-web`). |
| `usine status` | Print status, PID, address, version, uptime, plugins that aren't loaded, and open runs; exits `3` when stopped. |
| `usine stop` | Stop the instance; `--wait` waits for running attempts to finish. |
| `usine restart` | Stop the instance and start it again in the background. |
| `usine upgrade` | Upgrade a pinned or service-managed `@usine/server` install; `--check` previews the target release. Exits `1` when an explicit version or `--channel` release is older than the installed one. |
| `usine config` | Export, import, edit, or inspect configuration revisions (`export`, `import`, `edit`, `log`). `export` names the loops and supervisor rules that it leaves out because they aren't loaded. After an upgrade that migrates the engine or the configuration, run `usine up` first. |
| `usine plugin` | Install, list, or remove plugins from npm or GitHub (`add`, `list`, `remove`). `list` marks the plugins that aren't loaded. |
| `usine sign-in` | Create an operator token via browser or GitHub device code. |
| `usine sign-in-link` | Print a one-time browser sign-in link for the local instance. |
| `usine login` / `logout` | Connect or disconnect a model provider (`--api-key` reads an API key). |
| `usine computer` | Connect this machine as a worker, run `check`, or sign in a harness (`sign-in`). |
| `usine create-issue` | Create a GitHub issue in a configured project repository. |
| `usine rerun-workflow` | Rerun a GitHub Actions workflow (`--failed` for failed jobs only). |
| `usine mcp` | Start the stdio MCP bridge to a local or `--origin` instance. |
| `usine backup` | Back up the runtime database to one file, without credentials. |
| `usine export-run` | Export a run's transcript and evidence to JSON. |
| `usine replace-github-app` | Clear saved GitHub App credentials and re-enter setup mode. |

Run `usine --help` for the full list of flags and `USINE_*` environment variables, or `usine --version` to print the installed release.

## Documentation

- [Quickstart](https://docs.usine.dev/get-started/quickstart/)
- [CLI reference](https://docs.usine.dev/reference/cli/)
- [Operator API reference](https://docs.usine.dev/reference/operator-api/)
- [Host usine on Linux](https://docs.usine.dev/guides/host-usine-on-linux/)

## Contributing

Inside the [usine monorepo](https://github.com/basaltbytes/usine), build, type-check, and run targeted server tests with pnpm:

```sh
pnpm exec turbo run build --filter=@usine/server
pnpm exec turbo run check --filter=@usine/server
pnpm --filter @usine/server exec vitest run test/cli.test.ts
```

Run `pnpm gate` from the repository root before pushing changes. Read [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) for contributor guidelines and report bugs on [GitHub Issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)
