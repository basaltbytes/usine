# Releasing Usine Desktop

This guide covers release channels, the CI signing and publishing boundary, required credentials, manifest formats, and local packaging checks for Usine Desktop (`apps/rune`).

CI builds Usine Desktop for macOS, Linux, and Windows on x64 and Arm64. Packaged installers include a matching `@usine/server` runtime and pinned Node.js binary (`apps/rune/packaging/node-runtime.json`). Local instance folders work without a separate Node.js or server installation.

## Channels and server pairing

Desktop releases are paired 1:1 with `@usine/server` npm releases from `.github/workflows/release.yml`, which calls `.github/workflows/desktop-release.yml` with the published `@usine/server` version and exact `commit_sha`.

| Channel | Trigger | Version format | npm `@usine/server` | GitHub releases | Homebrew cask |
| --- | --- | --- | --- | --- | --- |
| `stable` | Changesets version PR merges to `main` and publishes `@usine/server` | `X.Y.Z` (rejects `-next.` / `-check.`) | `latest` | `desktop-v<version>` (`--latest`) + `desktop-stable` (`stable.json`) | Updates `Casks/usine.rb` in `basaltbytes/homebrew-tap` |
| `next` | Successful push CI on `main` with desktop or API changes, or a manual Next dispatch | `X.Y.Z-next.<run>.g<sha7>.<attempt>.<try>` via `scripts/release/next.mjs` | `next` | `desktop-v<version>` (`--prerelease`) + `desktop-next` (`next.json`) | Not updated |
| `check` | `gh workflow run release.yml -f channel=check` (or `desktop-release.yml`) | `<server_version>-check.<run>` (overridable) | Skipped | Skipped | Skipped |

Compile-time build metadata is stamped by `apps/rune/crates/core/build.rs`:

- `USINE_RELEASE` sets `USINE_CLIENT_VERSION` (defaults to `apps/server/package.json`).
- `USINE_API_CONTRACT_HASH` sets the 0.x API fingerprint. The plan job builds `@usine/api` at `commit_sha` and sends the value from `packages/api/dist/contract.txt` to each native build. Changing the release suffix leaves this fingerprint intact.
- `USINE_BUILD_CHANNEL` sets `USINE_BUILD_CHANNEL` (`stable` on `stable`; `next` on `next` and `check`; `dev` locally).
- `USINE_SIGNING_TEAM` embeds `APPLE_TEAM_ID` so the desktop updater verifies macOS update bundles against the expected Apple Team ID.
- `USINE_LINUX_SIGNING_KEY` embeds the 64-character lowercase hexadecimal raw Ed25519 public key so the Linux updater verifies downloaded `.tar.gz` update archives against `.tar.gz.sig`.
- `USINE_WINDOWS_PUBLISHER` sets the expected Authenticode publisher and the company name in the executable.

## Automatic Next releases

The Release workflow accepts successful push CI for the exact commit at the tip of `main` in `basaltbytes/usine`. Pull request runs, manual CI runs, and failed or canceled checks cannot start an automatic release. Automatic and manual Next runs share a queue through signing and publication. A queued run checks the current branch tip before publishing.

The read-only `plan-next` job verifies the `next.json` entry in `SHA256SUMS` and resolves the versioned tag named by the manifest. The moving `desktop-next` tag can advance during an upload. Comparing against the versioned tag preserves unpublished changes across failures and ignores changes that a later commit reverts.

The job compares desktop source files, Cargo inputs, bundled runtime staging inputs (`node-runtime.json`, `stage-node.mjs`, `stage-server.mjs`, `Node.entitlements`), and packaging and signing files for macOS, Linux, and Windows. It excludes dedicated test files, docs, and the Homebrew cask template. A production source file that also contains tests counts as a desktop input. The job compares the generated API fingerprint with `release.api_contract` in the manifest, so changing only the server release string doesn't require a new app. For older manifests without this field, changes to workspace package sources or dependencies can trigger the first build that records it.

