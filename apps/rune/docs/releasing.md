# Releasing Usine Desktop

This guide covers release channels, the CI signing and publishing boundary, required credentials, manifest formats, and local packaging checks for Usine Desktop (`apps/rune`).

macOS (`arm64` and `x64`) disk images, auto-update archives, channel manifests, and the Homebrew cask are built and published by CI. Linux and Windows packaging and updater scaffolding are checked into the repository for follow-up CI rollout.

## Channels and server pairing

Desktop releases are paired 1:1 with `@usine/server` npm releases from `.github/workflows/release.yml`, which calls `.github/workflows/desktop-release.yml` with the published `@usine/server` version and exact `commit_sha`.

| Channel | Trigger | Version format | npm `@usine/server` | GitHub releases | Homebrew cask |
| --- | --- | --- | --- | --- | --- |
| `stable` | Changesets version PR merges to `main` and publishes `@usine/server` | `X.Y.Z` (rejects `-next.` / `-check.`) | `latest` | `desktop-v<version>` (`--latest`) + `desktop-stable` (`stable.json`) | Updates `Casks/usine.rb` in `basaltbytes/homebrew-tap` |
| `next` | Successful push CI on `main` with desktop or API changes, or a manual Next dispatch | `X.Y.Z-next.<run>.g<sha7>.<attempt>.<try>` via `scripts/release/next.mjs` | `next` | `desktop-v<version>` (`--prerelease`) + `desktop-next` (`next.json`) | Not updated |
| `check` | `gh workflow run release.yml -f channel=check` (or `desktop-release.yml`) | `<server_version>-check.<run>` (overridable) | Skipped | Skipped | Skipped |

Compile-time build metadata is stamped by `apps/rune/crates/core/build.rs`:

- `USINE_RELEASE` sets `USINE_CLIENT_VERSION` (defaults to `apps/server/package.json`).
- `USINE_API_CONTRACT_HASH` sets the 0.x API fingerprint. The plan job builds `@usine/api` at `commit_sha` and sends the value from `packages/api/dist/contract.txt` to both Mac builds. Changing the release suffix leaves this fingerprint intact.
- `USINE_BUILD_CHANNEL` sets `USINE_BUILD_CHANNEL` (`stable` on `stable`; `next` on `next` and `check`; `dev` locally).
- `USINE_SIGNING_TEAM` embeds `APPLE_TEAM_ID` so the desktop updater verifies macOS update bundles against the expected Apple Team ID.

## Automatic Next releases

The Release workflow accepts successful push CI for the exact commit at the tip of `main` in `basaltbytes/usine`. Pull request runs, manual CI runs, and failed or canceled checks cannot start an automatic release. Automatic and manual Next runs share a queue through signing and publication. A queued run checks the current branch tip before publishing.

The read-only `plan-next` job verifies the checksum of `next.json` and resolves the versioned tag named by the manifest. The moving `desktop-next` tag can advance during an upload. Comparing against the versioned tag preserves unpublished changes across failures and ignores changes that a later commit reverts.

The job compares desktop source files, Cargo inputs, and Mac bundle and installer files. It excludes dedicated test files, docs, and packaging for other platforms. A production source file that also contains tests counts as a desktop input. The job compares the generated API fingerprint with `release.api_contract` in the manifest, so changing only the server release string doesn't require a new app. For older manifests without this field, changes to workspace package sources or dependencies can trigger the first build that records it.

Before publishing to npm, the workflow rejects an older run if a newer one already owns `@usine/server@next`. Before updating the desktop channel, it checks that the npm version still matches the app. If a partial upload leaves an invalid manifest or checksum, inspect the release and start a fresh manual Next run on `main` to replace it.

## CI security boundary

`.github/workflows/desktop-release.yml` separates unprivileged build/verification jobs from privileged signing/publishing jobs across a strict digest-verified boundary:

```text
Unprivileged jobs (no environment, no custom secrets, contents: read)
  plan ──► build-macos (arm64, x64) ──[SHA256SUMS + digest outputs]──┐
                                                                     ▼
Privileged environment (`environment: release`, sparse-checkout `.github/release` only)
  sign-macos (Developer ID + notarytool, step-scoped credentials) ──[SHA256SUMS + digests]──┐
                                                                                            ▼
Unprivileged verification & staging
  verify-macos (codesign, designated requirement, spctl) ───────┐
  homebrew-stage (stable only: render + ruby -c + brew style) ──┼──[digests]──┐
                                                                ▼             ▼
Privileged environment (`environment: release`, sparse-checkout `.github/release` only)
  publish (generate-manifest.mjs + publish-github-release.sh) ──► homebrew (push-homebrew.sh)
```

