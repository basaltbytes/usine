---
title: A remote software factory
description: Set up the factory that builds usine for your own repository, with a Hetzner server, Tailscale access, Boat workers, and review loops.
---

usine is built by a usine instance. Agents take labeled issues, open pull requests, review them, and fix the findings; a person, or an agent that acts as overseer, reads each diff and merges. This tutorial describes that factory, then sets up the same one for your repository, from an empty Hetzner project to the first merged pull request.

## The factory that builds usine

```mermaid
---
config:
  flowchart:
    nodeSpacing: 30
    rankSpacing: 44
    padding: 8
---
flowchart TB
  accTitle: Parts of the factory
  accDescr: You open the web app or the desktop app over Tailscale. The orchestrator polls GitHub and starts each attempt on its own Boat machine over SSH. The machines send their GitHub and model requests to the gateway over Tailscale, and the gateway adds the credentials. The orchestrator manages the gateway over SSH.

  you["You<br/>web and desktop app"] -->|HTTPS, Tailscale| orchestrator
  subgraph hetzner[Hetzner]
    orchestrator["Orchestrator<br/>usine.service"]
    gateway["Gateway<br/>credentials"]
    orchestrator -->|SSH, Tailscale| gateway
  end
  orchestrator -->|SSH| boat["Boat<br/>one machine per attempt"]
  boat -->|HTTP, Tailscale| gateway
  orchestrator -->|polls, labels| github[GitHub]
  gateway --> github
  gateway --> model[Model provider]
```