Before publishing to npm, the workflow rejects an older run if a newer one already owns `@usine/server@next`. Before updating the desktop channel, it checks that the npm version still matches the app. If a partial upload leaves an invalid manifest or checksum, inspect the release and start a fresh manual Next run on `main` to replace it.

## Versions in the bundled server

`stage-server.mjs` installs the packed `@usine/*` packages with npm from a local registry that has only the versions in `pnpm-lock.yaml` (`scripts/lockfile-registry/registry.mjs`), so a commit stages the same dependencies on any day. npm downloads each external tarball from `registry.npmjs.org` at its exact version and checks it against the lockfile's integrity. These installs ignore the npm configuration of the user and the host, such as a registry for one scope in `~/.npmrc`; to use a proxy, set `HTTPS_PROXY`. `scripts/release/staged-server.test.mjs` compares the staged packages with the lockfile. The `packed` CI job uses the same registry.

The registry reads `bin` entries and install scripts from `node_modules`, so run `pnpm install --frozen-lockfile` before you stage the server.

## CI security boundary

`.github/workflows/desktop-release.yml` separates unprivileged build/verification jobs from privileged signing/publishing jobs across a strict digest-verified boundary:

```text
Unprivileged jobs (no environment, no custom secrets, contents: read)
  plan ──► stage-server ──► build-macos (arm64, x64) ──[SHA256SUMS + digests]──┐
                        ├──► build-windows (x64, arm64) ──[SHA256SUMS + digests]┤
                        └──► build-linux (x64, arm64) ──[SHA256SUMS + digests]──┤
                                                                                ▼
Privileged environment (`environment: release`, sparse-checkout `.github/release` only)
  sign-macos (Developer ID + notarytool, step-scoped credentials) ──[digests]──┐
  sign-windows, sign-windows-engine, sign-windows-installers ───────[digests]──┤
  sign-linux (Ed25519 .tar.gz.sig, step-scoped private key) ────────[digests]──┤
                                                                               ▼
Unprivileged verification & staging
  windows-setup-engine and windows-installers run between Windows signing jobs.
  verify-macos (codesign, designated requirement, spctl, smoke) ──┐
  verify-windows (Authenticode, install, smoke, uninstall) ───────┤
  verify-linux (Ed25519 signature, tarball and .deb layout) ──────┼──[digests]──┐
  homebrew-stage (stable only: render + ruby -c + brew style) ────┘             ▼
Privileged environment (`environment: release`, sparse-checkout `.github/release` only)
  publish-versioned (desktop-v<version>) ──► homebrew (stable: push-homebrew.sh) ──► publish-channel (<channel>.json)
```

Key invariants enforced by the workflow and `.github/release/` scripts:

- **Sparse checkout**: `sign-macos`, `sign-linux`, the three Windows signing jobs, `publish-versioned`, `homebrew`, and `publish-channel` check out only `.github/release` at `needs.plan.outputs.commit_sha` (`persist-credentials: false`). They never execute scripts or code from `apps/` or `packages/`.
- **Digest-pinned handoff**: Every artifact producer runs `.github/release/write-checksums.sh` to write `SHA256SUMS` and emits the 64-hex SHA-256 of `SHA256SUMS` as a job output. Every consumer runs `.github/release/verify-artifacts.sh` with `USINE_DIGESTS`, rejecting symlinks, non-regular files, path traversal, extra or missing files, and digest mismatches.
- **Step-scoped credentials**: Signing and deploy secrets are passed only to the steps that use them and are never written to `$GITHUB_ENV`. `.github/release/macos-credentials.sh` creates a `0700` temporary directory, imports the `.p12` into an ephemeral keychain, writes the `.p8` notary key with `umask 077`, and registers `trap macos_credentials_cleanup EXIT`. `sign-linux` writes the Ed25519 key into a `0700`/`0600` temp file with `trap` cleanup and asserts that its derived public key matches `USINE_LINUX_SIGNING_KEY`.
- **Bundle inspection and inside-out signing**: `.github/release/sign-macos.sh` rejects archives with unexpected top-level entries, symlinks inside `Usine.app`, half-bundled `node`/`server` payloads, invalid `Info.plist` metadata, wrong Mach-O architectures, or any Mach-O binary other than `Contents/MacOS/usine-rune` and `Contents/Resources/node/bin/node`. It signs inside-out with Developer ID Application, Hardened Runtime (`--options runtime`), and secure timestamps (`--timestamp`): `Contents/Resources/node/bin/node` with `.github/release/Node.entitlements` (`allow-jit`, `allow-unsigned-executable-memory`, `disable-library-validation`; no `get-task-allow` or `app-sandbox`), then `Contents/MacOS/usine-rune` and `Usine.app` with `.github/release/Usine.entitlements` (`<dict/>`), then notarizes and staples both `Usine.app` and the `.dmg`.
- **Linux glibc floor and zero-setup verification**: `build-linux-x64` (`ubuntu-latest`) and `build-linux-arm64` (`ubuntu-24.04-arm`) compile inside `apps/rune/packaging/linux/build.Dockerfile` (Debian 12 bookworm), enforce glibc `<= 2.36` on both `usine-rune` and the bundled `node` binary with `.github/release/check-glibc-floor.sh`, package `.tar.gz`, `.deb`, and `.rpm` (installing into `/usr/lib/usine/` with a `/usr/bin/usine-rune` symlink), and run a zero-setup `PATH=/usr/bin:/bin usine-rune --smoke-test` check against the unpacked archive.

## Required `release` environment secrets and variables

Configure these secrets in the GitHub Actions `release` environment and variables at the repository (or `release` environment) level:

| Name | Scope | Purpose |
| --- | --- | --- |
| `APPLE_SIGNING_CERTIFICATE_BASE64` | Secret (`release`) | Base64-encoded `.p12` containing the **Developer ID Application** certificate and private key for `APPLE_TEAM_ID`. |
| `APPLE_SIGNING_PASSWORD` | Secret (`release`) | Password unlocking the `.p12` certificate archive. |
| `APPLE_NOTARY_KEY_BASE64` | Secret (`release`) | Base64-encoded App Store Connect API private key (`.p8`) for `xcrun notarytool`. |
| `APPLE_NOTARY_KEY_ID` | Secret (`release`) | App Store Connect API Key ID matching the `.p8` key. |
| `APPLE_NOTARY_ISSUER` | Secret (`release`) | App Store Connect Issuer ID (UUID). |
| `APPLE_TEAM_ID` | Repository variable | 10-character uppercase alphanumeric Apple Team ID. Must be a repository variable so unprivileged `build-macos` and `verify-macos` can read `vars.APPLE_TEAM_ID`. |
| `LINUX_SIGNING_PRIVATE_KEY_PEM` | Secret (`release`) | Raw PKCS#8 PEM Ed25519 private key for signing Linux `.tar.gz` update archives with `.github/release/sign-linux.sh`. |
| `USINE_LINUX_SIGNING_KEY` | Repository variable | 64-character lowercase hexadecimal raw 32-byte Ed25519 public key matching `LINUX_SIGNING_PRIVATE_KEY_PEM`. Must be a repository variable so unprivileged `build-linux-*` and `verify-linux` jobs can embed and verify it. |
| `HOMEBREW_TAP_DEPLOY_KEY` | Secret (`release`) | Raw OpenSSH private deploy key (not base64) with write access to `basaltbytes/homebrew-tap` (which must have an initial `main` branch commit). |
| `HOMEBREW_CASK_ENABLED` | Variable (`release` or repo) | Set to `true` once `basaltbytes/homebrew-tap` is active so `publish-channel` passes `--brew-published` to `generate-manifest.mjs` after `homebrew` pushes `Casks/usine.rb`, advertising the `brew` distribution in `stable.json`. |