Key invariants enforced by the workflow and `.github/release/` scripts:

- **Sparse checkout**: `sign-macos`, `publish`, and `homebrew` check out only `.github/release` at `needs.plan.outputs.commit_sha` (`persist-credentials: false`). They never execute scripts or code from `apps/` or `packages/`.
- **Digest-pinned handoff**: Every artifact producer runs `.github/release/write-checksums.sh` to write `SHA256SUMS` and emits the 64-hex SHA-256 of `SHA256SUMS` as a job output. Every consumer runs `.github/release/verify-artifacts.sh` with `USINE_DIGESTS`, rejecting symlinks, non-regular files, path traversal, extra or missing files, and digest mismatches.
- **Step-scoped credentials**: Signing and deploy secrets are passed only to the single `run` step that uses them and are never written to `$GITHUB_ENV`. `.github/release/macos-credentials.sh` creates a `0700` temporary directory, imports the `.p12` into an ephemeral keychain, writes the `.p8` notary key with `umask 077`, and registers `trap macos_credentials_cleanup EXIT`.
- **Bundle inspection before signing**: `.github/release/sign-macos.sh` rejects archives with unexpected top-level entries, symlinks inside `Usine.app`, invalid `Info.plist` metadata, wrong Mach-O architectures, or any Mach-O binary other than `Contents/MacOS/usine-rune`. It signs inside-out with Developer ID Application, Hardened Runtime (`--options runtime`), secure timestamps (`--timestamp`), and minimal entitlements (`.github/release/Usine.entitlements`, no `com.apple.security.app-sandbox`), then notarizes and staples both `Usine.app` and the `.dmg`.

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
| `HOMEBREW_TAP_DEPLOY_KEY` | Secret (`release`) | SSH private deploy key with write access to `basaltbytes/homebrew-tap` (optional; see below). |
| `HOMEBREW_CASK_ENABLED` | Variable (`release` or repo) | Set to `true` once `basaltbytes/homebrew-tap` is active so `publish` passes `--brew-published` to `generate-manifest.mjs` and advertises the `brew` distribution in `stable.json`. |

### Unsigned-skip vs. fail-closed behavior

- **`stable` (fail-closed)**: Missing any of the six Apple credentials (`APPLE_SIGNING_CERTIFICATE_BASE64`, `APPLE_SIGNING_PASSWORD`, `APPLE_NOTARY_KEY_BASE64`, `APPLE_NOTARY_KEY_ID`, `APPLE_NOTARY_ISSUER`, `APPLE_TEAM_ID`) fails `sign-macos` immediately. `publish` also fails if `sign-macos.outputs.signed != 'true'`.
- **`next` and `check` (graceful unsigned skip)**: If any Apple credential is missing, `sign-macos` logs a warning, lists the missing variables in the job summary, and exits `0` with `signed=false`. `verify-macos` is skipped, and on `next`, `publish` skips creating or updating `desktop-v<version>` and `desktop-next` so unsigned builds never reach the update channel. Ad-hoc bundling and validation still run and fail on packaging errors.
- **Homebrew tap push**: On signed `stable` runs, `homebrew-stage` always renders and lints `usine.rb`. If `HOMEBREW_TAP_DEPLOY_KEY` is unset, `homebrew` logs a notice and skips pushing to `basaltbytes/homebrew-tap`.

## GitHub releases and manifest format

`.github/release/publish-github-release.sh` publishes two GitHub Releases in order, verifying every uploaded file by re-downloading it and comparing file sizes and SHA-256 digests:

1. **Versioned release (`desktop-v<version>`)**: Uploads all signed artifacts plus a unified `SHA256SUMS` and verifies the download first, so channel manifests never point at missing files. Marked `--latest` on `stable` and `--prerelease --latest=false` on `next`.
2. **Static channel release (`desktop-stable` or `desktop-next`)**: Force-moves the channel tag to `commit_sha`, uploads `<channel>.json` (`stable.json` or `next.json`) and `SHA256SUMS` (`--latest=false`), and verifies the download.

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