| Part | Setup |
| --- | --- |
| Orchestrator | A small Hetzner Cloud server, created from [`orchestrator-cloud-init.yaml`](https://github.com/basaltbytes/usine/blob/main/infra/hetzner/orchestrator-cloud-init.yaml). systemd runs `usine up` as the user `usine`, and the instance is one folder. |
| Access | No public web address. The web app and the desktop app use an HTTPS address on a Tailscale network. |
| Workers | A pool of six slots on [Boat](https://boat.dev). Agents run there, never on the server, and each attempt gets its own machine. |
| Work queue | GitHub labels. `ready-for-agent` on an issue starts the loop `start-dev`. Small fixes with a stated cause get `fast-lane`, which starts `start-dev-fast`. |
| Pull requests | `review-pr` reviews, `act-on-findings` fixes for at most three rounds, `rebase-pr` resolves conflicts, and `walkthrough` explains the change. A pull request that passed gets `ready-to-merge`. |
| Merge | A person, or an agent that acts as overseer, reads each diff and merges. |
| Releases | Pre-releases of the `next` channel, installed from the app's settings or with `usine upgrade`. |

About four runs are in flight at a time. The limit is the capacity of CI, not the number of workers.

## Prerequisites

- A GitHub repository whose CI runs on pull requests, on an account or organization where you can create and install a GitHub App
- A [Hetzner Cloud](https://docs.hetzner.com/cloud/api/getting-started/generating-api-token/) project, with an API token that has **Read & Write** permission
- A [Tailscale](https://tailscale.com/download) network (tailnet) that you administer
- A paid Boat plan that supports saved snapshots
- A Claude subscription or an Anthropic API key
- On your computer (macOS or Linux): Git, OpenSSH, `rsync`, `curl`, [`jq`](https://jqlang.org/download/), Node.js with npm, the [`hcloud`](https://github.com/hetznercloud/cli) and [`boat`](https://docs.boat.dev/quickstart) command-line tools, and Tailscale signed in to your tailnet

The examples use the repository `acme/core`, a server named `factory`, and the address `https://factory.example-tailnet.ts.net`. Replace them, and every IP address, with your own.

## Checkout and SSH keys

The scripts that create the servers are in the usine repository. Use the commit that the newest pre-release was built from.

1. Clone the repository and print the version of the pre-release:

   ```sh
   git clone https://github.com/basaltbytes/usine.git
   cd usine
   npm view @usine/server@next version
   ```

   ```text
   0.10.1-next.1442.g599efbb.1.1
   ```

2. Check out the commit in that version, which is the part after the `g`:

   ```sh
   git checkout 599efbb
   ```

   Run every `./infra/...` command of this tutorial from this folder.

3. Create two SSH keys without a passphrase, one for the servers and one for the Boat machines:

   ```sh
   ssh-keygen -t ed25519 -N '' -f ~/.ssh/usine_worker -C usine-worker
   ssh-keygen -t ed25519 -N '' -f ~/.ssh/usine_boat -C usine-boat
   ```

4. Connect `hcloud` to your project. The command asks for the API token:

   ```sh
   hcloud context create factory
   ```

5. Register the first key in the project:

   ```sh
   hcloud ssh-key create --name usine-worker --public-key-from-file ~/.ssh/usine_worker.pub
   ```

## Tailnet

1. In the Tailscale admin console, [turn on MagicDNS and HTTPS certificates](https://tailscale.com/kb/1153/enabling-https). The server's name then appears in a public certificate log, so choose a name that you can publish.
2. Add these tags and grants to your [tailnet policy](https://tailscale.com/kb/1538/grants-syntax):

   ```json
   {
     "tagOwners": {
       "tag:usine-orchestrator": ["autogroup:admin"],
       "tag:usine-gateway": ["autogroup:admin"],
       "tag:usine-attempt": ["autogroup:admin"]
     },
     "grants": [
       { "src": ["autogroup:member"], "dst": ["tag:usine-orchestrator"], "ip": ["tcp:443"] },
       {
         "src": ["autogroup:admin"],
         "dst": ["tag:usine-orchestrator", "tag:usine-gateway"],
         "ip": ["tcp:22"]
       },
       {
         "src": ["tag:usine-orchestrator"],
         "dst": ["tag:usine-gateway"],
         "ip": ["tcp:22", "tcp:80"]
       },
       { "src": ["tag:usine-attempt"], "dst": ["tag:usine-gateway"], "ip": ["tcp:80"] }
     ]
   }
   ```

   Members open the app, and admins connect over SSH. In the tailnet, the machines that run agents can connect to one port of the gateway and nothing else. They keep direct internet access, for example to download packages.

   Grants are additive. If your policy has a rule that lets every device connect to every other device, narrow it, or the agents' machines can connect to your own devices.

3. Create an [auth key](https://tailscale.com/kb/1085/auth-keys) with the tag `tag:usine-gateway`. You use it once, for the [gateway](#gateway).
4. Create an [OAuth client](https://tailscale.com/kb/1215/oauth-clients) with write access to `auth_keys` for the tag `tag:usine-attempt`. Save its client ID and secret. usine uses them to add each Boat machine to the tailnet.

## Gateway

The gateway is a second small server. It has your GitHub and model credentials, so the machines that run agents never get them: each attempt has a short-lived token that works only at the gateway. The gateway is also what lets Boat machines use a Claude subscription.

1. Create the private network and the gateway. Replace `203.0.113.10` with the public IPv4 address of your computer:

   ```sh
   ORCHESTRATOR_CIDR=203.0.113.10/32 SSH_KEY=usine-worker \
     ./infra/hetzner/gateway/gateway.sh create
   ```

   ```text
   Gateway usine-gateway is booting at 203.0.113.30, 10.42.0.2 on network usine-gateway.
   ```

   If Hetzner has no server of the default type available, the command stops. Run `./infra/hetzner/gateway/gateway.sh delete`, choose another type from `hcloud server-type list`, and add it in front of the command, such as `SERVER_TYPE=cpx12`.

2. Wait until the server is ready. Use the address that the script printed:

   ```sh
   ssh -i ~/.ssh/usine_worker root@203.0.113.30 cloud-init status --wait
   ```

   ```text
   status: done
   ```

3. Add the gateway to the tailnet. Paste the auth key when `read` waits for it:

   ```sh
   read -rs TAILSCALE_AUTH_KEY && export TAILSCALE_AUTH_KEY
   ./infra/hetzner/gateway/gateway.sh tailnet-up -i ~/.ssh/usine_worker
   unset TAILSCALE_AUTH_KEY
   ```

   ```text
   Gateway usine-gateway is at 100.64.0.10 on the tailnet.
   ```

4. Add the gateway to `~/.ssh/config` on your computer, with its tailnet address as `HostName` and its public address as `HostKeyAlias`:

   ```text title="~/.ssh/config"
   Host usine-gateway
     HostName 100.64.0.10
     HostKeyAlias 203.0.113.30
     User root
     IdentityFile ~/.ssh/usine_worker
   ```

5. Print the gateway version that the pre-release needs, then install that version:

   ```sh
   npm view @usine/server@next dependencies.@usine/gateway
   GATEWAY_SSH=usine-gateway ./infra/hetzner/gateway/gateway.sh install \
     @usine/gateway@0.4.3-next.1442.g599efbb.1.1
   ```

6. Check the service:

   ```sh
   ssh usine-gateway systemctl is-active usine-gateway
   ```

   ```text
   active
   ```

See [Configure a gateway](/guides/configure-a-gateway/) for its other settings.

## Server

1. Create the orchestrator's server in the same network:

   ```sh
   ORCHESTRATOR_NAME=factory SSH_KEY=usine-worker \
     ./infra/hetzner/gateway/gateway.sh orchestrator ~/.ssh/usine_worker.pub
   ```

   ```text
   Orchestrator factory is booting at 10.42.0.3 on network usine-gateway.
   ```

   The server starts with the user `usine`, Node.js, Docker, Tailscale, the folder `/home/usine/factory`, and the systemd units `usine.service` and `usine-upgrade.service`. `usine` is in the `docker` group, which is equivalent to root, so run nothing else on this server.

2. Wait until the server is ready. This command connects through the gateway:

   ```sh
   ssh -J usine-gateway -i ~/.ssh/usine_worker root@10.42.0.3 cloud-init status --wait
   ```

3. Add the server to the tailnet and publish the web app there. Open the login URL that the command prints, and sign in as a tailnet admin:

   ```sh
   ORCHESTRATOR_NAME=factory GATEWAY_SSH=usine-gateway \
     ./infra/hetzner/gateway/gateway.sh orchestrator-tailnet-up -i ~/.ssh/usine_worker
   ```

   ```text
   Orchestrator factory is at 100.64.0.20 on the tailnet, and serves the web UI at https://factory.example-tailnet.ts.net.
   nftables now refuses SSH from the private network: connect to the server over the tailnet.
   Add USINE_ORIGIN=https://factory.example-tailnet.ts.net to /home/usine/factory/.env, so that the UI's pages there can use the operator API.
   ```

4. Add the server to `~/.ssh/config` on your computer:

   ```text title="~/.ssh/config"
   Host factory
     HostName factory.example-tailnet.ts.net
     User usine
     IdentityFile ~/.ssh/usine_worker
   ```

5. Install the newest pre-release, and check the version:

   ```sh
   ssh factory npm install --global @usine/server@next
   ssh factory .local/bin/usine --version
   ```

   ```text
   0.10.1-next.1442.g599efbb.1.1
   ```

6. To use a Claude subscription, install Claude Code on the server. usine runs its sign-in command there, and no agent runs with it. Install it as `root`, because the service doesn't look for programs in the home folder of `usine`:

   ```sh
   ssh root@factory npm install --global @anthropic-ai/claude-code@2.1.354
   ```

   With an API key, skip this step.

7. Both servers now answer SSH on the tailnet. Remove the rule that lets your computer's public address connect to the gateway:

   ```sh
   hcloud firewall delete-rule usine-gateway --direction in \
     --protocol tcp --port 22 --source-ips 203.0.113.10/32 \
     --description "SSH from the orchestrator"
   ```

## Boat snapshot

Each Boat machine starts from a snapshot that has Tailscale installed.

1. Create an API key for usine and save it:

   ```sh
   boat api-key create usine-boat --ttl 365d
   ```

2. Build the snapshot. Paste the API key when `read` waits for it:

   ```sh
   read -rs BOAT_API_KEY && export BOAT_API_KEY
   ./infra/boat/build-snapshot.sh usine-attempt ~/.ssh/usine_boat
   unset BOAT_API_KEY
   ```

   The script creates two temporary sandboxes, deletes them, and ends with this line:

   ```text
   Snapshot usine-attempt is verified and ready
   ```

## Loops, agents, and labels

On your computer, create a folder for the configuration. Keep it in a private Git repository; it contains no secrets.

```text
factory-config/
  usine.yaml
  agents/
    developer.md
    reviewer.md
  projects/
    core/
      loops/
        start-dev.md
        start-dev-fast.md
        review-pr.md
        act-on-findings.md
        rebase-pr.md
```

The labels connect the loops. When a loop ends, usine adds the label that starts the next one:

```mermaid
---
config:
  flowchart:
    nodeSpacing: 30
    rankSpacing: 40
    padding: 8
---
flowchart TB
  accTitle: Labels between the loops
  accDescr: The label ready-for-agent starts start-dev. When CI passes, the pull request gets ready-for-review, which starts review-pr. Blocking findings add agent-review-findings, which starts act-on-findings. When CI passes again, the pull request returns to ready-for-review. A review without blocking findings adds ready-to-merge, and a person merges.

  ready([ready-for-agent]) --> dev[start-dev]
  dev -->|CI passes| toReview([ready-for-review])
  toReview --> review[review-pr]
  review -->|findings| toFix([agent-review-findings])
  toFix --> fix[act-on-findings]
  fix -->|CI passes| toReview
  review -->|passed| toMerge([ready-to-merge])
  toMerge --> person[You read and merge]
```

### Instance

Replace `acme/core` and the gateway's tailnet address `100.64.0.10`:

```yaml title="factory-config/usine.yaml"
version: 2
settings:
  upgrade_channel: next
auth:
  trusted_proxies: [127.0.0.1/32, ::1/128]
repos:
  - name: acme/core
projects:
  - id: core
    name: Core
    repositories: [acme/core]
    lanes:
      - name: Ready
        sources: [{ label: ready-for-agent }]
      - name: Fast lane
        sources: [{ label: fast-lane }]
      - name: In progress
        sources: [{ label: agent-in-progress }]
      - name: Review
        sources: [{ label: ready-for-review }]
      - name: Fixes
        sources: [{ label: agent-review-findings }]
      - name: Ready to merge
        sources: [{ label: ready-to-merge }]
      - name: Done
        sources: [{ state: pr-merged }, { state: issue-closed }]
    labels:
      - name: ready-for-agent
        color: "a6e3a1"
      - name: fast-lane
        color: "94e2d5"
      - name: agent-in-progress
        color: "f9e2af"
      - name: ready-for-review
        color: "89b4fa"
      - name: agent-review-findings
        color: "f38ba8"
      - name: ready-to-merge
        color: "cba6f7"
workers:
  - name: boat-pool
    kind: ssh
    identity_file: ~/.ssh/usine_boat
    root: /home/user/.usine
    max_concurrent_attempts: 6
    gateway:
      domain: gw.internal
      destination: usine-gateway
      admin_token_env: USINE_GATEWAY_ADMIN_TOKEN
      llm_providers: [anthropic-messages]
    provisioner:
      provider: boat
      token_env: BOAT_API_KEY
      size: default
      snapshot: usine-attempt
      tailnet:
        gateway_address: 100.64.0.10
        client_id_env: TAILSCALE_CLIENT_ID
        client_secret_env: TAILSCALE_CLIENT_SECRET
plugins:
  github:
    webhooks:
      mode: deliveries
```

- `lanes` are the columns of the board. usine creates the declared `labels` in the repository.
- `max_concurrent_attempts` is the number of Boat machines that can run at once. Check that your Boat plan allows that many active sandboxes.
- The keys that end in `_env` are names of variables. Their values go in [`.env` on the server](#files-and-secrets-on-the-server).
- GitHub can't open your tailnet address. With `mode: deliveries`, usine reads the delivery history of its GitHub App instead, about every ten seconds, and polls each repository every 60 seconds.

### Agents

```markdown title="factory-config/agents/developer.md"
---
harness: claude
model: claude-opus-5-6
options:
  effort: high
---

Complete one repository task at a time. Follow the repository
instructions. Keep the change as small as the task allows, and add a
test for each behavior that you change. Run the required checks, and
push every commit before you finish. Do not merge pull requests.
```

```markdown title="factory-config/agents/reviewer.md"
---
harness: claude
model: claude-opus-5-6
options:
  effort: high
---

Review one pull request at a time. Read the issue that it closes, then
the whole diff and the code around it. Report only problems that you
can point to in the code, with the file, the line, and a case that
fails. A finding blocks the merge if it is a bug, a regression, or a
requirement of the issue that is missing. Do not change the code.
```

### Issue loop

```markdown title="factory-config/projects/core/loops/start-dev.md"
---
trigger:
  on: github.issue
  label: ready-for-agent
  if: >-
    item.state == "OPEN" &&
    !item.closedByPullRequestsReferences.nodes.exists(pr, pr.state == "OPEN")
approval: required
agent: developer
ci:
  fix_loop: core/act-on-findings
  timeout_seconds: 1800
labels:
  on_start:
    remove: [ready-for-agent]
    add: [agent-in-progress]
  on_green:
    remove: [agent-in-progress]
    pull_request:
      add: [ready-for-review]
---

Complete issue #{{ item.number }}: {{ item.title }}.

Read the issue and its comments, and implement it on a new branch. Run
the checks that the repository instructions require, and push. Open a
non-draft pull request whose body includes
`Closes #{{ item.number }}`. Do not merge it.
```

- `trigger` starts the loop on an open issue with the label, unless a pull request for it is already open.
- `approval: required` makes each run wait for you before an agent starts.
- `ci` ends the agent's session after the push and waits for CI without an agent, for at most 30 minutes. If a check fails, `act-on-findings` gets the log of the failed job.
- `labels` sets the label changes that usine makes at each point. The agent doesn't edit labels.

### Fast lane

Copy `start-dev.md` to `start-dev-fast.md` and change three lines. The pull request then goes from CI to you, without the review loop:

```diff title="factory-config/projects/core/loops/start-dev-fast.md"
 trigger:
   on: github.issue
-  label: ready-for-agent
+  label: fast-lane
```

```diff title="factory-config/projects/core/loops/start-dev-fast.md"
 labels:
   on_start:
-    remove: [ready-for-agent]
+    remove: [fast-lane]
     add: [agent-in-progress]
   on_green:
     remove: [agent-in-progress]
     pull_request:
-      add: [ready-for-review]
+      add: [ready-to-merge]
```

### Review and fixes

```markdown title="factory-config/projects/core/loops/review-pr.md"
---
trigger:
  on: github.pr
  label: ready-for-review
  without: [ready-to-merge]
  if: item.state == "OPEN" && !item.isDraft && item.mergeable != "CONFLICTING"
agent: reviewer
permissions: read
max_cycles: 3
labels:
  on_start:
    remove: [ready-for-review]
  outcomes:
    passed:
      when: You posted the review and it has no blocking finding.
      add: [ready-to-merge]
      remove: [agent-review-findings]
    findings:
      when: You posted a review with at least one blocking finding.
      add: [agent-review-findings]
    head-moved:
      when: The pull request head is ahead of the commit you were asked to review.
      charge: false
      add: [ready-for-review]
---

Review pull request #{{ item.number }}: {{ item.title }}.

Fetch and verify commit {{ item.headRefOid }}, and review that commit.
Check each requirement of the issue against the diff. Before you post,
check that the pull request still has this head. Post one review that
lists the blocking findings first. Report merge conflicts as findings.
Do not push commits.
```

```markdown title="factory-config/projects/core/loops/act-on-findings.md"
---
trigger:
  on: github.pr
  label: agent-review-findings
  if: item.state == "OPEN" && !item.isDraft
agent: developer
max_cycles: 3
ci:
  fix_loop: core/act-on-findings
  timeout_seconds: 1800
labels:
  on_green:
    add: [ready-for-review]
    remove: [agent-review-findings, ready-to-merge]
  outcomes:
    nothing-to-fix:
      when: You found nothing to fix and pushed no commit.
      add: [ready-for-review]
      remove: [agent-review-findings]
---

Act on the review findings of pull request #{{ item.number }}:
{{ item.title }}.

Check out {{ item.headRefName }} and read the newest review. Fix each
blocking finding, and resolve conflicts with {{ item.baseRefName }}.
Run the checks that the repository instructions require, and push to
the same branch. Answer a finding that you don't agree with in a
comment on the pull request, with the reason.
```

`max_cycles: 3` is the budget. After three runs of a loop on one pull request, usine opens no other one, and **Needs attention** shows **Cycle budget exhausted** until you reset it. An outcome with `charge: false` doesn't count.

### Conflicts

GitHub runs no pull request checks on a branch that conflicts with its base, so `review-pr` skips those pull requests and this loop takes them. The label stays, so a pull request that waited for its review gets it once the conflict is gone:

```markdown title="factory-config/projects/core/loops/rebase-pr.md"
---
trigger:
  on: github.pr
  label: [ready-for-review, ready-to-merge]
  if: item.state == "OPEN" && !item.isDraft && item.mergeable == "CONFLICTING"
agent: developer
labels:
  on_blocked:
    remove: [ready-for-review, ready-to-merge]
  outcomes:
    rebased:
      when: You merged the base branch into the pull request and pushed.
    head-moved:
      when: Someone pushed to the pull request before you started.
      charge: false
---

Pull request #{{ item.number }} conflicts with {{ item.baseRefName }}.

Check out {{ item.headRefName }}, merge {{ item.baseRefName }} into
it, and resolve the conflicts without dropping changes from either
side. Run the checks that the repository instructions require, and
push. Do not rewrite the history of the branch.
```

See [Write an issue loop](/guides/write-a-loop/), [Connect review and fix loops](/guides/review-fix-loops/), and the [loop reference](/reference/configuration/loops/) for every field.

## Files and secrets on the server

1. On your computer, in the folder that contains `factory-config`, copy the configuration and the SSH keys:

   ```sh
   rsync -rt --exclude .git factory-config/ factory:factory/
   scp -p ~/.ssh/usine_worker ~/.ssh/usine_boat ~/.ssh/usine_boat.pub factory:.ssh/
   ```

2. Copy the gateway's host key, which your computer already trusts:

   ```sh
   ssh-keygen -F 203.0.113.30 | ssh factory 'cat >> ~/.ssh/known_hosts'
   ```

3. Connect to the server:

   ```sh
   ssh factory
   ```

4. Create `/home/usine/.ssh/config` with the `usine-gateway` entry from [Gateway](#gateway):

   ```text title="/home/usine/.ssh/config"
   Host usine-gateway
     HostName 100.64.0.10
     HostKeyAlias 203.0.113.30
     User root
     IdentityFile ~/.ssh/usine_worker
   ```

5. Copy the gateway's admin token into `.env` without printing it. This also checks the connection to the gateway:

   ```sh
   cd ~/factory
   (umask 077; ssh usine-gateway "grep '^USINE_GATEWAY_ADMIN_TOKEN=' /etc/usine-gateway/secrets.env" >> .env)
   ```

6. Open `.env` in an editor and add the other values. The first one is the HTTPS address of your server:

   ```ini title="/home/usine/factory/.env"
   USINE_ORIGIN=https://factory.example-tailnet.ts.net
   BOAT_API_KEY=<Boat API key>
   TAILSCALE_CLIENT_ID=<OAuth client ID>
   TAILSCALE_CLIENT_SECRET=<OAuth client secret>
   ```

7. Make sure that only `usine` can read the file:

   ```sh
   chmod 600 .env
   ```

## First start and GitHub

1. On the server, start the service and read its log:

   ```sh
   systemctl start usine.service
   journalctl -u usine.service -n 80
   ```

   The log has these lines:

   ```text
   usine is running in setup mode at http://127.0.0.1:7331
   Run usine sign-in-link in the instance folder to sign in.
   ```

2. Print a sign-in link. It works once, for ten minutes:

   ```sh
   cd ~/factory
   usine sign-in-link
   ```

   ```text
   https://factory.example-tailnet.ts.net/sign-in#link=…
   ```

   If the shell doesn't find `usine`, use `/home/usine/.local/bin/usine`.

3. Open the link on your computer. Setup opens on **Connect GitHub**.
4. Select **Create a GitHub App**, enter an App name such as `acme-factory`, check **Organization**, and select **Create App on GitHub**. Confirm on GitHub. **Use my GitHub login** isn't available here, because it requires local workers.
5. Select **Install App**, and give the App access to `acme/core`. In an organization, only an owner can install it. If setup shows a problem, see [Fix GitHub access](/guides/fix-github-access/).
6. Back in setup, select **Check installation**, then **Sign in with GitHub**. You become the instance's first admin.
7. Under **Provider connections**, find **Credentials stored on usine-gateway** and select **Connect Claude**. Select **Open sign-in page**, approve the request, paste the code into **Code from Claude**, and select **Complete sign-in**. The row then shows **Subscription**. For an API key, select **Use an API key** instead.

   A subscription has usage limits that assume one person's use, and several agents at once can use them up. If several people will use the instance, read the [provider terms](https://github.com/basaltbytes/usine/blob/main/infra/hetzner/gateway/README.md#provider-terms) before you connect one.

8. Select **Open usine**.

Open **Instance > Workers** and wait until `boat-pool` passes its preflight, which checks the Boat key, the snapshot, the Tailscale client, and the gateway without creating a machine. The log on the server shows the same checks:

```sh
journalctl -u usine.service | grep -E 'Gateway answered|Boat provisioner verified|preflight passed'
```

Then open **Core > Loops**. The five loops are active, and the labels appear in the GitHub repository after the first poll.

### Preflight failures

| Message | Fix |
| --- | --- |
| `Tailscale couldn't connect to the gateway's tailnet address for worker "boat-pool": request failed or timed out` | Check `gateway_address`, and the grant from `tag:usine-orchestrator` to `tag:usine-gateway` on `tcp:80`. |
| `Tailscale couldn't authorize the OAuth client for worker "boat-pool"` | Correct `TAILSCALE_CLIENT_ID` and `TAILSCALE_CLIENT_SECRET`, then run `usine restart`. |
| `Boat refused the API key of worker "boat-pool"` | Create another key with `boat api-key create`, replace `BOAT_API_KEY`, then run `usine restart`. |
| `The gateway admin token for SSH worker "boat-pool" is missing` | Repeat the step that copies `USINE_GATEWAY_ADMIN_TOKEN`, then run `usine restart`. |

After a fix that needs no restart, select **Run preflight** on the worker's page.

## The first issue

Choose a small issue that says what is wrong, what you expect, and how to check it. For example, issue 42 in `acme/core`:

```markdown
Title: Webhook delivery isn't retried after a timeout

When the receiver doesn't answer within 10 seconds, `deliver()` logs the timeout
and drops the event.

Expected: a delivery that times out is tried again after 1, 5, and 30 minutes, then
marked as failed.

Check: a test with a receiver that times out twice, then answers.
```

1. Add the label:

   ```sh
   gh issue edit 42 --repo acme/core --add-label ready-for-agent
   ```

   You can also add it on GitHub, or move the card to **Ready** on the board.

2. In usine, open **Needs attention**. Under **Approval needed**, open the run, read **Prompt** and **Trigger**, and select **Approve**.
3. Follow the agent in **Transcript**. Each new Boat machine first pulls the attempt image, and the run page shows **Preparing the attempt image** meanwhile. To use one machine for several attempts, set [`reuse`](/reference/configuration/workers/#provisioner) on the worker.
4. Wait for the labels to change. The table shows an issue whose first review has findings:

   | Event | Issue 42 | Pull request 43 | Loop |
   | --- | --- | --- | --- |
   | You add the label | `ready-for-agent` | | `start-dev` waits for approval |
   | You approve | `agent-in-progress` | | `start-dev` runs |
   | The agent pushes | `agent-in-progress` | opened | `start-dev` shows **Waiting for CI** |
   | CI passes | | `ready-for-review` | `review-pr` runs |
   | The review has a blocking finding | | `agent-review-findings` | `act-on-findings` runs |
   | The fix is pushed and CI passes | | `ready-for-review` | `review-pr` runs again |
   | The review passes | | `ready-to-merge` | none |
   | You merge | closed | merged | none |

   The reviewer's report starts with the outcome that it chose, and usine applies the labels of that outcome:

   ```text
   [usine:outcome findings]

   I reviewed pull request 43 and posted one blocking finding: the third retry is
   scheduled after the delivery is already marked as failed.
   ```

5. Open the task, read the diff in **Files**, and select **Merge**. usine refuses while a check hasn't passed, while a run of the task is active, or when the head isn't the commit that the page shows.

GitHub closes issue 42 with the merge, and the card moves to **Done**.

## Daily operation

### Needs attention

This list shows what waits for you. These entries are the frequent ones:

| Entry | Action |
| --- | --- |
| **Approval needed** | Read the prompt, then [approve or cancel the run](/guides/approve-a-run/). |
| **Run failed** | Read the reason, fix its cause, and [retry the run](/guides/retry-a-run/). |
| An agent's question | Reply on the issue or pull request, then select **Mark answered**. See [Answer an agent question or blocker](/guides/answer-an-agent/). |
| **Cycle budget exhausted** | Read the last review. Select **Reset cycle budget** if the rounds made progress; otherwise finish the pull request yourself. |
| **Worker preflight failed** | Fix the cause on the worker's page and select **Run preflight**. |
| **Provider at capacity** | Wait. The runs start again when the provider's limit resets. |

### Queue

Six slots don't mean six runs. Every push starts your CI, and an attempt that waits for CI has no slot, so CI can be full while Boat slots are free. Start with two issues, add more until CI jobs wait for a runner, then go back one. To set a hard limit, lower `max_concurrent_attempts`.

### Merges and the overseer

Read every diff before you merge, also when the review passed. When you find a mistake that the reviewer should have caught, add the check to the reviewer's instructions in **Instance > Agents**.

On the usine repository, an agent can do this work. The [`orchestrating-usine`](https://github.com/basaltbytes/usine/tree/main/.agents/skills/orchestrating-usine) skill tells it how to read **Needs attention**, approve the runs that you queued, read each diff, merge one pull request at a time, and keep a list of decisions for you. It uses the instance's admin token, so it has the rights of an instance admin. Merge by hand for a while before you give an agent those rights.

### Upgrades

Upgrade the gateway first, then the server.

1. On the server, print the running version and the newest one:

   ```sh
   cd ~/factory
   usine upgrade --check
   ```

   ```text
   Running 0.10.1-next.1442.g599efbb.1.1; next: 0.10.1-next.1450.g1a2b3c4.1.1.
   ```

2. On your computer, print the gateway version that the new release needs, then install it:

   ```sh
   npm view @usine/server@0.10.1-next.1450.g1a2b3c4.1.1 dependencies.@usine/gateway
   GATEWAY_SSH=usine-gateway ./infra/hetzner/gateway/gateway.sh install @usine/gateway@<version>
   ```

3. Open **Instance > Settings**, and under **Server upgrades** select **Upgrade now**. On the server, `usine upgrade` does the same.

Running attempts continue after the restart. If the new release doesn't start, usine restores the earlier one with its database. See [Upgrade an instance](/guides/upgrade-an-instance/).

### Backups

On the server, copy the database while usine runs. The file must not exist:

```sh
mkdir -p ~/backups
cd ~/factory
usine backup ~/backups/2027-01-02.sqlite
```

Then copy it to another machine:

```sh
rsync -a factory:backups/ ~/factory-backups/
```

The database doesn't contain `.env`, the GitHub App's key, or the SSH keys. [Back up instance state](/guides/back-up-instance-state/) lists the files to copy with it.

### Configuration changes

The first start imported the files into the instance's database, so a later edit of the files on the server changes nothing. Change loops in **Core > Loops** and agents in **Instance > Agents**. To change files instead, export them, edit them, and import them again:

```sh
cd ~/factory
usine config export ~/config-export
usine config import ~/config-export --message "Describe the change"
```

An import replaces the stored configuration, so always start from a new export. Loops that an import adds start paused; select **Resume** to start them.

## Additions

- **Desktop app**: [install it](/guides/use-the-desktop-app/), open **Connections…**, enter `https://factory.example-tailnet.ts.net`, and select **Add & connect**.
- **Teammates**: add them to the tailnet, then in **Instance > Members**. See [Grant member access](/guides/manage-members/).
- **Walkthroughs**: a loop that explains each pull request that passed review. See [Add a walkthrough loop](/guides/review-fix-loops/#add-a-walkthrough-loop).
- **Sentry**: the factory that builds usine also has the Sentry plugin, which starts loops from Sentry issues. Install it with `usine plugin add @usine/plugin-sentry`. See [Install a plugin](/guides/install-a-plugin/).

## Costs

| Part | What you pay for |
| --- | --- |
| Hetzner | Two servers, each with a public address: the orchestrator (`cpx12` by default) and the gateway (`cx23` by default). `ORCHESTRATOR_TYPE` and `SERVER_TYPE` change the types. |
| Boat | A paid plan, and the time that the machines run. Each attempt has one machine, which usine deletes afterward. |
| Model provider | A subscription, or tokens with an API key. This part grows with each review round. |
| CI | Minutes or runners for every push, including each fix. |
| Tailscale and GitHub | Your plans, by users and devices. |

**Overview** shows the tokens per task, and each run page shows an estimated cost. See [Read instance statistics](/guides/read-statistics/).

## Other providers

Each part can change without the others. The loops, agents, and labels stay the same.

| Part | Alternatives |
| --- | --- |
| Server | [Any Linux server with systemd](/guides/host-usine-on-linux/) or [a Mac](/guides/host-usine-on-macos/) |
| Access | [Caddy or Cloudflare Tunnel](/guides/expose-an-instance/) for a public address |
| Workers | [boxd](/guides/add-a-boxd-worker/), [Hetzner servers](/guides/add-a-provisioned-worker/), [a fixed Linux machine](/guides/add-an-ssh-worker/), or [Cloudflare sandboxes](/guides/cloudflare-sandboxes/) |
| Agents | Another harness in the [agent file](/reference/configuration/agents/#harness-requirements), with its provider connected under **Provider connections** |

### Setup without a gateway

With an Anthropic API key, Boat workers need no gateway, no snapshot, and no Tailscale client. [Host usine on a Linux server](/guides/host-usine-on-linux/) replaces **Tailnet**, **Gateway**, and **Server**; install `@usine/server@next` there. Skip **Boat snapshot** and everything about the gateway and Tailscale in **Files and secrets on the server**, and add `USINE_ANTHROPIC_API_KEY` to `.env`. The worker in `usine.yaml` is shorter:

```yaml
workers:
  - name: boat-pool
    kind: ssh
    identity_file: ~/.ssh/usine_boat
    root: /home/user/.usine
    max_concurrent_attempts: 6
    provisioner:
      provider: boat
      token_env: BOAT_API_KEY
      size: default
      api_keys: { anthropic: USINE_ANTHROPIC_API_KEY }
```

In this setup, the code that an agent runs can read the API key. Use a key with a spending limit.

## Removal

To delete both servers, the firewalls, and the network, cancel the active runs first, so that usine deletes their Boat machines. Make a backup if you want to keep the history. Then run these commands from the checkout:

```sh
hcloud server delete factory
hcloud firewall delete factory
./infra/hetzner/gateway/gateway.sh delete
```

Then delete the Boat snapshot and API key, the Tailscale OAuth client, and the GitHub App.