### Unsigned-skip vs. fail-closed behavior

- **`stable` (fail-closed)**: Missing any Apple credential fails `sign-macos` immediately; missing `LINUX_SIGNING_PRIVATE_KEY_PEM` or `USINE_LINUX_SIGNING_KEY` fails `sign-linux` immediately; `publish-versioned` fails unless both macOS and Linux artifacts are signed and verified.
- **`next` and `check` (graceful unsigned skip)**: If Apple credentials are missing, `sign-macos` logs a warning, lists the missing variables in the job summary, and exits `0` with `signed=false` (`verify-macos`, `publish-versioned`, and `publish-channel` are skipped). If Linux signing credentials are missing, `sign-linux` logs a warning and exits `0` with `signed=false` (`verify-linux` is skipped, and `next` still publishes signed macOS builds without `install-linux.sh` until Linux signing keys are provisioned). Builds, glibc checks, packaging, and zero-setup smoke tests still run and fail on errors.
- **Homebrew tap push**: On signed `stable` runs, `homebrew-stage` renders `Casks/usine.rb` and lints it with `ruby -c` and `brew style`. After `publish-versioned` uploads `desktop-v<version>`, `homebrew` pushes the cask to `basaltbytes/homebrew-tap` before `publish-channel` generates and publishes `stable.json`. If `HOMEBREW_TAP_DEPLOY_KEY` is unset and `HOMEBREW_CASK_ENABLED` is not `true`, `homebrew` logs a notice, emits `pushed=false`, and skips pushing. Once `HOMEBREW_CASK_ENABLED=true`, missing `HOMEBREW_TAP_DEPLOY_KEY` or a push failure fails `homebrew` before `publish-channel` runs, so `stable.json` never advertises an unpushed cask.

## Windows signing and packaging

Create an Azure Artifact Signing account and certificate profile. Assign the **Artifact Signing Certificate Profile Signer** role to the Azure identity on that profile. Add a federated credential to the identity with these values.

| Field | Value |
| --- | --- |
| Issuer | `https://token.actions.githubusercontent.com` |
| Subject | `repo:basaltbytes/usine:environment:release` |
| Audience | `api://AzureADTokenExchange` |

Set the following secrets in the GitHub `release` environment.

| Secret | Value |
| --- | --- |
| `AZURE_CLIENT_ID` | Application ID of the signing identity |
| `AZURE_TENANT_ID` | Microsoft Entra tenant ID |
| `AZURE_SUBSCRIPTION_ID` | Azure subscription ID |
| `AZURE_TRUSTED_SIGNING_ENDPOINT` | Regional Artifact Signing endpoint |
| `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME` | Signing account name |
| `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE` | Certificate profile name |

Set the repository variable `USINE_WINDOWS_PUBLISHER` to the certificate's subject name. The build jobs read this variable outside the `release` environment. Only the three signing jobs request `id-token: write` to sign in to Azure through OpenID Connect.

If a value is missing, `sign-windows` lists the missing names in the step summary. The workflow tests unsigned installers, retains them as workflow artifacts for five days, and omits Windows from the release and channel manifest.

If any Windows job fails, skips, or is canceled, `publish-versioned` lists the affected jobs in the step summary. The versioned release and channel manifest still publish without Windows when the macOS and Linux checks pass. Set the repository variable `WINDOWS_RELEASE_ENABLED=true` to require every Windows job to succeed on `stable`. With this setting, missing credentials or an incomplete Windows build, signing, packaging, or verification step stops publication on `stable`.