Clients validate that target URLs stay same-origin over HTTPS under `/basaltbytes/usine/releases/download/`, stream-verify exact byte size and SHA-256, apply deterministic per-install `rollout_percent` bucketing, and compare version/SHA equality rather than SemVer ordering so rollbacks and `stable` <-> `next` channel switches work reliably.

## Local packaging and verification

Run these commands from the repository root.

Regenerate `apps/rune/packaging/linux/usine-512.png` and `apps/rune/packaging/macos/AppIcon.icns` from `apps/rune/packaging/linux/usine.svg` (pass `--linux-only` on Linux):

```sh
apps/rune/scripts/generate-icons.sh
```

Build and assemble an ad-hoc macOS `.app` bundle and unsigned update `.zip` (replace `arm64` with `x64` on Intel Macs):

```sh
USINE_RELEASE=0.1.0 USINE_BUILD_CHANNEL=dev \
  cargo build --manifest-path apps/rune/Cargo.toml --release --locked

apps/rune/scripts/bundle-macos.sh \
  --binary apps/rune/target/release/usine-rune \
  --version 0.1.0 \
  --channel dev \
  --arch arm64 \
  --out-dir /tmp/usine-bundle \
  --ad-hoc
```

Validate the assembled bundle against the Info.plist, architecture, entitlement, and code-signing contract (use `--mode signed --team-id <TEAM_ID>` for Developer ID bundles):

```sh
apps/rune/scripts/validate-macos-app.sh \
  --bundle /tmp/usine-bundle/Usine.app \
  --version 0.1.0 \
  --channel dev \
  --arch arm64 \
  --mode ad-hoc
```

Render and syntax-check the Homebrew cask template (`apps/rune/packaging/homebrew/usine.rb.in`):

```sh
apps/rune/scripts/render-homebrew-cask.sh \
  --version 0.1.0 \
  --arm64-url https://github.com/basaltbytes/usine/releases/download/desktop-v0.1.0/usine-0.1.0-macos-arm64.dmg \
  --arm64-sha256 <64-hex-arm64-sha256> \
  --x64-url https://github.com/basaltbytes/usine/releases/download/desktop-v0.1.0/usine-0.1.0-macos-x64.dmg \
  --x64-sha256 <64-hex-x64-sha256> \
  --out /tmp/usine.rb
```

Run a CI desktop dry run without touching npm, GitHub Releases, or Homebrew:

```sh
gh workflow run release.yml -f channel=check
```

Trigger a paired `next` prerelease (npm `@usine/*@next` + `desktop-next`):

```sh
gh workflow run release.yml --ref main -f channel=next
```

## Linux and Windows follow-up scaffolding

Packaging, signing, and platform updater modules for Linux and Windows are scaffolded and ready to plug into `.github/workflows/desktop-release.yml` as additional build/sign legs feeding `publish` through `USINE_DIGESTS`:

- **Linux packaging**: `apps/rune/packaging/linux/` (`build.Dockerfile` pinning Debian 12 / glibc 2.36, `nfpm.yaml.in`, `dev.usine.desktop.desktop`, `usine.svg`, `usine-512.png`) and `apps/rune/scripts/package-linux.sh` (`.tar.gz`, `.deb`, `.rpm`).
- **Linux CI & installer scripts**: `.github/release/check-glibc-floor.sh` (enforces glibc `<= 2.36`), `.github/release/sign-linux.sh` (detached 64-byte Ed25519 `.sig` over `dev.usine.desktop.linux-artifact.v1\n<sha256>\n`), and `.github/release/install-linux.sh` (user-local versioned layout under `~/.local/share/usine-rune`).
- **Platform updater backends**: `apps/rune/crates/core/src/updater/platform/linux.rs` (package-manager detection, Ed25519 verification, atomic symlink swap) and `apps/rune/crates/core/src/updater/platform/windows.rs` (per-user versioned layout, Authenticode verification, update handoff).
- **Manifest targets**: `.github/release/generate-manifest.mjs` and `apps/rune/crates/core/src/updater/protocol.rs` recognize target keys for `linux-{x64,arm64}` (`.tar.gz`, `.tar.gz.sig`, `.deb`, `.rpm`) and `windows-{x64,arm64}` (`.zip`, `-setup.exe`).
