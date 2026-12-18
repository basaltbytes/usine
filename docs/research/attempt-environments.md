# Attempt environments for repositories that don't use Node.js

Research for one question: how can a repository declare its attempt environment (the toolchain, the
caches kept between attempts, and the setup commands) so that a Rust, Python, Go, or Java project
runs on every worker kind? Snapshot date: 2026-12-18, at commit `9104ef8ff`.

The default attempt image has Node.js, pnpm, gh, Chromium, a C toolchain, and the harness CLIs, and
no Rust, Python, Go, or Java. An attempt runs as the non-root user `usine`, so it can't install
system packages. The desktop app in `apps/rune` is Rust with a Git dependency on another public
repository, and [#1778](https://github.com/basaltbytes/usine/pull/1778) made it buildable with a
second image, `infra/desktop-worker-image/`, that an operator selects per worker and re-tags after
every harness update.

This note records what the code requires today, what the probes measured, and how five candidate
declarations compare. It selects none of them.

## Method

Each finding has one of three marks:

- **Verified**: the result of a probe run on 2026-12-18 on the machine below.
- **Read**: taken from the repository at `9104ef8ff` or from a first-party page or source file, with
  its location.
- **Quoted**: a number measured for #1778 and given with the question, not measured again.

The probe machine is a macOS workstation with Docker Desktop (engine 29.9.3, `linux/arm64`), with
each container limited to 4 CPUs. Every result about a binary is for its arm64 build; the amd64
builds weren't probed. The attempt image is
`ghcr.io/basaltbytes/usine-worker:claude-2.1.335-codex-0.177.1-opencode-2.3.2-c6e8fa487431`.

No probe logged in to a provider or called a model, and none ran on a worker, a gateway, or a
Cloudflare account. Three things couldn't be probed, and the text says so where it matters:

- A real worker behind the gateway: its nftables rules, its resolver, the gateway proxy's TLS
  check, and rootless Podman, the default runtime of the worker cloud-init.
- An agent turn in a foreign image, which needs a login and a model call.
- mise's downloads: the session's permission rules refused to download and run its binary.

The scripts and their output are in
[`attempt-environments-sources/`](./attempt-environments-sources/).

| Script | Measures |
| --- | --- |
| `extract-tools.sh` | Copies the tools of the attempt image into one tree in a volume, which the next three scripts mount. |
| `inspect-binaries.sh` | Kind, linkage, needed libraries, and newest glibc symbol of each ELF file in the tool tree. Output: `results/binaries.txt`. |
| `in-container.sh`, `foreign-images.sh` | Each tool's `--version` and one more command in a foreign image, as user ID 1000 with an empty home and no network. Output: `results/foreign-images.txt`. |
| `mounted-start.sh` | A foreign image started the way the executor starts an attempt container, with the tools mounted. |
| `alpine-gcompat.Dockerfile` | Alpine with the glibc compatibility layer, for the same checks. |
| `proxy.mjs`, `summarize.mjs` | A logging forward proxy that allows every host or only those of `infra/hetzner/gateway/egress-allowlist`, and a summary of its log. |
| `builder.Dockerfile`, `build-probe.sh`, `configs/` | `devcontainer build` (`@devcontainers/cli` 0.93.0) on a machine whose only route out is the proxy. Output: `results/builds.txt`. |

## Node-specific parts of the attempt path

**Read.** Each row is an assumption about Node.js, pnpm, Turborepo, or Chromium in the path of an
attempt.

| Assumption | Location |
| --- | --- |
| Node.js 22 from NodeSource in the attempt image, on the worker machine, and in the sandbox image | `infra/worker-image/Dockerfile:10,31-39`; `infra/hetzner/cloud-init.yaml:103-108`; `packages/cloudflare/image/Dockerfile:6` |
| pnpm at the version of the root `packageManager` field | `infra/worker-image/Dockerfile:13,55`; `scripts/worker-image/generate.mjs:6-8,46-51`; `infra/hetzner/cloud-init.yaml:110`; `packages/cloudflare/image/Dockerfile:25` |
| A corepack cache with that pnpm, because corepack doesn't use `HTTPS_PROXY` | `infra/worker-image/Dockerfile:85,92-94` |
| The pnpm store path, as a directory of the image, two variables, and a named volume | `infra/worker-image/Dockerfile:72,86-87`; `packages/executor/src/remote/container.ts:32-34` |
| The Turborepo cache path, as a directory, `TURBO_CACHE_DIR`, and a named volume | `infra/worker-image/Dockerfile:70,84`; `packages/executor/src/remote/container.ts:47-50`; `infra/hetzner/cloud-init.yaml:57-63,122`; `packages/executor/src/local/place.ts:219-222`; `infra/boxd/build-snapshot.mjs:82` |
| Only the pnpm store is measured at preflight | `packages/executor/src/ssh/container.ts:309-335` |
| Chromium and `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` | `infra/worker-image/Dockerfile:26,83`; `infra/hetzner/cloud-init.yaml:30,62` |
| Harnesses are npm packages, listed in their descriptors and installed with `npm install` | `packages/agents/src/harness/harness.ts:172-187`; `packages/agents/src/harness/catalog.ts:31-50`; `infra/worker-image/Dockerfile:14-18,55-62`; `infra/hetzner/cloud-init.yaml:110-119` |
| The process owner of every child starts as `node -e <program>` where the child runs, so a container needs `node` on `PATH` whatever the harness | `packages/agents/src/child-host/process.ts:94,202` |
| Each harness probe on a remote host runs `node --version` first | `packages/agents/src/harness/claude/preflight.ts:26`; `codex/preflight.ts:40`; `opencode/preflight.ts:63` |
| The salvage commit leaves out `.pnpm-store`, `node_modules`, and `.turbo`, and no other ecosystem's folders | `packages/executor/src/salvage.ts:24` |
| The only package host that a sandbox is allowed by default is `registry.npmjs.org` | `packages/cloudflare/wrangler.jsonc:27` |
| The balade CLI and its skills, an npm package | `infra/worker-image/Dockerfile:52,55,98-100` |

Two parts already serve other ecosystems. The image has `build-essential`, Git, and `curl`
(`infra/worker-image/Dockerfile:26`), and the forward proxy's allowlist has PyPI, crates.io,
`static.rust-lang.org`, and the Go module proxy (`infra/hetzner/gateway/egress-allowlist:32-44`).

The image is set per worker. `container.image` is a field of an SSH worker
(`packages/config/src/factory.ts:198-203`), and the executor uses it or the release's image
(`packages/executor/src/ssh/container.ts:39-48,138-139`). The configuration has no image, cache, or
setup setting for a repository.

## Requirements on a custom `container.image`

**Read.** The reference says that a custom image must "match the SSH user's UID with home
`/home/usine`" and create four directories
(`apps/docs/src/content/docs/reference/configuration/workers.md:76`). The code requires more than
that, and checks only part of it.

| Requirement | Location | Checked |
| --- | --- | --- |
| The registry has the image, or the machine does | `packages/executor/src/ssh/image.ts:61-102,105-188` | Preflight |
| `sh`, `id`, and `printf`; with Podman, a declared non-root user | `packages/executor/src/ssh/container.ts:51-63` | Preflight |
| The default user's user ID and group ID equal the SSH user's | `packages/executor/src/ssh/container.ts:288-300` | Preflight |
| A user named `usine`, and `stat`, `find`, `chmod`, and `chown` for a container that runs as root | `packages/executor/src/remote/container.ts:58-83` | Preflight, when it prepares the cache volumes |
| `du`, and the path `/home/usine/.local/share/pnpm/store` | `packages/executor/src/ssh/container.ts:309-323` | Preflight |
| `node`, and each rostered harness's command: `claude`; `codex` at 0.177.1 or 0.164.0; `opencode` at 2.3.2 | `packages/agents/src/harness/claude/preflight.ts:26-27`; `codex/preflight.ts:19-30,40-43`, `codex/descriptor.ts:150`; `opencode/preflight.ts:45-55,63-69` | Preflight, in a container from the image (`packages/executor/src/ssh/preflight.ts:232-261`) |
| An entrypoint and a command that keep the container running, and an entrypoint that runs its arguments: an attempt container gets no command, and a preflight container gets `sleep 900` | `packages/executor/src/remote/container.ts:451-467,517-518` | No |
| An entrypoint that copies `/usr/local/share/usine/seed` into the home directory, for login files that aren't mounted read-write | `packages/executor/src/remote/container.ts:99,479-483`; `infra/worker-image/container-init.sh` | No |
| The home directory `/home/usine`, where login files are mounted | `packages/executor/src/remote/container.ts:97,481` | No |
| `sh` and `base64` for every command, which runs as the image's default user through `<runtime> exec -i <name> sh -c` | `packages/agents/src/child-host/child-host.ts:219-233` | No |
| Git and gh, which the reference lists | `apps/docs/src/content/docs/reference/configuration/workers.md:60` | No: preflight runs `git --version` on the machine (`packages/executor/src/ssh/preflight.ts:151-164`) |

Claude Code's descriptor accepts any installed version (`claude/descriptor.ts:35`). Codex and
OpenCode must match, so a custom image built before a harness update fails preflight after it. The
image's tag includes the three versions and a digest of the image's files
(`scripts/worker-image/generate.mjs:97-113`), so a derived image also has a new base after every
update; `infra/desktop-worker-image/README.md` tells the operator to set the new tag by hand.

## Workers that don't use the attempt image

**Read.**

- **SSH worker without a container runtime.** Attempts run as the SSH user with the machine's tools
  (`packages/executor/src/ssh/container.ts:356-363`). The cloud-init installs them: `build-essential`,
  Chromium, Git, gh, Node.js, pnpm, and the harness packages
  (`infra/hetzner/cloud-init.yaml:26-35,101-119`). Only a fixed worker runs this way
  (`apps/docs/src/content/docs/reference/configuration/workers.md:74`), and machine reuse requires
  containers (`workers.md:130`).
- **Boat.** `infra/boat/build-snapshot.sh:81-90` adds Tailscale to Boat's base machine and nothing
  else. Boat snapshots don't keep container images, so each new machine pulls the attempt image at
  preflight (`apps/docs/src/content/docs/guides/add-a-boat-worker.md:43`). `reuse.attempts` and
  `reuse.max_age` keep a machine for several attempts (`workers.md:127-128`).
- **boxd.** `infra/boxd/build-snapshot.mjs:83-92,151` pulls one image, the attempt image or
  `ATTEMPT_IMAGE`, and creates the two cache volumes in the snapshot. Every attempt restores a new
  machine (`packages/config/src/factory.ts:341-342`). A machine whose snapshot lacks the worker's
  image pulls it and logs a warning (`packages/executor/src/ssh/image.ts:129-134`).
- **Local worker.** Children run as the orchestrator's user with that machine's tools and pnpm
  store (`workers.md:27`), with `TURBO_CACHE_DIR` under the instance folder
  (`packages/executor/src/local/place.ts:222`).
- **Cloudflare sandbox.** It has its own image; see [Cloudflare sandboxes](#cloudflare-sandboxes).

## Agent CLIs mounted into another image

The probe copied the tools out of the attempt image into one tree and mounted it read-only at
`/opt/usine` in containers of other images, with `/opt/usine/bin` first on `PATH`. The tree is
1.6 GB: Node.js, the global npm folder with Claude Code, Codex, pnpm, npm, corepack, and balade, the
OpenCode launcher folder, gh, tini, the init script, and the image's corepack cache.

### The binaries

**Verified** with `file`, `readelf`, and `objdump -T`.

| Tool | Kind | Links against | Newest glibc symbol | Size |
| --- | --- | --- | --- | --- |
| `node` 22.24.0 | ELF, dynamic | glibc, `libstdc++.so.6`, `libgcc_s.so.1` | `GLIBC_2.28` | 117 MB |
| `claude` 2.1.335 (`bin/claude.exe`, a hard link to the platform package's binary) | ELF, dynamic | glibc only | `GLIBC_2.26` | 385 MB |
| `codex` 0.177.1 | A Node.js launcher (`#!/usr/bin/env node`) that starts `vendor/aarch64-unknown-linux-musl/bin/codex` | The binary is static | None | 284 MB |
| Codex's other files | `codex-code-mode-host` and `bwrap` are static; `rg` and the voice host are dynamic | glibc for the dynamic ones | `GLIBC_2.18`, `GLIBC_2.28` | 60 MB, 0.5 MB, 4 MB, 42 MB |
| `opencode` 2.3.2 (`bin/opencode.exe`) | ELF, dynamic | glibc only | `GLIBC_2.17` | 237 MB |
| `gh` 2.107.0 | ELF, static (Go) | Nothing | None | 37 MB |
| `tini` 0.19.0, Debian's package | ELF, dynamic | glibc | `GLIBC_2.38` | 68 KB |
| pnpm 11.20.0, npm 10.9.9, corepack 0.37.0, balade 0.22.0 | JavaScript with `#!/usr/bin/env node` | `node` on `PATH` | None | 39 MB, 16 MB, 0.6 MB, 356 MB |
| `usine-container-init` | A POSIX shell script | `find`, `mkdir`, `cp`, `dirname` | None | 429 bytes |

Node.js documents the same floor for both architectures: "kernel >= 4.18, glibc >= 2.28", with musl
as experimental ([node-building]). **Read.**

### Results per image

**Verified.** Each container ran as user ID 1000 and group ID 1000, with an empty home on a tmpfs,
no network, and the tool tree read-only. For each tool the probe ran `--version` and one more
command: `claude auth status --json`, `codex login status`, `opencode --help`, `gh auth status`,
`pnpm store path`, `corepack pnpm --version`, `balade --help`, and `tini -- true`. "Runs" means
that both gave the output of a signed-out installation.

| Image | libc | Node.js and its scripts | `claude` | `codex` launcher | `codex` binary | `opencode` | `gh` | `tini` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `rust:slim`, `python:3-slim`, `golang` (Debian 13) | glibc 2.41 | Run | Runs | Runs | Runs | Runs | Runs | Runs |
| `ubuntu:24.04` | glibc 2.39 | Run | Runs | Runs | Runs | Runs | Runs | Runs |
| `debian:11-slim` | glibc 2.31 | Run | Runs | Runs | Runs | Runs | Runs | Fails: `GLIBC_2.38` not found |
| `debian:10-slim` | glibc 2.28 | Run | Runs | Runs | Runs | Runs | Runs | Fails: `GLIBC_2.38` not found |
| `amazonlinux:2` | glibc 2.26 | Fail: `GLIBC_2.27` not found | Runs | Fails with Node.js | Runs | Runs | Runs | Fails |
| `centos:7` | glibc 2.17 | Fail: `GLIBCXX_3.4.21` not found | Runs | Fails with Node.js | Runs | Runs | Runs | Fails |
| `alpine` 3.25 | musl | Fail: no glibc loader | Fails: no glibc loader | Fails with Node.js | Runs | Fails: no glibc loader | Runs | Fails |
| `alpine` with `gcompat`, `libstdc++`, `libgcc` | musl | Fail: `fcntl64: symbol not found` | Fails: `mallopt: symbol not found` | Fails with Node.js | Runs | Fails: `__pthread_key_create: symbol not found` | Runs | Fails: `__isoc23_strtol: symbol not found` |

So on arm64 the whole tree except tini ran in every image with glibc 2.28 or later, and nothing
that needs Node.js ran on musl. `claude` answered on glibc 2.17 although `objdump` lists a
`GLIBC_2.26` symbol; only the two commands ran, so that isn't a floor for an agent turn. The init
script ran in all ten images.

`mounted-start.sh` then started `rust:slim`, `python:3-slim`, and `golang` the way the executor
starts an attempt container: detached, with the mounted tini as the entrypoint and the mounted init
script before `sleep infinity`, user 1000, and `PATH` set to `/opt/usine/bin` plus the image's own
`PATH` from `docker image inspect`. In each, `docker exec -i <name> sh -c` ran `node`, `claude`,
`codex`, and `opencode`, the image's own `cargo`, `python3`, or `go`, and the init script had
copied a seeded `.claude.json` into the home.

### Requirements on the foreign image

**Verified** for the images above, as the probe found them:

- glibc 2.28 or later and `libstdc++.so.6`, for Node.js. Debian, Ubuntu, and the language images
  built on them had both.
- A shell, `base64`, `find`, `cp`, `mktemp`, `du`, and `stat`: present in all ten images. Alpine
  has no `bash`.
- Git: only `golang` had it. `rust:slim`, `python:3-slim`, `ubuntu:24.04`, and the Debian slim
  images don't.
- A certificate bundle: missing in `ubuntu:24.04`, `debian:11-slim`, and `debian:10-slim`. The
  probe didn't look at the path that the two RPM-based images use.
- `curl`: only `golang` had it.
- A user for the user ID. Only `ubuntu:24.04` has a user with ID 1000. In the other glibc images,
  Node.js's `os.userInfo()` threw; the commands of the probe didn't need it.
- A writable home. The tools ran with a home that was an empty tmpfs.

The executor doesn't start containers this way today. It passes no `--user`, no `--entrypoint`,
and no `PATH`, and it looks up the user `usine` in the image
(`packages/executor/src/remote/container.ts:67,487-519`).

### Job containers in GitHub Actions

**Read.** GitHub Actions runs a job's steps in an image that the workflow chooses, with the
runner's own tools mounted:

- The runner mounts its work, tool cache, and `externals` folders at `/__w`, `/__t`, and `/__e`,
  the last one read-only, and sets `HOME` to a mounted `/github/home` ([runner-info],
  [runner-mounts]).
- It replaces the image's entrypoint with `tail -f /dev/null` and runs each step with
  `docker exec -i` ([runner-mounts], [runner-exec]).
- JavaScript actions run on the Node.js binary under `/__e` ([runner-node]). For Alpine the
  runner reads `/etc/*release` in the container and uses a separate `node24_alpine` build, on x64
  only; the source calls this "Best effort to determine a compatible node runtime"
  ([runner-exec]).
- The documentation says that a job in a container needs a Linux runner and that the default shell
  in the container is `sh` ([actions-container]).
- No first-party page stating a minimum glibc was found. GitHub offered
  `ACTIONS_ALLOW_USE_UNSECURE_NODE_VERSION` when it moved actions to Node.js 20 and then removed
  it: "The temporary ACTIONS_ALLOW_USE_UNSECURE_NODE_VERSION opt-out is no longer available"
  ([actions-node20]).

## devcontainer.json behind the gateway

### Reference CLI behaviour

**Read** in `@devcontainers/cli` 0.93.0 ([dc-cli]) and the specification ([dc-ref]).

| Property | `devcontainer build` | `devcontainer up` |
| --- | --- | --- |
| `image` | Builds `FROM` the image with a metadata label. The CLI's own process asks the registry for the image's configuration, then falls back to `docker pull`. | With no features, builds nothing and starts the image. |
| `build.dockerfile`, `build.context`, `build.args`, `build.target`, `build.cacheFrom` | One `docker buildx build` or `docker build`. `build.options` are passed without a check. | The same build, then a start. |
| `features` | The CLI's process downloads each feature from its OCI registry. The build then runs each feature's `install.sh` as root in a `RUN` step of a generated Dockerfile. | The same. |
| `initializeCommand` | Not run. | Run on the host with `/bin/sh -c`, before the build. `--skip-post-create` doesn't skip it. |
| `onCreateCommand`, `updateContentCommand`, `postCreateCommand`, `postStartCommand`, `postAttachCommand` | Not run. | Run in that order with `docker exec` as `remoteUser`. The first three run once per container. |
| `containerEnv` | `ENV` in an image with features. | `docker run -e`. |
| `remoteUser`, `containerUser` | Recorded in the label. | `containerUser` is `docker run -u`; `remoteUser` is the user of the commands. On Linux, `updateRemoteUserUID` builds one more image that rewrites the user's IDs. |
| `mounts` | Recorded in the label. | `docker run --mount`, for any bind source or volume, from the configuration, the image's label, and the features. |
| `runArgs`, `privileged`, `capAdd`, `securityOpt` | Not applied. | Passed to `docker run`; `runArgs` without a check. |
| Entrypoint | Not applied. | Always `--entrypoint /bin/sh` with a script that keeps the container running; `overrideCommand: false` appends the image's entrypoint and command. |

The built image's `devcontainer.metadata` label contains the lifecycle commands, mounts, users, and
each feature's `privileged`, `capAdd`, `securityOpt`, and `entrypoint`, and `up` merges that label
into the start of a prebuilt image. The rust and go features declare `capAdd: ["SYS_PTRACE"]` and
`securityOpt: ["seccomp=unconfined"]` ([dc-features]). Neither the specification nor the CLI
defines a trust check for a configuration; workspace trust is a feature of VS Code ([vscode-dc]).

A lockfile, `devcontainer-lock.json`, pins each feature's archive by digest. It doesn't pin what
the feature's `install.sh` downloads.

### Hosts contacted by a build

**Verified.** The builder is a container with its own Docker daemon (29.10.2, buildx 0.39.1) on a
Docker network with no route out, where a proxy container is the only way out. The proxy is set in
three places: the daemon's environment, for pulls; the CLI process's environment; and the `proxies`
key of the Docker client configuration, which passes it to `RUN` steps. The build cache was emptied
before each build.

| Configuration | Proxy | Result | Hosts on the allowlist | Hosts not on the allowlist |
| --- | --- | --- | --- | --- |
| Dockerfile: `FROM rust:slim`, Debian packages, `cargo fetch`, `pip download` | Allows all | Built in 65 s | `deb.debian.org`, `index.crates.io`, `static.crates.io`, `pypi.org`, `files.pythonhosted.org` | `registry-1.docker.io`, `auth.docker.io`, `production.cloudfront.docker.com`, `containers.dev` |
| The same | Allowlist | Failed in 6 s at `docker pull rust:slim` | None | `registry-1.docker.io`, `containers.dev` |
| `mcr.microsoft.com/devcontainers/base:trixie` with the rust, python, and go features at their defaults | Allows all | Built in about 6 minutes | `deb.debian.org`, `ghcr.io`, `pkg-containers.githubusercontent.com`, `static.rust-lang.org`, `pypi.org`, `files.pythonhosted.org`, `proxy.golang.org`, `sum.golang.org`, `release-assets.githubusercontent.com` | `mcr.microsoft.com`, `westeurope.data.mcr.microsoft.com`, `containers.dev`, `github.com`, `go.googlesource.com`, `golang.org`, `go.dev`, `dl.google.com`, `golangci-lint.run`, `storage.googleapis.com` |
| The same | Allowlist | Failed in 7 s at the base image | None | `mcr.microsoft.com`, `containers.dev` |
| The attempt image with the rust feature | Allowlist | Built in 87 s | `ghcr.io`, `pkg-containers.githubusercontent.com`, `deb.debian.org`, `static.rust-lang.org`, `cli.github.com`, `deb.nodesource.com` | `containers.dev` |
| The attempt image with the python feature | Allowlist | Built in 80 s | The first three above, `pypi.org`, `files.pythonhosted.org`, `cli.github.com`, `deb.nodesource.com` | `containers.dev` |
| The attempt image with the go feature | Allowlist | Failed in 13 s at `git ls-remote https://go.googlesource.com/go` | `ghcr.io`, `pkg-containers.githubusercontent.com`, `deb.debian.org`, `cli.github.com`, `deb.nodesource.com` | `go.googlesource.com`, `containers.dev` |
| Dockerfile on the attempt image: Debian's Go and Python, `rustup-init` from `static.rust-lang.org`, `cargo fetch`, `pip download`, `go get` of a pinned module | Allowlist | Built in 156 s | `ghcr.io`, `pkg-containers.githubusercontent.com`, `deb.debian.org`, `static.rust-lang.org`, `index.crates.io`, `static.crates.io`, `pypi.org`, `files.pythonhosted.org`, `proxy.golang.org`, `sum.golang.org`, `cli.github.com`, `deb.nodesource.com` | `containers.dev` |

What the runs show:

- **Base images.** The allowlist has one registry, `ghcr.io`. A configuration whose base image is
  on Docker Hub or `mcr.microsoft.com` fails before any step runs.
- **The CLI's own request.** Every run asked `containers.dev` for a control manifest. The refusal
  is logged ("Failed to fetch control manifest: HTTP 403: Forbidden") and the build goes on.
- **Features.** The CLI downloaded them from `ghcr.io` through its `HTTPS_PROXY`. On a base from
  `ghcr.io`, the rust and python features built with the allowlist alone, and the go feature
  didn't.
- **A plain Dockerfile.** It built with the allowlist alone once its base and every download were
  on allowlisted hosts. The first version ran `go get golang.org/x/text@latest`; the module needed
  a newer Go than Debian's, Go downloaded that toolchain through the module proxy from
  `storage.googleapis.com`, and the proxy refused it.
- **The shell installer of rustup.** `sh.rustup.rs` isn't on the allowlist. The Dockerfile
  downloaded `rustup-init` from `static.rust-lang.org`, which is.
- **The attempt image's package sources.** `cli.github.com` and `deb.nodesource.com` appear because
  the attempt image has their apt sources, so every `apt-get update` on it contacts them.

The feature scripts also explain the hosts above. **Read** in [dc-features]: the go feature always
runs `git ls-remote https://go.googlesource.com/go` and installs tools with `go install …@latest`;
the rust feature runs `git ls-remote https://github.com/rust-lang/rust` for a partial version such
as `1.87`, and not for `latest` or `1.87.0`; the python feature builds a requested version from
`www.python.org` and checks it with keys from public keyservers or with cosign from `github.com`;
the node feature fetches nvm from `raw.githubusercontent.com` and clones it from `github.com`.

### The proxy inside a build

**Verified** with the Dockerfile on the attempt image and the allowlist:

| Change to the builder | Result |
| --- | --- |
| No `proxies` key in the Docker client configuration | Failed after 194 s. The daemon pulled the base through its proxy, and `apt-get` in the first `RUN` step couldn't resolve a name. |
| The daemon started with `--iptables=false --ip6tables=false` | Failed after 42 s: "Unable to connect" to the proxy from the `RUN` step. |
| The same daemon, and `"options": ["--network=host"]` in the configuration's `build` | Built in 77 s. |

**Read.** A Docker worker behind the gateway matches the second row. Its `daemon.json` is
`{"iptables":false,"ip6tables":false}` (`infra/hetzner/cloud-init.yaml:147-151`), its nftables
forward chain drops everything, and its output chain admits only the gateway
(`infra/hetzner/gateway/worker-nftables.conf:24-26,33`). Attempt containers use
`--network host` for that reason (`infra/hetzner/gateway/README.md:38`). The worker's daemon has a
proxy drop-in (`infra/hetzner/gateway/worker-cloud-init.yaml:49-56`) and its users have the proxy in
`/etc/environment` (`worker-cloud-init.yaml:41-46`); nothing writes a Docker client configuration.

Not reproduced: the gateway proxy also requires a TLS ClientHello with the CONNECT host as its
server name and refuses a name that resolves to a private address
(`infra/hetzner/gateway/README.md:30`), and the worker's resolver answers only the gateway's names
(`README.md:20`). The probe's proxy checks the host and port only. `podman build` wasn't run.

### A build that fetches another GitHub repository

**Read.**

- An attempt's Git configuration rewrites `https://github.com/` to `http://git.<domain>/`
  (`packages/executor/src/ssh/gateway/environment.ts:183-186`).
- The gateway refuses a path that names another repository than the caller token's
  (`packages/gateway/src/proxy/proxy.ts:303-309`). A caller token's claims have one repository
  (`packages/gateway/src/caller/caller.ts:22`), and an attachment has one repository and one
  credential (`packages/gateway/src/attachment/attachment.ts:48-62`). `serves` accepts that
  repository and its confirmed new names after a rename (`attachment.ts:83-88`). An attachment's
  credential can be anonymous (`attachment.ts:30-37`), for its own repository.
- The allowlist's header forbids `github.com`: "a CONNECT tunnel cannot remove a caller token or
  any other credential" (`infra/hetzner/gateway/egress-allowlist:4-6`). It lists
  `codeload.github.com`, `objects.githubusercontent.com`, and
  `release-assets.githubusercontent.com` for archives and release assets (`egress-allowlist:46-51`).
- The cases are cargo and npm Git dependencies, submodules, `pip install git+https`, and Go modules
  fetched without the proxy. `apps/rune/Cargo.toml:21-52` has 14 lines that name
  `https://github.com/anomalyco/rune`.
- #1778 put a clone in the image and a system `insteadOf` rule in front of it
  (`infra/desktop-worker-image/Dockerfile:21-32`). Its README says that "a pull request that
  changes the revision needs a worker with direct access to GitHub".

**Verified.** A build step has the same limit without the attempt's Git configuration. The
three-feature build contacted `github.com` three times when the proxy allowed all hosts, and the
allowlist doesn't have that host; the rust and python features, built alone, didn't contact it.

## Cloudflare sandboxes

**Read** in the repository:

- The sandbox image is a separate Dockerfile on `node:22-bookworm-slim` for `linux/amd64`, with
  Git, gh, pnpm, Claude Code, Codex, and balade, and without `build-essential` or Chromium
  (`packages/cloudflare/image/Dockerfile:6-26`).
- `wrangler.jsonc` declares the image by name, `"images": { "usine": { "dockerfile": … } }`, under
  a container with `"scheduling_policy": "durable_object"` (`packages/cloudflare/wrangler.jsonc:9-17`).
- A worker's `image` is "the image name configured in the deployed Worker's `containers[].images`"
  (`packages/config/src/factory.ts:611-612`). The executor sends it with each sandbox request
  (`packages/executor/src/cloudflare/cloudflare.ts:400`), and the Worker starts the container from
  that entry, or refuses a name it doesn't have (`packages/cloudflare/src/sandbox/sandbox.ts:231-243`;
  `packages/cloudflare/src/worker.ts:155-158`).
- `wrangler deploy` builds the image with the operator's Docker
  (`packages/cloudflare/README.md:64`). The container starts with `enableInternet: false`; its
  requests go to outbound handlers for GitHub, the model providers, and the hosts of
  `ALLOWED_HOSTS` (`packages/cloudflare/README.md:7`).

**Read** in Cloudflare's documentation:

- With the `durable_object` policy, "Your application selects an image from the map when it starts
  an instance", and "A configuration can contain up to 100 named images" ([cf-policy]). The policy
  is in public beta, and the other policy is deprecated.
- A named image is a Dockerfile or a digest in Cloudflare's registry: "Direct references to Docker
  Hub, Amazon ECR, or Google Artifact Registry are not supported" ([cf-policy]). `start()` takes "the
  `cloudflare/debian-trixie` managed image or a value from `ctx.container.images`" ([cf-api]).
- The image map is prepared at deploy time, on the machine that runs the CLI or in Workers Builds
  ([cf-deploy]). "Deploying an updated image map does not restart running Containers" ([cf-images]).
- Images must be `linux/amd64` ([cf-architecture]). Stored images count against 50 GB per account
  by default, and an image can't be larger than the instance's disk, which is 20 GB for
  `standard-4` ([cf-limits]).
- `exec()` runs "as the image user" unless it names another, and "Every process has the same Linux
  capabilities as `root`, regardless of user" ([cf-api]). The root filesystem is writable.
- "All disk is ephemeral by default" ([cf-faq]). A snapshot, in public beta, saves the writable
  root filesystem; a start can restore one, also in another Durable Object; it is tied to the image
  it was made from, limited to 20 GB, and kept 30 days from its creation or last restore
  ([cf-snapshots]). A directory backup stores one directory as an archive in R2 and restores into
  "a container that runs a newer image" ([cf-backups]).

So the image can differ per sandbox among the names that the deployed Worker declares, and the set
changes only with a deployment by the operator. For installs after a start, Cloudflare's example
that runs a repository's tests installs the dependencies in the running container with
`enableInternet: true` ([cf-example]); usine starts sandboxes without internet access, so an
install would go through an outbound handler. Neither was probed.

## Caches

**Read.** How the two shared volumes work today:

- **Created.** `PREPARE_CACHE_SCRIPT` creates the named volume, then a root container without
  network gives an empty, root-owned volume to the image's `usine` user and refuses a volume that
  another user ID owns (`packages/executor/src/remote/container.ts:58-83`). It runs for both entries
  of `SHARED_CACHES` (`container.ts:45-55,314-368`), at preflight
  (`packages/executor/src/ssh/container.ts:301-308`) and at first use on a machine
  (`ssh/container.ts:101-134`).
- **Shared.** Every attempt and preflight container mounts both (`remote/container.ts:515`). A
  volume belongs to the runtime's store on a machine, so every repository, worker, and instance
  that uses that store shares it. The executor's README calls them "trusted shared state across
  jobs and instances" (`packages/executor/README.md:241`).
- **Measured.** Preflight logs the pnpm store's size from `du -sk` (`ssh/container.ts:309-335`).
  Nothing measures the Turborepo cache.
- **Pruned.** Never: "There is no automatic pruning or quota" (`packages/executor/README.md:241`).
  Removing a container doesn't remove a named volume. Older images of the image's repository are
  removed after each pull, except the current one, the newest other one, and those in use
  (`packages/executor/src/ssh/image.ts:203-305`). Preflight and attempt start fail below 10 GiB
  free on the worker's root or the runtime's storage (`packages/executor/src/ssh/disk.ts:10,63-125`).
- **Short-lived machines.** A provisioned machine's volumes go with the machine
  (`infra/hetzner/README.md:24`). A boxd machine starts with the volumes of its snapshot and serves
  one attempt. A Boat machine serves `reuse.attempts` attempts. A sandbox's disk is empty at each
  start.
- **Without a container.** Attempts share the SSH user's pnpm store and the `TURBO_CACHE_DIR` of
  `/etc/environment` (`infra/hetzner/README.md:88`).

Four of these facts apply to any other cache path. The mount point's parents must exist in the
image, since "the runtime creates the missing parents of a volume's mount point as root"
(`infra/worker-image/Dockerfile:64-67`). The volume's owner is taken from a user named `usine`. One
volume name is one cache for the whole machine, and concurrent attempts write to it together.

Sizes for a Rust project:

| What | Size | Mark |
| --- | --- | --- |
| The rustup layer of `usine-desktop-worker:local` (Rust 1.99.1 with Clippy and rustfmt) | 544 MB | Verified, `docker history` |
| Its other layers: `cargo/bin`, the Linux libraries, the Rune clone | 20 MB, 76 MB, 187 MB | Verified |
| The whole image, against 2.9 GB for the attempt image | 3.73 GB | Verified, `docker images` |
| A registry cache in that image | None: `CARGO_HOME` is `/home/usine/.cargo`, which doesn't exist until a fetch | Verified |
| `$CARGO_HOME/registry` after `cargo fetch --locked` for `apps/rune` (570 crates, 46 s) | 903 MB: 97 MB of archives in `cache/`, 774 MB unpacked in `src/`, 33 MB of index | Verified |
| `$CARGO_HOME/git` after the same fetch | 349 MB | Verified |
| The target directory after a cold `cargo clippy` and `cargo test` | 2.9 GB | Quoted |
| Cold `cargo clippy`, cold `cargo test`, with 4 CPUs and 7 GiB | 194 s, 607 s | Quoted |

Cargo's guide lists what to keep between CI builds: `registry/index/`, `registry/cache/`,
`git/db/`, `bin/`, and two files, and not `registry/src/` ([cargo-home]). For build output it says
only that "A third party tool, sccache, can be used to share built dependencies across different
workspaces" ([cargo-build-cache]). **Read.**

## Prior art

**Read**, from first-party pages on 2026-12-18.

**GitHub Copilot cloud agent**, the current name of the coding agent. The environment is a
workflow file, `.github/workflows/copilot-setup-steps.yml`, with "a single `copilot-setup-steps`
job". GitHub honours `steps`, `permissions`, `runs-on`, `services`, `snapshot`, and
`timeout-minutes`, and ignores other keys, so the job has no `container`. The steps run in GitHub
Actions "before Copilot starts working", outside the agent's firewall, and the file "won't trigger
unless it's present on your default branch". After a failed step, Copilot "will skip the remaining
setup steps" and starts work. The firewall's allowlist is a repository or organization setting, not
a file ([copilot-env], [copilot-firewall]).

**OpenAI Codex cloud.** `developers.openai.com/codex/cloud/environments` redirects to
`learn.chatgpt.com`. The agent runs in "a default container image called `universal`"; the
`openai/codex-universal` repository is a reference build on Ubuntu 24.04 that picks language
versions from `CODEX_ENV_*` variables and installs several with mise. A setup script runs with
internet access, and Codex "caches the resulting container state" for up to 12 hours; a change to
the scripts, variables, or secrets invalidates it, and a maintenance script runs when a cached
container resumes. Internet access is off by default in the agent phase, and secrets "are removed
before the agent phase starts". The environment is configured in the web settings; no repository
file is described ([codex-env], [codex-universal]).

**Cursor cloud agents.** `cursor.com/docs` redirects to `docs.grok.com/build`, where the product is
called Grok Build; the schema is at `cursor.com/schemas/environment.schema.json`. The repository
file is `.cursor/environment.json`, with `baseInstall` for system packages and toolchains,
`install` after the clone, `start` at each agent start, and `terminals`. A Build is "a bootable
snapshot" that keeps "disk state only", and both install scripts "must be idempotent". A `build`
key takes a Dockerfile that replaces the default image. Builds use the default branch. The default
user isn't stated; the examples use `sudo` ([cursor-setup], [cursor-schema]).

**Devin.** The environment is a virtual machine snapshot built from blueprints in YAML, with
`initialize` steps that are saved in the snapshot and `maintenance` steps. A repository blueprint is
`.devin/blueprint.yaml` on the default branch. Builds run when a blueprint is saved and about every
24 hours. The user that the steps run as isn't stated ([devin-env], [devin-blueprints]).

**mise and `.tool-versions`.** mise installs language runtimes and command-line tools under
`~/.local/share/mise` without root. Python comes as a prebuilt archive "which needs no compiler or
system libraries"; Ruby and Erlang compile from source where no prebuilt archive fits, and Alpine
compiles by default. System packages are a separate `[bootstrap.packages]` table that mise applies
"only when you ask" and that needs root or `sudo`. The documentation names `sh.rustup.rs`,
`dl.google.com/go`, `nodejs.org/dist`, `mise-versions.jdx.dev`, and GitHub releases as download
hosts; of these the allowlist has `nodejs.org`. An untrusted `mise.toml` loads its tool versions
and tasks and not its `[env]` or `[hooks]`, and `mise install` trusts the active configuration.
asdf's `.tool-versions` has `name version` lines only ([mise-docs], [asdf-docs]). The hosts weren't
measured.

**Codespaces prebuilds**, a first-party consumer of `devcontainer.json`. A prebuild runs "up to
and including any `onCreateCommand` and `updateContentCommand` commands", per branch and
configuration file. No first-party coding agent's documentation was found that builds its
environment from `devcontainer.json` ([codespaces-prebuilds]).

## Comparison

The candidates: (a) the per-worker `container.image` of today; (b) a Dockerfile for usine in the
repository; (c) `devcontainer.json` as the source; (d) a setup script that runs as root, with its
result kept as an image; (e) a version manager such as mise, run as the attempt user. A cell says
"unknown" where no finding supports an answer. (b) was probed through the Dev Containers CLI, which
runs `docker buildx build`; (d) and (e) weren't probed. The last row lists the parts that each
candidate adds to what exists today; it follows from the rows above and wasn't measured.

| | (a) Per-worker image | (b) Dockerfile in the repository | (c) `devcontainer.json` | (d) Root setup script kept as an image | (e) Version manager as the attempt user |
| --- | --- | --- | --- | --- | --- |
| Works behind the gateway | The image is built elsewhere and pulled from `ghcr.io`, which the allowlist has (read). A second repository must be in the image (read). | Built with the allowlist alone when the base is on `ghcr.io` and every download host is listed; a Docker Hub base is refused (verified). `RUN` steps need the proxy passed in and host networking (verified locally, read for a worker). | The same limits, and: the usual `mcr.microsoft.com` base is refused; the rust and python features built, the go feature didn't (verified). | Unknown: not probed. In `RUN` steps, Debian packages, `rustup-init`, crates, wheels, and Go modules passed the allowlist (verified). | Unknown: not probed. Of the hosts in mise's documentation, the allowlist has `nodejs.org` (read). |
| SSH worker with a container runtime | Yes, today (read). | Unknown: needs a build on the worker or a pull. Docker 29 built it locally (verified); `podman build` wasn't run. | The CLI needs Node.js and Docker or Podman; `build` ran locally (verified). `up` replaces the entrypoint, and runs `initializeCommand` on the host (read). | Unknown. | Unknown. No root is needed for the tools (read). |
| SSH worker without a runtime | Not used: the machine's tools serve every attempt (read). | No image can be built or run (read). | The same. | The same. | Unknown; the install folder is per user, so attempts would share it (read). |
| Provisioned Boat and boxd machines | boxd: the image is in the snapshot, so a new image means a new snapshot or a pull per machine. Boat: pulled on each new machine (read). | Unknown cost: a build or a pull on a machine that serves one attempt (boxd) or `reuse.attempts` attempts (Boat). | The same. | The same. | Unknown. |
| Cloudflare sandbox | Not used: the worker's configuration has the name of one image of the deployed Worker (read). | An image must be a named entry of the deployed Worker, built at deploy time by the operator; up to 100 (read). | Unknown; the same constraint applies to an image built from it. | Unknown. A process has root's capabilities and the disk is writable; a snapshot is tied to its image (read). | Unknown. |
| Survives a harness update without the user acting | No: Codex and OpenCode versions are checked at preflight, and the README has the operator set a new tag (read). | If the CLIs are in the image: no, the base tag changes with every update (read). If they are mounted: the mounted tree ran in images with glibc 2.28 or later, tini excepted, and not on musl (verified, arm64). | The same as (b). | The same as (b). | The image isn't changed, so each release's image is used; this follows from the candidate and wasn't probed. |
| Covers system libraries | Yes (read: `infra/desktop-worker-image/Dockerfile:13-17`). | Yes: Debian packages installed in the build (verified). | Yes: a Dockerfile, or features that run as root (verified for rust and python). | Yes, as root. | No: `[tools]` has no system packages, and `[bootstrap.packages]` needs root, which the attempt user doesn't have (read). |
| Covers caches | No: two volumes with fixed names and paths (read). | No field for it. | `mounts` can declare a named volume and its target (read); nothing in usine reads it. | No field for it. | The tools are in one folder, `~/.local/share/mise`; build caches are elsewhere (read). |
| Cost on a fresh machine | A pull of a 3.73 GB image, against 2.9 GB (verified sizes; pull time unknown). | A build: 156 s locally for Go, Python, and Rust on the attempt image, base pull included (verified). On a worker: unknown. | 87 s and 80 s for one feature locally; about 6 minutes for three features with the go tools (verified). | Unknown. | Unknown. |
| What a pull request that edits it can do | Nothing: the operator sets the image (read). | `RUN` steps run as root in the build; on a worker behind the gateway they need the host's network (read). Unknown beyond that. | With `build`: what (b) can, and features that run as root. With `up`: also `initializeCommand` on the host, bind mounts of host paths, `runArgs`, `privileged`, and whatever the image's label declares (read). | Unknown. | `mise install` trusts the active configuration, so hooks and environment run as the attempt user (read). |
| What usine would own | The published image, and the derived image per release (read). | A build or pull per repository, the storage and removal of those images, and where the CLIs come from. | The same, the CLI and its version, and which properties to refuse. | The same as (b), and when the kept image is out of date. | The version manager in the image, a cache for its folder, and its hosts on the allowlist. |

Where the others read the declaration: Copilot, Cursor, and Devin read it from the default branch;
Codex keeps it in settings; Codespaces prebuilds are per branch (read).

## Open questions

1. Do the amd64 builds of the CLIs have the same glibc floor? Node.js documents 2.28 for both
   architectures; the other binaries were measured on arm64 only.
2. Does a full agent turn work with mounted CLIs in a foreign image: the shell that Claude Code's
   tools use, Codex's sandbox, Git, and a home without a passwd entry? Only `--version` and status
   commands ran.
3. Does a build work on a real worker behind the gateway: with rootless Podman and buildah, with
   the gateway proxy's ClientHello check, with the worker's resolver, and with host networking
   under its nftables rules?
4. How long do the image pull and an image build take on a worker, a Boat machine, and a boxd
   machine, and how much disk do per-repository images use there?
5. Which hosts does mise contact for Rust, Python, Go, Java, and Node.js, and does any install
   finish with the allowlist alone?
6. Does a `target` directory shared by concurrent attempts of one repository save time, and how
   does it behave when two attempts build at once? Cargo's documentation doesn't say.
7. Can a Cloudflare sandbox install a toolchain after start through the outbound handlers, how
   long does that take, and does a snapshot restore faster than an install?
8. What is the size and start time of a sandbox image with a Rust toolchain, within the 20 GB
   disk of `standard-4`?
9. Does Boat's base machine keep a pulled or built image across the attempts of a reused machine,
   and how many attempts does a machine serve in practice?
10. What do Copilot, Cursor, and Devin run their setup as: root or a user with `sudo`? Their pages
    don't state it.

## Sources

- usine at `9104ef8ff`: `infra/worker-image/`, `infra/desktop-worker-image/`,
  `infra/hetzner/cloud-init.yaml`, `infra/hetzner/gateway/` (`README.md`, `egress-allowlist`,
  `worker-cloud-init.yaml`, `worker-nftables.conf`), `infra/boat/build-snapshot.sh`,
  `infra/boxd/build-snapshot.mjs`, `scripts/worker-image/generate.mjs`,
  `packages/executor/src/ssh/` (`container.ts`, `image.ts`, `disk.ts`, `preflight.ts`,
  `gateway/environment.ts`), `packages/executor/src/remote/` (`container.ts`, `remote.ts`),
  `packages/executor/src/salvage.ts`, `packages/executor/README.md`,
  `packages/agents/src/harness/` (descriptors, `catalog.ts`, `harness.ts`, each `preflight.ts`),
  `packages/agents/src/child-host/` (`child-host.ts`, `process.ts`),
  `packages/config/src/factory.ts`, `packages/gateway/` (`README.md`, `src/proxy/proxy.ts`,
  `src/attachment/attachment.ts`, `src/caller/caller.ts`), `packages/cloudflare/`, and the worker
  pages under `apps/docs/src/content/docs/`.
- Dev Containers: the reference CLI at tag v0.93.0 ([dc-cli]), the specification ([dc-ref]), and
  the features repository at commit `0eba3ba` ([dc-features]).
- GitHub Actions runner at tag v2.339.1.

[node-building]: https://github.com/nodejs/node/blob/v22.x/BUILDING.md#platform-list
[runner-info]: https://github.com/actions/runner/blob/v2.339.1/src/Runner.Worker/Container/ContainerInfo.cs#L54-L56
[runner-mounts]: https://github.com/actions/runner/blob/v2.339.1/src/Runner.Worker/ContainerOperationProvider.cs#L292-L327
[runner-exec]: https://github.com/actions/runner/blob/v2.339.1/src/Runner.Worker/Handlers/StepHost.cs#L135-L221
[runner-node]: https://github.com/actions/runner/blob/v2.339.1/src/Runner.Worker/Handlers/NodeScriptActionHandler.cs#L128-L130
[actions-container]: https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/run-jobs-in-a-container
[actions-node20]: https://github.blog/changelog/2026-09-23-node-20-is-no-longer-available-in-github-actions/
[dc-cli]: https://github.com/devcontainers/cli/tree/v0.93.0/src
[dc-ref]: https://containers.dev/implementors/json_reference/
[dc-features]: https://github.com/devcontainers/features/tree/0eba3ba986dfe43c13cf9adb780f8c9d74055bae/src
[vscode-dc]: https://code.visualstudio.com/docs/devcontainers/containers
[cf-policy]: https://developers.cloudflare.com/containers/configuration/scheduling-policy/
[cf-api]: https://developers.cloudflare.com/containers/api/durable-object-container/
[cf-deploy]: https://developers.cloudflare.com/containers/guides/deploy/
[cf-images]: https://developers.cloudflare.com/containers/guides/image-management/
[cf-limits]: https://developers.cloudflare.com/containers/platform/limits/
[cf-architecture]: https://developers.cloudflare.com/containers/concepts/architecture/
[cf-faq]: https://developers.cloudflare.com/containers/faq/
[cf-snapshots]: https://developers.cloudflare.com/containers/guides/snapshots/
[cf-backups]: https://developers.cloudflare.com/sandbox/reference/directory-backups/
[cf-example]: https://developers.cloudflare.com/sandbox/commands/run-tests-from-a-git-repository/
[cargo-home]: https://doc.rust-lang.org/cargo/guide/cargo-home.html#caching-the-cargo-home-in-ci
[cargo-build-cache]: https://doc.rust-lang.org/cargo/reference/build-cache.html#shared-cache
[copilot-env]: https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/customize-cloud-agent/customize-the-agent-environment
[copilot-firewall]: https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/customize-the-firewall
[codex-env]: https://learn.chatgpt.com/docs/environments/cloud-environment
[codex-universal]: https://github.com/openai/codex-universal
[cursor-setup]: https://docs.grok.com/build/agents-window/cloud-agent/setup
[cursor-schema]: https://cursor.com/schemas/environment.schema.json
[devin-env]: https://docs.devin.ai/onboard-devin/environment
[devin-blueprints]: https://docs.devin.ai/onboard-devin/environment/git-backed-blueprints
[mise-docs]: https://github.com/jdx/mise/tree/main/docs
[asdf-docs]: https://github.com/asdf-vm/asdf/blob/master/docs/manage/configuration.md
[codespaces-prebuilds]: https://docs.github.com/en/codespaces/prebuilding-your-codespaces/about-github-codespaces-prebuilds