1. `build-windows-x64` runs on `windows-2025` and `build-windows-arm64` runs on `windows-11-arm`. Each builds and smoke-tests the executable with the staged server and pinned Node.js runtime.
2. `sign-windows` signs both copies of `usine-rune.exe`. The bundled `node.exe` retains its Node.js release signature.
3. `windows-setup-engine` runs `package-windows.ps1 -ExtractSignedEngine`. Inno Setup 6.7.1 writes `uninst-*.e32` and stops for external signing. `sign-windows-engine` signs these files so that the temporary Setup process and the installed uninstaller also carry signatures.
4. `windows-installers` uses the same compiler version and `-SignedEngineDir` to build the installer and update ZIP. It installs silently, runs `--smoke-test`, uninstalls, and checks that user data survives.
5. `sign-windows-installers` signs each `-setup.exe`. On each native runner, `verify-windows` checks the publisher, signature status, and timestamp on the installer, app, and uninstaller, and repeats the installation test.
6. After verification, `publish-versioned` uploads the two ZIPs and two installers. `publish-channel` includes `windows-x64`, `windows-arm64`, `windows-x64-setup`, and `windows-arm64-setup` in the channel manifest.

## GitHub releases and manifest format

`.github/release/publish-github-release.sh` publishes two GitHub Releases across two workflow phases (`--phase versioned`, then `--phase channel` after `homebrew` on `stable`), verifying every uploaded file by re-downloading it and comparing file sizes and SHA-256 digests:

1. **Versioned release (`desktop-v<version>`)**: Uploads all signed artifacts, `install-linux.sh` (rendered by `.github/release/render-install-linux.sh` with the production Ed25519 public key embedded when Linux artifacts are included), and a unified `SHA256SUMS`, then verifies the download first so channel manifests and Homebrew casks never point at missing files. Marked `--latest` on `stable` and `--prerelease --latest=false` on `next`.
2. **Static channel release (`desktop-stable` or `desktop-next`)**: Force-moves the channel tag to `commit_sha`, uploads `<channel>.json` (`stable.json` or `next.json`), the same rendered `install-linux.sh` (when Linux artifacts are included), and `SHA256SUMS` (`--latest=false`), and verifies the download.

Desktop clients fetch manifests from:

- `https://github.com/basaltbytes/usine/releases/download/desktop-stable/stable.json`
- `https://github.com/basaltbytes/usine/releases/download/desktop-next/next.json`

Override the manifest base URL during testing with `USINE_UPDATE_BASE_URL` (HTTP loopback URLs are allowed only in debug and test builds).

`.github/release/generate-manifest.mjs` emits schema version `1`:

```json
{
  "schema": 1,
  "app": "usine",
  "artifact": "desktop",
  "channel": "stable",
  "release": {
    "version": "0.1.0",
    "api_contract": "455bdcdcb7df3ca8",
    "published_at": "2026-12-13T12:00:00Z",
    "notes_url": "https://github.com/basaltbytes/usine/releases/tag/desktop-v0.1.0",
    "rollout_percent": 100,
    "required": false,
    "targets": {
      "macos-arm64": {
        "url": "https://github.com/basaltbytes/usine/releases/download/desktop-v0.1.0/usine-0.1.0-macos-arm64.zip",
        "size": 12345678,
        "sha256": "<64-hex-sha256>"
      },
      "macos-arm64-dmg": {
        "url": "https://github.com/basaltbytes/usine/releases/download/desktop-v0.1.0/usine-0.1.0-macos-arm64.dmg",
        "size": 12345678,
        "sha256": "<64-hex-sha256>"
      },
      "macos-x64": {
        "url": "https://github.com/basaltbytes/usine/releases/download/desktop-v0.1.0/usine-0.1.0-macos-x64.zip",
        "size": 12345678,
        "sha256": "<64-hex-sha256>"
      },
      "macos-x64-dmg": {
        "url": "https://github.com/basaltbytes/usine/releases/download/desktop-v0.1.0/usine-0.1.0-macos-x64.dmg",
        "size": 12345678,
        "sha256": "<64-hex-sha256>"
      }
    },
    "distributions": [
      { "kind": "direct" }
    ]
  }
}
```

