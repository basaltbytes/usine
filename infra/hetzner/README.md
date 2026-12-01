# SSH workers on Hetzner Cloud

An `ssh` worker is any Linux machine that the orchestrator reaches over SSH. These files create one on Hetzner Cloud in Falkenstein (`fsn1`), Nuremberg (`nbg1`), or Helsinki (`hel1`). [Add a worker](https://docs.usine.dev/guides/add-a-worker/) covers the same steps. [ADR 0029](../../docs/adr/0029-worker-kinds-and-adapter-set.md) records why any Linux machine can be an `ssh` worker.

- `cloud-init.yaml` builds a Debian 13 machine: the `usine` user, with SSH by key only, rootless Podman, Git, gh, Node.js 22, pnpm, Claude Code, Codex pinned to a supported version, and Chromium. It also builds a worker behind the gateway of `gateway/`, where `gateway/gateway.sh worker-user-data` adds the gateway's worker settings.
- `render-cloud-init.sh` prints that file with the public keys to authorize for `usine` and the Node.js major version of the attempt image, `NODE_MAJOR` in `../worker-image/Dockerfile`, which the scripts here send as the server's user data.
- `create-worker.sh` creates the server with that file, labels it `usine=worker`, and attaches a Hetzner firewall that allows SSH only from the orchestrator's address.
- `snapshot.sh` builds the snapshot from which a [provisioned worker](#provisioned-workers) creates a server for each attempt.
- `../worker-image/Dockerfile` is the image of each attempt's container. CI builds it and pushes it to `ghcr.io/basaltbytes/usine-worker`, tagged with the generated `../worker-image/tag.txt`.
- `orchestrator-cloud-init.yaml` and `orchestrator-nftables.conf` build a server for the orchestrator itself, in the network of [`gateway/`](gateway/README.md#run-the-orchestrator-in-the-gateways-network). `gateway/gateway.sh orchestrator` creates it.

## Attempt containers

The attempt image includes `lsof`, `ss` (from `iproute2`), `ps` (from `procps`), and `curl` for process, port, and HTTP checks. It also includes the boxd CLI at the version of `BOXD_VERSION` in `../worker-image/Dockerfile`, signed out, so that a review can check boxd commands and flags against `boxd <command> --help`. When boxd no longer serves that version, the image builds without the CLI, the build log warns with the pinned and the served version, and the Worker image workflow's smoke test prints `boxd: not installed (pin outdated)`; to add the CLI back, update the version and both checksums.

New workers use rootless Podman. The root-owned `/etc/usine/container-runtime` selects `podman` or `docker`; set `USINE_CONTAINER_RUNTIME=docker` when running `create-worker.sh`, `snapshot.sh`, or `gateway/gateway.sh worker-user-data` to build a Docker worker. On existing machines without the file, the executor selects Podman when installed, then Docker. A selected runtime that fails its checks fails preflight.

Each attempt runs in its own container from the same attempt image, and every command runs through the selected runtime's `exec`. Podman uses `--userns=keep-id`, a private cgroup namespace, and the host network. The image and SSH user's UID and GID must match. The container mounts its checkout read-write, and its cached clone and credential directory read-only. It mounts the machine's login files only for a harness that uses that login, as described below. It has no runtime socket or sibling checkout mounted.

cloud-init installs Podman, crun, `uidmap`, `libpam-systemd`, and `dbus-user-session`. It allocates subordinate UID and GID ranges when absent, delegates CPU, memory, and PID controllers to the systemd user manager, and enables lingering for `usine`. The user has no sudo and no Docker group membership. Docker workers retain their Docker group membership and daemon configuration.

Preflight pulls the image, checks rootless mode, cgroup v2, delegation, subordinate ranges, and lingering, then reads CPU, memory, swap, and PID limits through `exec` in a disposable container. A failed check names the remediation. The log records Podman, OCI runtime, kernel, cgroup version, and controllers. [`workers[].container`](https://docs.usine.dev/reference/configuration/usine-yaml/#workerscontainer) sets the image and resource limits; preflight derives omitted limits from the machine and `max_concurrent_attempts`.

Preflight creates the shared `usine-pnpm-store` volume, initializes it with the image's `usine` UID, and logs its allocated size in KiB. Attempt containers mount it read-write at `/home/usine/.local/share/pnpm/store`; it survives container removal. Remove containers that reference it before running `podman volume rm usine-pnpm-store` on the worker to reclaim the space. The `usine-turbo-cache` volume uses the same ownership checks and cleanup procedure. usine does not prune either volume automatically. Provisioned machines delete both volumes after their one attempt. See [Shared pnpm store](https://docs.usine.dev/guides/add-a-worker/#shared-pnpm-store).

Inside a container, the image sets `DISABLE_AUTOUPDATER`, `BOXD_TELEMETRY=0`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium`, `TURBO_CACHE_DIR`, and pnpm's store directory, and the executor sets the attempt's credential and gateway variables. When the attempt's harness uses the machine's login, the container mounts that harness's files: the image's entrypoint copies `~/.claude.json` or `~/.codex/config.toml` into the container's home, where the harness can write it, and `~/.claude/.credentials.json` or `~/.codex/auth.json` is a read-write mount of the machine's file, which the harness rewrites when it refreshes its tokens. When the gateway holds the provider's credential or the provisioner gives the attempt an API key, the container gets none of these files, so a provisioned worker never mounts them.

A machine without either runtime runs each child as a non-interactive SSH session of `usine`, as described in the rest of this file, and preflight reports the worker as degraded. That session gets the variables of `/etc/environment` and reads no shell profile. `/etc/environment` sets:

- `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium`, for Debian's Chromium. Playwright doesn't read it, so a project's test config passes it as `executablePath`, as `apps/web/vitest.config.ts` does. A Turborepo task sees it only if the task lists it in `env`, as the `test` task in `turbo.json` does.
- `TURBO_CACHE_DIR`, which Turborepo reads itself; see [Caches shared by attempts](#caches-shared-by-attempts).

## Create a worker

You need the `hcloud` CLI with an active context for the project, and a dedicated SSH key pair for the worker on the orchestrator machine:

```sh
ssh-keygen -t ed25519 -f ~/.ssh/usine_worker -C usine-worker
./infra/hetzner/create-worker.sh eu-one fsn1 203.0.113.10 ~/.ssh/usine_worker.pub
```

The arguments are the worker name, the location, the IPv4 address that the orchestrator connects from, and the public key. `HCLOUD_SERVER_TYPE` sets the server type (default `cpx32`, 4 vCPU and 8 GB). A worker needs 8 GB, because the repo's lint and knip gates reserve a 6 GiB virtual buffer ([#270](https://github.com/basaltbytes/usine/issues/270)). `cx` types are often out of stock; check `hcloud server-type list`. The script registers the public key with Hetzner once (otherwise Hetzner emails a root password), creates the firewall `usine-<name>`, and creates the server.

arm64 servers work too, such as the Ampere `cax` types: CI builds the attempt image for linux/amd64 and linux/arm64 under the same tag, and the selected runtime pulls the one for the machine. A `cax21` has 4 vCPUs and 8 GB. A snapshot creates servers of its own architecture only, and `snapshot.sh` builds it on a `cx23` by default (`SERVER_TYPE`), so build the snapshot for `cax` workers on a `cax` type, such as `SERVER_TYPE=cax11`; see [Build the snapshot](#build-the-snapshot).

cloud-init takes a minute or two after boot. The orchestrator's batch-mode SSH refuses unknown host keys, so connect once from the orchestrator machine to record the key, and wait for cloud-init:

```sh
ssh -i ~/.ssh/usine_worker usine@<address> cloud-init status --wait
```

## Log in to the harnesses

Harness logins are the operator's and stay on the machine. As the `usine` user, log in to each harness that the roster uses:

```sh
ssh -t -i ~/.ssh/usine_worker usine@<address>
claude auth login        # Claude subscription; open the URL it prints and paste the code back
codex login --device-auth  # ChatGPT plan; enter the code it prints at the URL it prints
```

`usine up` checks both logins at startup and before every attempt, and names the worker and harness if one is missing.

## Add the worker to `usine.yaml`

```yaml
workers:
  - name: eu-one
    kind: ssh
    destination: usine@203.0.113.7
    identity_file: ~/.ssh/usine_worker
    root: /home/usine/.usine
    max_concurrent_attempts: 2
```

`destination` can be a `Host` alias from the orchestrator user's SSH configuration, for `ProxyJump`, a separate `UserKnownHostsFile`, and other client settings. Without `identity_file` and `port`, the SSH agent and configuration decide. cloud-init creates `/home/usine/.usine` for `root`; the worker keeps its clones, checkouts, and attempt credentials under `<root>/workers/<name>`. The machine's memory must support `max_concurrent_attempts`; see [Memory per attempt](#memory-per-attempt).

All workers in one `usine.yaml` must have the same kind. Each attempt clones with the one-hour token that the factory's GitHub App mints for its repo. The token is written to `<root>/workers/<name>/credentials/<attempt>` and removed when the attempt ends. A worker behind the gateway of `gateway/` has a `gateway` setting instead and no token on its machine; see [`gateway/README.md`](gateway/README.md).

## Memory per attempt

An attempt's children run the repo's own gates, such as `pnpm install`, `pnpm build`, and `pnpm test`, which use far more memory than the harnesses. Preflight reads memory and swap from `/proc/meminfo` and fails below 1.5 GiB per concurrent attempt, or without swap and more than one; [Add a worker](https://docs.usine.dev/guides/add-a-worker/) gives the thresholds ([#270](https://github.com/basaltbytes/usine/issues/270)). A cx33 or cpx32 has 7.7 GiB and gets a 2 GB swap file from `cloud-init.yaml`, so it runs two attempts without a warning.

## Caches shared by attempts

Attempt containers share the machine's `usine-pnpm-store` and `usine-turbo-cache` container volumes. Both survive container removal, and preflight initializes their ownership for the image's `usine` UID. The Turborepo volume mounts read-write at `/home/usine/.cache/turbo`, the image's `TURBO_CACHE_DIR`. When pnpm's default store is on another filesystem than the project, pnpm creates a store at the root of the project's mount. The checkout is a bind mount of its own, so that store would be `.pnpm-store` in the checkout, where an agent's `git add --all` or the salvage commit picks it up ([#581](https://github.com/basaltbytes/usine/issues/581)). The image therefore sets `pnpm_config_store_dir`, which pnpm 11 reads, and `npm_config_store_dir`, which earlier versions read, to `/home/usine/.local/share/pnpm/store`. pnpm copies packages from that store into the checkout's `node_modules`, because it can't link files across filesystems. The rest of this section is about a machine without a container runtime.

Each attempt starts in a new worktree, so only caches outside it carry over. All attempts run as `usine` and share pnpm's store at `/home/usine/.local/share/pnpm/store`, from which `pnpm install` links packages and downloads only missing ones, and Turborepo's cache at `/home/usine/.cache/turbo` (`TURBO_CACHE_DIR`). A task whose inputs match an earlier attempt's run restores its outputs. `TURBO_CACHE_DIR` overrides a `cacheDir` in the repo's `turbo.json`; task logs still go to `.turbo/` in the package folder, which is removed with the worktree.

Without `TURBO_CACHE_DIR` and a `cacheDir`, Turborepo 2.10 puts a linked worktree's cache beside the main repo, which for an attempt is `<root>/workers/<name>/repos/.turbo/cache`.

## Upgrade the harnesses

The attempt image installs the worker packages from the harness descriptors in `@usine/agents/harness`, and its tag names their versions. Run `pnpm worker-image:generate` from the repository root after changing the descriptors. It updates the Dockerfile arguments, the cloud-init install line, the Cloudflare image arguments, and `../worker-image/tag.txt`; `pnpm check` checks these generated inputs. The pnpm version in these inputs is the root `packageManager` version. The attempt image also puts that version in Corepack's cache, so `corepack pnpm` runs it without a download, which Corepack can't make through the gateway's forward proxy. Claude Code preflight accepts any installed version.

A usine release with new install versions names a new tag, which preflight pulls at the next `usine up` or reload that preflights the worker; nothing changes on the machine. A worker with `container.image` in `usine.yaml` gets new versions when you change that tag. CI pushes an image for changes to the worker image, harness descriptors, or generator. A change that keeps the versions overwrites their tag, and workers get it at their next preflight. A change to `NODE_MAJOR` in the Dockerfile is one: the image gets the new Node.js at once, and the worker machines get it with servers created or snapshots built after it.

The first image pushed to GHCR is private. Make the `usine-worker` package public in its package settings on GitHub, or authenticate as `usine` with the selected runtime. For private Podman images, set `REGISTRY_AUTH_FILE` to a protected file outside `/run` and attempt mounts, and use `podman login --password-stdin`.

The harnesses that `cloud-init.yaml` installs on the machine serve worker-local logins and run attempts on machines without a container runtime. To update those binaries, replace the worker as described below. `usine up` checks the Codex version at startup and before every attempt.

## Update host configuration

Workers have no root maintenance path: SSH refuses root, and `usine` has no sudo. A change to host files, firewall rules, container runtime setup, or the host toolchain requires a new worker. cloud-init applies those files only when it creates the machine.

For a long-lived worker, wait for its attempts to finish, then create a replacement with `create-worker.sh`. For a worker behind a gateway, use [Create a worker behind the gateway](gateway/README.md#create-a-worker-behind-the-gateway) so the replacement has the private network and gateway settings. Wait for cloud-init, record the new SSH host key, update the destination in `usine.yaml` or the SSH alias, and run preflight before deleting the old machine.

For a provisioned worker, build a new snapshot with `snapshot.sh` and update its `provisioner.image`. Existing attempts finish on their original machines; later attempts use the new snapshot.

With [subscription logins on the gateway](gateway/README.md#give-the-gateway-the-subscription-logins), replacing a worker preserves both logins without an interactive login on the replacement. Configure `llm_providers` for those providers before replacing a worker that still uses local logins. A worker without gateway credentials needs the operator to log in again.

Update a running gateway with [`gateway.sh apply`](gateway/README.md#apply-host-configuration). For an older gateway, review its egress allowlist separately: apply preserves that operator-managed file.

## Provisioned workers

A worker with a `provisioner` in `usine.yaml`, instead of a `destination`, creates a server for each attempt from a snapshot and deletes it after the attempt ([#550](https://github.com/basaltbytes/usine/issues/550)). [Add a provisioned worker](https://docs.usine.dev/guides/add-a-provisioned-worker/) gives the steps, and [`workers[].provisioner`](https://docs.usine.dev/reference/configuration/usine-yaml/#workersprovisioner) the keys. The project needs:

- An API token with **Read & Write** permission, from **Security** > **API tokens** in the Hetzner Cloud Console. The orchestrator reads it from the variable that `token_env` names. The token applies to every resource of the project; usine deletes only servers with its `usine-instance` and `usine-worker` labels.
- The worker's SSH key, registered once: `hcloud ssh-key create --name usine-worker --public-key-from-file ~/.ssh/usine_worker.pub`. Hetzner adds it for root, whom sshd refuses, and so emails no root password. The `usine` user's key comes from the snapshot.
- For a worker behind the gateway, the gateway's network, `usine-gateway` by default. Each server joins it with no public address; see [`gateway/README.md`](gateway/README.md#provisioned-workers-behind-the-gateway).
- The snapshot.

A server created for one attempt has no harness login, so preflight requires the gateway's credential for the provider (`llm_providers`) or the provisioner's API key: `api_keys.anthropic` for Claude Code, `api_keys.openai` for Codex.

Each server is created with cloud-init user data that sets an Ed25519 host key that the executor generated, and the executor connects to it only with that key. The snapshot keeps cloud-init, which runs the user data on each server created from it. The nftables rules of `cloud-init.yaml`, or of `gateway/worker-nftables.conf` behind the gateway, let only root reach the metadata service that serves the user data, so the `usine` user and the attempt containers can't read the private key.

### Build the snapshot

`snapshot.sh` takes the public key of the worker's `identity_file`, with the private key next to it, and an SSH key of the project in `SSH_KEY`. With `NETWORK`, it builds the snapshot behind the gateway and connects through `GATEWAY_SSH`:

```sh
SSH_KEY=usine-worker NETWORK=usine-gateway GATEWAY_SSH=usine-gateway ./infra/hetzner/snapshot.sh ~/.ssh/usine_worker.pub
SSH_KEY=usine-worker ./infra/hetzner/snapshot.sh ~/.ssh/usine_worker.pub   # a worker without a gateway
```

The script:

1. Creates a temporary server `usine-snapshot-<time>`, labeled `usine=snapshot-build`, from `cloud-init.yaml` with the key authorized for `usine` and a public IPv4 address, or with `NETWORK` from `gateway/gateway.sh worker-user-data` in that network, with no public address.
2. Waits until it accepts SSH as `usine` and cloud-init finishes, through the gateway with `-J` if it's behind it, and fails if that takes more than 20 minutes from the server's creation. Each run generates an Ed25519 host key, sends it in cloud-init user data, and pins it in a known-hosts file before connecting with `StrictHostKeyChecking=yes`. cloud-init loads the server's nftables rules at the end of its run, which can drop the connection that waits for it without closing it. ssh gives up on a connection that doesn't answer for about a minute, and the script then reconnects.
3. Checks that the selected runtime answers `usine`, and pulls the attempt image: `ghcr.io/basaltbytes/usine-worker` with the generated `../worker-image/tag.txt`, or the `ATTEMPT_IMAGE` variable.
4. Shuts the server down and saves it as a snapshot labeled `usine=snapshot`, with the description `usine-worker-<runtime>-<image tag>`, or `DESCRIPTION`.
5. Deletes the server, also after a failure, and prints the snapshot's ID and description for `provisioner.image`.

`LOCATION` (default `fsn1`), `SERVER_TYPE` (default `cx23`), `IMAGE` (default `debian-13`), and `SERVER_NAME` set the temporary server. A server created from the snapshot needs a disk at least as large as `SERVER_TYPE`'s, so build it on the smallest type you use; `cx33` and `cpx32` have more than `cx23`. `SERVER_TYPE` must be available in `LOCATION`, and Hetzner's Cost-Optimized types, such as `cx23` and `cx33`, often aren't: on 2026-10-26 neither was in `fsn1`, `nbg1`, or `hel1`. If the type isn't available, `hcloud server create` fails and the script stops; set another type or location. A snapshot built on a `cpx12` in `hel1` runs `cpx32` workers. Behind the gateway, `gateway.sh` reads `GATEWAY_IP`, `DOMAIN`, and `NETWORK_CIDR` as for `create`, and the snapshot works only in that gateway's network.

The snapshot has no harness login and no token. The attempt image must be public on GHCR, because a server created for one attempt has no registry login. Hetzner bills each snapshot by its size; `hcloud image list --type snapshot --selector usine=snapshot` lists them, and `hcloud image delete` deletes one.

When a usine release changes the attempt image or `cloud-init.yaml`, build a new snapshot from a checkout of that release. With `image` set to a description, each server is created from the newest available snapshot with it, so a new snapshot with the same description needs no restart. A changed `image` does: a reload refuses a changed `provisioner`.

### Rebuild for rootless Podman

Drain attempts before changing runtime. Replace long-lived workers instead of changing a running machine in place. For provisioned workers, build a new snapshot and set `provisioner.image` to its ID:

```sh
USINE_CONTAINER_RUNTIME=podman SSH_KEY=usine-worker ./snapshot.sh ~/.ssh/usine_worker.pub
# Add NETWORK=usine-gateway GATEWAY_SSH=usine-gateway for a private-network worker.
```

Podman re-pulls the image and creates new user-owned cache volumes. Docker's image and volume stores stay separate; do not chown them into Podman's store. Run cache commands as `usine`, using `podman` on Podman workers and `docker` on Docker workers. Use local storage for Podman's image and volume directories.

After the executor change merges, validate a disposable worker before replacing production workers. Follow the [rootless validation matrix](../../docs/research/rootless-attempt-containers.md#validation-required-for-implementation), including reboot and fresh non-interactive SSH, enforced limits and OOM salvage, concurrent checkout ownership, gateway `exec` networking and cold GHCR pulls, metadata denial, harnesses, Chromium, cancellation, and cleanup. Record `podman info --format json`, `uname -r`, and the preflight log. Debian 13 supplies the Podman 5.4 series and crun; record the installed versions rather than assuming a patch version. The factory's fake-shell tests do not replace this operator check. Pi children remain unavailable on SSH workers under the existing harness policy.

Boat snapshots require the same rootless prerequisites and a separate tailnet-path check. Existing Boat snapshots can keep Docker; changing the runtime does not remove the privileges used by their Tailscale setup.

### Servers without a gateway

Without a gateway, each server has a public IPv4 address and accepts the `usine` user's key from any address. To admit only the orchestrator, create a firewall with the rules file of `create-worker.sh` and name it in `provisioner.firewall`, so that each server gets it when it's created:

```sh
hcloud firewall create --name usine-<worker> --rules-file firewall.json
```

### Leftover servers

usine deletes the servers that no attempt holds after each startup's recovery and every 3 minutes. Servers are left only while no `usine up` runs for the instance. Then list and delete them by label, with the GitHub App's ID:

```sh
hcloud server list -l usine-instance=github-app-<App ID>
hcloud server delete <id>...
```

## Off-host upgrade backups

`upload-backup-gcs.mjs` compresses each upgrade snapshot with `zstd`, encrypts it client-side with an `age` public key (so the orchestrator holds no decryption key), and uploads it to a private Google Cloud Storage bucket with `ifGenerationMatch=0` using chunked resumable uploads.

1. Generate an offline `age` keypair (`age-keygen -o backup-key.txt`), store the private key offline, and copy only the `age1...` public key to the orchestrator configuration.
2. Create a private GCS bucket with uniform bucket-level access, public access prevention, and lifecycle rules, and grant a dedicated service account **`roles/storage.objectCreator`** on that bucket alone.
3. Install `zstd`, `age`, and the hook script on the orchestrator, and place the service account JSON key with mode `0600` owned by `usine`.
4. Add a `usine-upgrade.service` drop-in (`sudo systemctl edit usine-upgrade.service`) and run `sudo systemctl daemon-reload`:

```ini
[Service]
Environment="USINE_UPGRADE_BACKUP_KEEP=1"
Environment="USINE_UPGRADE_BACKUP_HOOK=/usr/local/bin/usine-upload-backup-gcs"
Environment="USINE_BACKUP_GCS_BUCKET=my-usine-backups"
Environment="USINE_BACKUP_GCS_KEY_FILE=/home/usine/.config/usine/backup-sa.json"
Environment="USINE_BACKUP_AGE_RECIPIENT=age1..."
```

To restore an archived backup offline, download the object and run `age -d -i backup-key.txt <archive>.tar.zst.age | tar --zstd -xf -`.

## Remove a worker

Remove it from `usine.yaml`, then delete the server and its firewall:

```sh
hcloud server delete eu-one
hcloud firewall delete usine-eu-one
```

The SSH key registered with Hetzner can stay for the next worker; `hcloud ssh-key delete` removes it.