When `--brew-published` is passed on `stable`, `distributions` also includes `{ "kind": "brew", "cask": "basaltbytes/tap/usine", "version": "<version>", "command": "brew upgrade --cask basaltbytes/tap/usine" }`.

The app compares `api_contract` with the fingerprint of the connected instance. While they differ, it holds the update instead of installing it by itself, unless `required` is `true`. A manifest that omits `api_contract` or sets it to `null` never holds an update. The app rejects a manifest with any other `api_contract` that isn't 16 lowercase hex digits.

Clients validate that target URLs stay same-origin over HTTPS under `/basaltbytes/usine/releases/download/`, stream-verify exact byte size and SHA-256, apply deterministic per-install `rollout_percent` bucketing, and compare version/SHA equality rather than SemVer ordering so rollbacks and `stable` <-> `next` channel switches work reliably.

## Local packaging and verification

Run these commands from the repository root.

Regenerate the Linux PNG, Windows ICO, and macOS ICNS from `apps/rune/packaging/linux/usine.svg`. The Windows icon requires Python 3. Pass `--skip-macos` to generate the Linux and Windows icons without `iconutil`.

```sh
apps/rune/scripts/generate-icons.sh
```

Stage the pinned Node.js runtime and self-contained `@usine/server` payload, then build and assemble an ad-hoc macOS `.app` bundle and unsigned update `.zip` (replace `arm64` with `x64` on Intel Macs):

```sh
VERSION=$(jq -r .version apps/server/package.json)

node apps/rune/scripts/stage-node.mjs \
  --target macos-arm64 \
  --out-dir /tmp/usine-node

node apps/rune/scripts/stage-server.mjs \
  --out-dir /tmp/usine-server \
  --version "$VERSION" \
  --node-bin /tmp/usine-node/bin/node

USINE_RELEASE="$VERSION" USINE_BUILD_CHANNEL=dev \
  cargo build --manifest-path apps/rune/Cargo.toml --release --locked

apps/rune/scripts/bundle-macos.sh \
  --binary apps/rune/target/release/usine-rune \
  --version "$VERSION" \
  --channel dev \
  --arch arm64 \
  --node-dir /tmp/usine-node \
  --server-dir /tmp/usine-server \
  --out-dir /tmp/usine-bundle \
  --ad-hoc
```

Validate the assembled bundle against the Info.plist, architecture, bundled runtime, entitlement, and code-signing contract (use `--mode signed --team-id <TEAM_ID>` for Developer ID bundles) and verify zero-setup local startup:

```sh
apps/rune/scripts/validate-macos-app.sh \
  --bundle /tmp/usine-bundle/Usine.app \
  --version "$VERSION" \
  --channel dev \
  --arch arm64 \
  --mode ad-hoc \
  --require-bundled

PATH=/usr/bin:/bin /tmp/usine-bundle/Usine.app/Contents/MacOS/usine-rune --smoke-test "$(mktemp -d)"
```

Render and lint the Homebrew cask template (`apps/rune/packaging/homebrew/usine.rb.in`):

```sh
apps/rune/scripts/render-homebrew-cask.sh \
  --version 0.1.0 \
  --arm64-url https://github.com/basaltbytes/usine/releases/download/desktop-v0.1.0/usine-0.1.0-macos-arm64.dmg \
  --arm64-sha256 <64-hex-arm64-sha256> \
  --x64-url https://github.com/basaltbytes/usine/releases/download/desktop-v0.1.0/usine-0.1.0-macos-x64.dmg \
  --x64-sha256 <64-hex-x64-sha256> \
  --out /tmp/usine-tap/Casks/usine.rb

brew style /tmp/usine-tap/Casks/usine.rb
```

Run a CI desktop dry run without touching npm, GitHub Releases, or Homebrew:

```sh
gh workflow run release.yml -f channel=check
```

Trigger a paired `next` prerelease (npm `@usine/*@next` + `desktop-next`):

```sh
gh workflow run release.yml --ref main -f channel=next
```
