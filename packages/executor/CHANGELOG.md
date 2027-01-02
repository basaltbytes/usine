# @usine/executor

## 0.9.0

### Minor Changes

- ae9702f: Add the Antigravity harness (`antigravity`, using the `agy` CLI over ACP) and the Google model provider (`google`, using `GEMINI_API_KEY` and the Gemini Developer API) for local workers, SSH and container workers, the LLM gateway, and Cloudflare sandboxes. Pi and OpenCode also accept `google/<model>` brains through the Google provider, and worker images install `agy` 1.6.5 alongside the other bundled harnesses.
- d240734: Put the `/tmp` of an SSH attempt container on the worker's disk, under the worker's `root`, instead of in memory. Repository copies and build output in `/tmp` no longer use up the container's memory limit or fail at 2,048 MiB, and usine removes the directory with the container. Preflight reports a `container` error if programs can't run from that filesystem because it's mounted with `noexec`, and fails if Docker can't mount an overlay on it. `container.tmpfs_size_mib` now sets the size of `/dev/shm` only, and `container.shm_size_mib` overrides it when both are set.
- 4d9c518: boxd workers can now set `provisioner.managed_sign_ins: true` with `provisioner.isolated: false` to run Claude Code and Codex with boxd-managed sign-ins (`boxd manage integrations connect`) instead of a gateway slot or an API key.
- 67b375c: `makeComputerSeats` opens supervisor seats on a member's computer, with an environment that has the login shell's `PATH` and no model API keys or base URLs. `makeSourceDownloads` keeps one downloaded source tree per repository revision, within limits on the size of an archive and a tree.
- 2102e22: A turn that waits for a computer records in `Waiting.full` whether the computer is connected and already runs as many turns as it can, and `awaitComputer` takes it. `makeComputerSeats` fails when a path that the member set has no program, or when `PATH` can't name the data folder. It runs that path and never another program from `PATH`, and its new `binaryOf` returns the program that a harness runs. `harnessReportChecks` holds the rules that a report of an agent has to meet. `@usine/orchestrator/computers` remembers the IDs of removed computers and refuses their links. `ConversationSummary.running` says whether a turn of the conversation runs.
- 5c4e320: Worker preflight returns the models that Claude Code, Codex, and OpenCode offer. `HarnessReady.models` has a `HarnessModels` from `@usine/core/agent/capability`: the harness, the model's provider, and every model name that a launch accepts, such as `opus` and the model that it stands for. Claude Code and Codex list the models on every credential route, with the credential that an attempt would use; behind a gateway, preflight uses a short-lived anonymous attachment. If Claude Code or Codex can't list its models, preflight passes without a list and logs the reason at Info, unless OpenAI refuses Codex's credential, which fails the login check. OpenCode needs its list for its own checks, so its preflight fails without one. `PreflightReport.models` has the lists of a worker, and `progress` of `WorkerCapabilityError` and `ExecutorOperationError`, a `HarnessProgress`, has the brains that a failed preflight passed before the failure, and their lists, also when a later check fails or a deadline stops the preflight. `Executor.preflight` and `WorkerMachines.create` take the brains of decision sessions, whose providers' models they list without requiring the brains. A Cloudflare worker lists the models of each provider in a new preflight sandbox that gets only that provider's key, and its preflight fails if it can't confirm that the key is gone. Worker preflight no longer refuses an OpenCode model that OpenCode doesn't list when it lists other models of the provider; launch still refuses it. A `ProbeTarget` can set `modelHost`, an effect that acquires the host that lists the models, and `modelPolicy`, which selects whether preflight lists the models and refuses a model that isn't listed.
- 344afc0: An SSH worker whose `container.image` has a moving tag, such as `ghcr.io/basaltbytes/usine-worker:desktop`, pulls the image before each new attempt as well as at preflight, so the next attempt after a build uses the new image. A moving tag has no digit; a worker with a versioned tag or a digest pulls as before. A configuration save doesn't pull a moving tag: it checks the image on the machine. Before an attempt uses a new image, usine checks its user ID and the attempt's harness, and an image that can't run attempts holds the worker until a preflight that starts after the failure passes. When a pull changes the image, the server logs the old and the new digest, and the worker's page in the web and desktop apps shows the digest in use.
- 1736da4: Loops can give agents plugin tools through `tools`, restrict each tool with `with`, and set a per-attempt `tool_budget`. Handlers use the plugin’s credentials on the server. The run page shows actions alongside loop effects. Failed actions appear in Needs attention without a retry option.
- 861d35a: Agents on Claude Code and Codex now load the repository's own configuration by default: instruction files, skills, and settings, and on Claude Code also hooks and MCP servers. Pull requests from forks are excluded. Set `settings.repository_trust` to `none` to get the earlier behavior, or to `all` to include forks. `if` conditions and prompts on `github.pr` can read `item.isCrossRepository`, and the `pullRequest` handler of a source plugin must return `origin`.
- 5658c02: When GitHub, a worker, or its provider can't be reached while an attempt reattaches after a restart, usine tries again until it answers or a member cancels the run. The attempt keeps its worker slot, checkout, and conversation, and the run shows that it is reconnecting, with the last error (`RunView.reconnecting`). Before, the first temporary error ended the attempt. The new instance setting `settings.max_reattach_minutes`, unset by default, limits the time; when it passes, the attempt fails and the log names the limit and the last error. A missing checkout, or access that GitHub or the worker's provider refuses, still fails the attempt at once. A reattached checkout also stays on disk when the server stops again before the agent continues. A provisioned machine from before the restart stays until usine has checked it for the attempt's checkout, also while the provider answers 404 for the machine but still lists it. In `@usine/executor`, `Executor` has the new method `maxReattachMinutes`, and `prepare` takes the retry of a reattachment as an optional second argument. `StepExecution` in `@usine/engine` has the new field `itemKey`. `MachineUnavailableError` has the new field `finding`, which tells a machine that is gone or a refused token from a failure that can pass, and `WorkerMachines.adopt` holds a machine without asking its provider.
- f0ec7b5: The supervisor sandbox runs its startup check in the background and retries it. When the container runtime doesn't answer, containers of an earlier process remain, the image can't be prepared, or the test container fails or can't be removed, usine checks again every minute, or as soon as a turn arrives. Before, a runtime that didn't answer, remaining containers of an earlier process, or a failed test container refused every turn until a restart. The check also keeps track of a container runtime whose containers it couldn't remove, and refuses turns until their removal is verified, even when it finds another runtime.
- 7555b53: Loops can select a work repository by name or expression. Sources own their item keys and describe the items shown on run pages. The SQLite upgrade preserves existing item history, pending resets, and step outputs. `CodeHost` supplies repository URLs and attempt credentials. Agents report issues they open with `[usine:issue <number>]`. usine verifies the issues and links them to the originating run and item. If verification fails, the attempt stops without an automatic retry to avoid opening duplicates.
- e76b0ec: `usine up` starts whether or not its workers answer. Before, the server exited when every worker failed its startup check, and one worker that hung kept the attempts of all workers waiting for up to 10 minutes. Each startup check now runs in the background for at most 60 seconds, and the attempts on a worker resume as soon as that worker's check passes. A worker whose check fails or runs out of time is unavailable, with the reason, and usine checks it again after 1, 2, 5, and 10 minutes. `usine up` prints `Worker <name> is unavailable:` with the reason for each one. The attempts of a worker that ran out of time keep their slots, checkouts, and machines until the worker answers, and an attempt reconnects once its worker passes a check. `GET /api/ready` returns HTTP 200 once the routes are installed, without waiting for worker checks or attempt recovery. When the provider of a provisioned worker doesn't answer its check, the check tries again up to twice, unless it has already taken 5 seconds. In `@usine/engine/step-executor`, `WorkerStartupChecks` is the service through which a host tells the engine when a worker's startup check ended; without it, the engine treats every worker as checked. `WorkerStatus` in `@usine/orchestrator` has the new field `startupFailures`. The new entry point `@usine/executor/check-limit` exports `withinCheckLimit` and `isUnansweredCheck`.
- cfdb0ee: Attach screenshots and files to supervisor conversations by pasting, dropping, or selecting them in the message box. Readers can preview images and download files. Each turn receives supported content directly or a path to the file in its workspace on either placement.

### Patch Changes

- ef995b1: The HTTP contract that clients use is in the new package `@usine/api`, published at its own version, 0.1.0, which depends only on `@usine/core` and `effect`. `UsineApi` at its root is the whole instance API; `@usine/api/operator`, `/auth`, `/setup`, `/providers` and `/changes` hold the groups, and `/overview`, `/board`, `/task`, `/run`, `/transcript`, `/desk`, `/needs`, `/configuration`, `/statistics`, `/conversation`, `/workers`, `/upgrade` and `/github` hold the view schemas. `@usine/orchestrator/operator` no longer re-exports the view schemas, and `@usine/orchestrator/operator/http` keeps only server helpers. `@usine/core` adds `attention`, `checks`, `configuration`, `expression`, `trigger`, `files`, `pull-request` and `run/submission`, and takes the schemas that views embed from `@usine/config`, `@usine/engine`, `@usine/executor`, `@usine/agents`, `@usine/expression` and `@usine/github`, which re-export them. `ProviderStatus` and `ProviderLoginView` move from `@usine/gateway` to `@usine/api/providers`. The server answers the sign-in, setup and provider endpoints from their declared groups, so each answer is encoded with its declared schema. The wire JSON, cookies, redirects and the OpenAPI document are unchanged, with two differences in status on those endpoints: a request body over 4 MiB gets HTTP 413 with an empty body instead of HTTP 400 with an `AuthenticationError` body, and a body that doesn't decode gets HTTP 400 before the HTTP 409 and HTTP 503 checks, such as adding a member while the instance acts as a personal identity, or a setup or provider request while the server has no setup or provider service.
- 1bc3ee2: An attempt no longer ends as a success with nothing pushed when Claude Code restarts while a background command runs. The restarted process first reports that command with an empty result without a model turn; the session skips it and answers the message that continues the work. If such a result, or only an idle signal, ends a turn that follows an answer that waits for background work, the session still returns that answer. Any other successful empty result of Claude Code fails the session with "The agent session ended without an answer", unless queued user turns follow it, and so does a turn that the model answered in and that goes idle without a result, unless a message that starts another turn is pending. A message that arrives after a turn's result and before Claude Code is idle, or within the five minutes after the background work ends, gets its own answer instead of the earlier one, and a process restart sends it again if Claude Code didn't read it. If Claude Code cancels the message, the message is reported unread and the session returns the earlier answer. When a loop requires CI and a session ends as a success without its branch on origin, the attempt fails with "The agent session ended without pushing its branch.", and its checkout is salvaged. A run whose checkout is still at the head of the pull request that started it isn't affected. usine retries the attempt once, from the salvage if it was pushed, unless the attempt reported issues or the run has no automatic attempts left. A restart keeps the failure. The message names the processes that the kernel killed for memory in the attempt's container, with the memory limit. `@usine/core/attempt/failure` has `InfraFailure.branchUnpushed`, which `agentFinished` excludes, and `isBranchUnpushed`, `@usine/core/attempt` has `describeOutOfMemoryKills`, and `@usine/core/ci` has `startingHead` and `unpushedBranchFailure`. `AttemptRuntime.recordResult` and `AttemptJournal.recordResult` also accept an `AttemptFailure`, which `finished` returns as `FailureRecorded`.
- b411dc8: Rewrote all published package READMEs into concise npm landing pages covering package overview, installation, usage examples, exported subpaths, documentation links, contributing steps, and license.
- 14edee7: Workers install Codex CLI 0.177.1, which offers `gpt-6.3-astra`, and the Codex app-server decoders come from the 0.177.1 schema. In the images, preflight accepts 0.177.1 and 0.164.0, and refuses 0.172.0. The attempt image is `ghcr.io/basaltbytes/usine-worker:claude-2.1.335-codex-0.177.1-opencode-2.3.2-c6e8fa487431`, and the Cloudflare sandbox image and Hetzner workers install the same release. Codex prices `gpt-6.3-astra` at the standard tier, with long-context rates for requests above 272,000 input tokens.
- d4f63fe: With a ChatGPT login through the gateway, a worker's Codex reads its model list from the gateway, which returns the login's catalog, so a model newer than the catalog bundled in the CLI, such as `gpt-6.3-astra` on Codex 0.177.1, launches. With an API key, the host login, or the Cloudflare sandbox, Codex still lists its bundled catalog. When Codex lists no models at all, for example after a failed catalog request, the launch skips the model check and logs a warning that names the model and the CLI version, instead of failing with an unknown model. A harness credential can declare a `gatewaySubscription` wiring for a gateway that holds a subscription credential.
- 4d3a5c1: `usine computer` reads the `PATH` of the login shell again for each check of Claude Code and Codex, and runs the next turns with it. After **Check again**, an agent that you installed or moved while the computer was connected runs conversations without a restart. While the instance can't be reached, a retry sends the last report instead of starting both agents again: the computer checks them at most once every 10 minutes, and again as soon as it's connected.
- 33f1ddd: Add `credentialRequest` to `@usine/core/credential/request`. The Cloudflare sandbox and the supervisor's host route use it to attach provider credentials only to the configured origin and disable automatic redirects. `@usine/gateway/llm` exposes the configured base URL and the credential header separately so the host route can check the origin before adding the credential.
- 3609688: Pi children run on the Pi packages 1.8.0, and Claude Code children on the Claude Agent SDK 0.3.335. Worker images install Claude Code 2.1.335, the version that the SDK expects: the attempt image is `ghcr.io/basaltbytes/usine-worker:claude-2.1.335-codex-0.172.0-opencode-2.3.2-9c4d53431297`, and the Cloudflare sandbox image and Hetzner workers install the same version.
- 12fbfdf: Claude Code agents can use `claude-opus-5-6` and `claude-sonnet-5-6` with the Claude Agent SDK 0.3.354. The attempt image `ghcr.io/basaltbytes/usine-worker:claude-2.1.354-codex-0.177.1-opencode-2.3.2-15d081b6c8c7`, the Cloudflare sandbox image, and Hetzner workers install Claude Code 2.1.354.
- 693902a: The gateway accepts Pi's `POST /openai-responses/v1/codex/responses` with a ChatGPT login and refuses it with an API key. The provider catalog defines this path as a subscription alias for `/v1/responses`. Pi's gateway subscription recipe configures Pi to send a placeholder JWT and read the caller token from `USINE_GATEWAY_TOKEN`. In-process Pi sessions use the host login and record the billing pool that Pi reports.
- b77f42a: A supervisor turn that runs on Pi stops as soon as its session files pass `supervisor_limits.conversation_size_mib`, instead of filling the orchestrator's disk until the turn ends. In `@usine/agents/pi`, `piRuntime` and `piChildLayer` now also require `FileSystem`.
- 47ff678: The supervisor sandbox starts when its model relay's bridge connects just before the relay listens. The bridge tries again when the relay's socket refuses its connection, for up to 10 seconds, instead of exiting with code 2, which made the sandbox unavailable. usine logs the first refusal.
- 76fec66: When a server stops, the release of a checkout that stays for its attempt's reattachment has 20 seconds for all its worker commands, instead of up to 10 minutes for each command on a worker that doesn't answer. The next start cleans up what is left. The rollback of a new preparation, and requests to a gateway or to Cloudflare, keep their own limits.
- 6b4bd8f: When usine can't remove the containers that an earlier process left on an SSH worker, such as when the worker or its container runtime doesn't answer right after a restart, it tries again at the next use of the worker. Attempts reattach and new attempts start once the removal succeeds. Before, usine kept the first failure until its process exited, so runs on that worker kept showing that they were reconnecting, and new attempts failed with the same error.
- 0baa705: usine prepares the supervisor sandbox image only when you set `settings.supervisor`. Instances without a supervisor skip image pulls and the associated warnings. You can configure a supervisor while usine is running. Clearing the setting cancels an active pull and stops retries.
- Updated dependencies [3b170af]
- Updated dependencies [65ca26d]
- Updated dependencies [a6e76f2]
- Updated dependencies [ae9702f]
- Updated dependencies [dd0b939]
- Updated dependencies [ef995b1]
- Updated dependencies [dd0b939]
- Updated dependencies [4d9c518]
- Updated dependencies [7df6dae]
- Updated dependencies [68fd65f]
- Updated dependencies [905f42e]
- Updated dependencies [38a8040]
- Updated dependencies [5cf410b]
- Updated dependencies [08a7b86]
- Updated dependencies [1bc3ee2]
- Updated dependencies [b411dc8]
- Updated dependencies [14edee7]
- Updated dependencies [50f06bb]
- Updated dependencies [d4f63fe]
- Updated dependencies [67b375c]
- Updated dependencies [67b375c]
- Updated dependencies [4d3a5c1]
- Updated dependencies [2102e22]
- Updated dependencies [fae950b]
- Updated dependencies [5658c02]
- Updated dependencies [b26993c]
- Updated dependencies [94fdae5]
- Updated dependencies [c400b70]
- Updated dependencies [33f1ddd]
- Updated dependencies [0abd87c]
- Updated dependencies [e474c90]
- Updated dependencies [b26993c]
- Updated dependencies [fd9827e]
- Updated dependencies [4c63f56]
- Updated dependencies [4dbdfbd]
- Updated dependencies [93a9fa8]
- Updated dependencies [5c4e320]
- Updated dependencies [3609688]
- Updated dependencies [12fbfdf]
- Updated dependencies [b8d63b9]
- Updated dependencies [249ba15]
- Updated dependencies [499b12f]
- Updated dependencies [08a7b86]
- Updated dependencies [9d93c9f]
- Updated dependencies [344afc0]
- Updated dependencies [905f42e]
- Updated dependencies [bb72fb4]
- Updated dependencies [b26993c]
- Updated dependencies [35b163b]
- Updated dependencies [5cf410b]
- Updated dependencies [693902a]
- Updated dependencies [b77f42a]
- Updated dependencies [1736da4]
- Updated dependencies [586f618]
- Updated dependencies [56ce3d3]
- Updated dependencies [5658c02]
- Updated dependencies [3756f0b]
- Updated dependencies [db87691]
- Updated dependencies [c400b70]
- Updated dependencies [634ca4e]
- Updated dependencies [861d35a]
- Updated dependencies [3f9b7bd]
- Updated dependencies [5658c02]
- Updated dependencies [f0ec7b5]
- Updated dependencies [db87691]
- Updated dependencies [a9d333a]
- Updated dependencies [d46eda4]
- Updated dependencies [58faf80]
- Updated dependencies [026a1a1]
- Updated dependencies [27eacbd]
- Updated dependencies [7555b53]
- Updated dependencies [3ce5368]
- Updated dependencies [cfdb0ee]
- Updated dependencies [1e1b721]
- Updated dependencies [93a9fa8]
- Updated dependencies [50e4ee3]
- Updated dependencies [52f73d9]
- Updated dependencies [28a98b1]
- Updated dependencies [91b8765]
- Updated dependencies [b971c8c]
- Updated dependencies [580c61f]
- Updated dependencies [0937b22]
- Updated dependencies [b26993c]
- Updated dependencies [bec6fea]
  - @usine/core@0.11.0
  - @usine/agents@0.9.0
  - @usine/gateway@0.5.0
  - @usine/cloudflare@0.4.0
  - @usine/durable@0.6.0

## 0.8.0

### Minor Changes

- d97babd: Attempts can run with a personal GitHub identity, as the operator's own account, and every attempt's token stays out of its transcript. In `@usine/core`, `WriterAccount`, `WriterAccountId`, and `WriterLogin` (a bot login or a user's login) replace `BotAccount` and `BotUserId`, a RunSpec's `botLogin` accepts a user's login, and `hasAgentSignature` tells whether a comment ends with an agent's signature. In `@usine/executor`, `CredentialProvider.issue` takes the attempt's worker (`CredentialWorker`), `WorkerCredential.username` sets the user name that git and gh in the attempt use (`x-access-token` by default), `writerLoginFor` replaces `githubBotLogin`, `CheckoutRequest.writerLogin` replaces `botLogin`, supervisor sources fetch with a `SourceCredential`, and the executor replaces the attempt's tokens with `[REDACTED]` in transcript events and in the result before they are stored. A local worker keeps each attempt's credential under `.usine/credentials/`, and `usine up` removes the folders that a crash left. In `@usine/github`, `GitHubIdentity` has a `kind`, `PersonalWriter.account` is a `WriterAccount`, `readsActors` tells whether an expression reads label actors or authors, and `GitHubItemHistory.writerChanges` replaces `appChanges`: for a user's login, it counts only the comments and reviews that end with an agent's signature. In `@usine/orchestrator`, `gitHubCredentialLayer` gives a personal identity's token only to attempts on local workers; with a personal identity, approval conditions that read label actors or authors always require approval, a run's GitHub changes leave out the operator's own label changes and unsigned comments, and `RunDetailView.personalToken` names the token's account and the run's access. `PollingTriggers`, `ScheduleTriggers`, `CiMonitor`, `triggerConditionLayer`, and `engineItemChecksLayer` require `GitHubIdentity`.
- 69ba850: A script can now run one loop step without the server, the engine, or a runtime database. `@usine/durable/live` exports `memoryLayer`, the attempt runtime with real child sessions and an attempt journal in memory. `@usine/executor/host-login-lock` exports the lock that harness logins need. `@usine/orchestrator/loop-trigger` exports `evaluateTrigger`, `evaluateTriggerOnEach`, and `withGeneratedInstructions`.

### Patch Changes

- Updated dependencies [ec70db4]
- Updated dependencies [d97babd]
- Updated dependencies [69ba850]
  - @usine/core@0.10.0
  - @usine/durable@0.5.0
  - @usine/agents@0.8.2
  - @usine/cloudflare@0.3.2
  - @usine/gateway@0.4.2

## 0.7.1

### Patch Changes

- 15641bd: The attempt image of SSH workers and the Cloudflare sandbox image install the balade CLI at 0.22.0 and write its authoring skills to `~/.agents/skills` and `~/.claude/skills`, so a walkthrough loop's agent can author, check, and build a walkthrough without an install step.
- Updated dependencies [6676181]
- Updated dependencies [15641bd]
- Updated dependencies [105f5eb]
- Updated dependencies [15641bd]
  - @usine/core@0.9.0
  - @usine/cloudflare@0.3.1
  - @usine/agents@0.8.1
  - @usine/durable@0.4.1
  - @usine/gateway@0.4.1

## 0.7.0

### Minor Changes

- f8f311c: boxd workers connect to any boxd cluster. `provisioner.endpoint` sets the cluster's account endpoint, such as `https://boxd.example.com:9443`, and defaults to the hosted service at `https://boxd.sh:9443`. The driver sends account calls and `ListRegions` there, and derives the token exchange URL from it as the boxd SDK does: `https://app.<host>/api/v1/auth/token`, without the port, or the endpoint itself for a `localhost`, IP address, or `app.` host.
  
  `provisioner.region` is optional and no longer defaults to `fra`. Without it, every call goes to the endpoint, and machines start where the endpoint runs them: Frankfurt on the hosted service, or the only location of a self-hosted cluster. A region that the endpoint serves itself needs no API endpoint in the region listing. Preflight compares the snapshot's region with the region that boxd serves, and fails with advice to remove `provisioner.region` when a cluster that runs in one place lists no regions.
  
  Over TLS or to a loopback address, the driver sends the API key as the bearer. It falls back to the token exchange when boxd refuses the key as a bearer, and keeps renewing the session and retrying a call once on `UNAUTHENTICATED`. `Exec` calls carry the session too once boxd refuses the key, so a cluster behind a load balancer that terminates TLS runs commands. `provisioner.endpoint` accepts `http://` only for `localhost`, `127.0.0.0/8`, or `[::1]`, and a port only from 1 to 65535. The driver refuses to connect to a region that boxd lists at an `http://` API endpoint on another host. When boxd doesn't answer or rate-limits, the error names the URL that usine called. The operator view and the worker form show the endpoint, and the view reports a missing region as null.
- 2b3ac6b: boxd workers accept `provisioner.egress`, the complete egress allowlist of each machine: host names, `*.` wildcards, public IPv4 addresses or CIDR ranges of at most `/8`, or `none`. Like boxd, the configuration refuses an address with host bits set or one in a private, CGNAT, loopback, link-local, multicast, or reserved range. The driver sends it in the machine spec of the restore request, so each machine is created with it, and waits one second before it connects to the machine: processes that the snapshot resumes can reach hosts outside the list for up to about a second. If boxd reports the new machine unrestricted, the driver deletes the machine and retries creation. A reused machine gets the list again. Without `egress`, machines keep unrestricted egress.
  
  Behind a gateway, the configuration is refused when the list omits `*.tailscale.com`, or admits `github.com`, `api.github.com`, or the API and login hosts of a provider in `gateway.llm_providers`. Address entries aren't checked against the gateway; preflight logs a warning that names them. The operator view and the worker form show the list. `infra/boxd/egress.mjs` prints the gateway's `egress-allowlist` as `provisioner.egress`, so both enforcement points use one list.
- b580789: `@usine/config` and `@usine/executor/ssh` no longer export the deprecated `BoatTailnet` alias. Use `ProvisionerTailnet`.
  
  A boxd `Exec` call takes its exit code from the last response only: one without data, or one with a non-zero exit code. A call whose last response is output fails as unreachable, even after an earlier empty response, and a last response that carries output and an exit code keeps both. Error messages stay readable when the boxd credential is empty. A dead `Exec` connection fails within 50 seconds by default.
  
  `infra/boxd/build-snapshot.mjs --no-isolated` builds a snapshot without isolation. A machine restored from an isolated snapshot is always isolated, so a worker's `isolated: false` takes effect only with such a snapshot.
  
  The worker page shows a boxd worker's region, snapshot, size, and isolation, with the default that applies when a setting is empty.
- 55c75fe: boxd workers run commands over boxd's gRPC `Exec` stream instead of SSH. A boxd worker needs only its API key: neither the boxd account nor the snapshot needs an SSH key, and a boxd worker that still sets `identity_file`, as earlier releases required, loads and ignores it, with a preflight warning that names the file. The executor runs boxd commands in its own process through a new `ExecShell` child host, with one HTTP/2 connection per worker that raises the receive windows, sends stdin in small chunks, and sends keepalive pings. A lost command is a typed `HostUnreachable` error instead of exit code 255. The executor reports an SSH client's exit code 255 as the same error, so a machine that SSH loses during a preflight or preparation check fails with a message that names the host and the SSH client's reason, and the executor no longer pins a proxy host key or refreshes a proxy port for boxd machines.
- 095438d: boxd `provisioner.region` accepts any lowercase region id, with `fra` as the default. The boxd driver finds the region's API endpoint with `ListRegions` on `boxd.sh`, so a worker can run on a boxd deployment in your own cloud account and region. Preflight fails with a `provider` capability error that names the listed region ids when boxd lists no region with the configured id. The worker form suggests `fra` and `nyc`.
  
  If boxd doesn't answer or rate-limits while the driver connects to the region, attempt launch waits and tries again instead of failing the Worker's check, and preflight names the hosts to reach: `app.boxd.sh`, `boxd.sh:9443`, and the region's API endpoint.
- 6aa5e72: boxd workers follow how boxd restores machines. `provisioner.size` is optional and takes any `<vcpu>x<GiB>` size, such as `1x32` on a self-hosted cluster, instead of the hosted sizes only. A restore keeps its snapshot's size, so the setting only asserts it: when it is set, preflight compares the snapshot's vCPU count and memory with it and names the snapshot's size on a mismatch. Without it, preflight accepts the snapshot's size. Preflight logs the snapshot's size in `boxd provisioner verified`. `BoxdSize` is a branded `<vcpu>x<GiB>` string, and the operator view reports a missing size as null. `infra/boxd/build-snapshot.mjs --size` takes the same pattern and puts it in the temporary machine's spec.
  
  Each boxd machine is created with SSH off, since usine runs every command through `Exec`. A boxd worker ignores `provisioner.reuse`: boxd restores a machine in under a second, so every attempt gets a new machine. A stored worker that sets it still loads, and preflight warns that it has no effect and names the worker. The executor's `BoxdProvisioner` has no reuse policy and reports the ignored setting as `ignoredReuse`, `MachineDriver.assign` is optional and absent from the boxd driver, and the boxd client no longer updates labels.
- 539349e: Add boxd as an SSH provisioner with snapshot size and region checks, machine reuse, and gateway tailnet support. Add worker configuration fields and a snapshot setup guide.
- beaf1bf: A provider with a static key is added with its catalog entry and the descriptors that use it. The operator connects its key in Settings or with `usine login <provider> --api-key`, and a harness reaches it through the gateway or in a Cloudflare sandbox. The two subscription logins, `claude` and `chatgpt`, stay a closed set, because usine implements each one's sign-in.
  
  - `@usine/gateway`: the admin API connects and disconnects a static key for any provider of the gateway's catalog that accepts one. `PUT /v1/provider-credentials` takes the kind `<provider ID>-api-key`, which gateways up to 0.3.0 accept for the built-in providers, and returns 422 with `UnservedProvider` for a provider that the catalog doesn't have or that doesn't take the credential; `DELETE /v1/provider-credentials/:provider` takes a slot or a provider ID. `GET /v1/provider-credentials` lists every slot of the catalog in `catalog`, with its provider's `id`, `label`, and `accepts`, and the built-in slots in `providers`, which orchestrators up to 0.6.0 read. A connected static key or Claude setup token goes to the upstream that the provider's upstream variable sets. A login is stored under the slot of the catalog's provider that signs in with it, and a saved static key whose provider no longer takes one is ignored with a warning. `provider-credentials.json` keeps the format of gateways up to 0.3.0 for the built-in providers' credentials, so those gateways still read it, and holds other providers' keys under `staticKeys`, which they ignore. `ProviderCredential` decodes to a `StaticKey` or a `LoginSecret`; `credentialProvider` and `loginLlmProvider` are removed, and `providerEntry` and `AcceptedCredentials` are added.
  - `@usine/server`: Provider connections and `usine login` list each provider that a destination serves, with the credentials it takes. Settings shows a provider without a subscription login with only its API key field. `usine login <provider>` takes a provider ID, a slot, or a login name, and lists the destination's providers when the name matches none. A key or a disconnect replaces a local credential whose status can't be read, such as a malformed Codex `auth.json`. The operator API's `PUT /api/providers/key` and `POST /api/providers/disconnect` take a provider by its slot or ID, or by its subscription login as before. Worker routing changes only for providers that the orchestrator's harnesses use. The Cloudflare worker and provisioner forms list the catalog's providers.
  - `@usine/cloudflare`: the Worker serves `<provider ID>.usine.internal` for each provider of its catalog that takes an API key, and sends each request to the upstream of the protocol that serves its path, with the key in that protocol's header. It forwards each route of the catalog with the methods that the route's entry lists, and serves only a provider whose upstreams use HTTPS. A sandbox stores the provider hosts that it registered, and denies each one that the Worker's catalog no longer has. Codex uses the base URL of the provider that the sandbox has a key for. `PROVIDER_HOSTS` is replaced by `sandboxHost`, `interceptionsFor` takes the catalog, `providerRequest` takes a `ModelProvider`, `SandboxSettings` has `providers`, and `ProviderGrant.provider` is a `ModelProviderId`.
  - `@usine/core`: `CloudflareLlmProvider` is removed. `ModelProvider` adds `login`, `passes`, and `sharedUpstream`; `ProviderProtocol` adds `methods` and `allows`; `ModelProviderCatalog` adds `signingIn` and refuses a subscription login that is also a provider ID or slot; and `selectProvider` resolves a provider name.
  - `@usine/config`: a Cloudflare worker's `llm_providers` names any catalog provider that takes an API key.
  - `@usine/executor`: `CloudflareProviderKey.provider` is a `ModelProviderId`.
  - `@usine/agents`: a descriptor that offers the `api-key` route outside a sandbox refuses a provider whose protocols have different upstreams, and `HarnessCredential.apiKeyBaseUrl` gives the upstream they share.
  - `@usine/durable`: Pi's gateway route takes the slot of the first of the Pi harness's catalog providers that serves the model request and has a credential, for both authentication and requests.
- c8ea557: A CI handoff that names a merged pull request now fails with "pull request #<n> is merged" instead of "is closed". When a detached checkout's head is only on `refs/pull/<n>/head`, harvesting now also requires the pull request's head on GitHub to be that commit. A verified handoff keeps only the open pull requests from the attempt's repository among the others that GitHub's commit-to-pull-request index lists at its head, so a closed pull request at the same head no longer appears in the run's changes.
  
  `harvestFacts` now requires its `handoff` argument, and `StepExecution.requiresCi` and `CheckoutRequest.requiresCi` have no constructor default, so a caller that forgets either value fails to compile. `retryTransient` accepts a refinement and passes `onRetry` the narrowed failure.
- 59274dc: Breaking: a CI wait no longer takes an agent handoff, and a loop declares the labels to change when CI passes in `labels.on_green`, with no compatibility period. `on_green` has `add` and `remove` for the item that started the run and the same pair under `pull_request` for the pull request whose CI passed; `on_green: {}` changes no label. An issue or pull request loop with a `ci` policy must declare it, a loop without one can't, and a pull request loop can't set `pull_request`. `ci.on_green` is removed: a loop file with it fails validation with a message that names `labels.on_green`, and when the store opens, it quarantines a stored loop with it, or an issue or pull request loop with `ci` and no `labels.on_green`, while the other loops run. The `[usine:awaiting-ci]` handoff is removed: the generated task tells the agent to push to the pull request's branch and not to wait for CI, every wait starts from the pull request and head that usine harvests from the checkout, with the fix loop and timeout of the loop, and a report that still ends with the marker is ordinary text. The wait records the label changes of `on_green` when the attempt ends, and a CI fix inherits them. A wait that lacks the loop's changes, because the loop wasn't configured when the attempt ended or because an earlier version recorded the wait and read `ci.on_green` only when CI passed, applies its recorded changes when CI passes and fails the run in Needs attention with a `MissingLabelsFailure`, which names the loop and asks the operator to apply its labels, and which statistics don't count as a failed run or attempt; a merged pull request passes as before. A CI fix of such a wait inherits its recorded changes and the loop whose changes they lack, so green CI on the fix asks for that loop's labels too. **Apply CI labels** on such a wait applies the recorded changes, resolves the failure, and logs a warning that names the loop and the reason. On a pull request loop with a `ci` policy, an attempt that leaves the pull request's head at the trigger's `headRefOid` starts no wait: its report must name a declared outcome, even for one outcome, or the run fails in Needs attention with a message that says the attempt pushed no commit. A pull request loop with a `ci` policy can now declare outcomes, which apply only then; an outcome marker on an attempt that pushed a new head is ignored. An issue loop with a `ci` policy can't declare outcomes and fails with a schema error at `labels.outcomes`. Green CI on a wait that records the loop's changes passes even when they change no label. API changes: `@usine/core/ci` removes `AWAITING_CI_MARKER`, `handsOffCi`, and `ciHandoff`, drops `pullRequest` from `PullRequestNotFound` and `BranchNotAtHead`, keeps `HeadMismatch` and `PullRequestNotOpen` only so that stored results decode, and adds `greenLabelMutations`, `CiLoopLabels`, `CiMissingReason`, `CiMissingLoopLabels`, `missingLoopLabels`, `CiHandoff.loopLabels`, which a stored wait without it decodes as `unrecorded`, and `CiHandoff.missingLabelsOf`; `@usine/core/attempt/failure` adds `MissingLabelsFailure`; `@usine/core/loop` adds `LoopGreenLabels`; `harvestFacts` and the executor's `DurableCheckout.harvest` drop the handoff argument. `@usine/config` removes `LoopCiPolicy`, `LoopCiLabelMutation`, `loopCiPolicy`, `evaluateOnGreen`, and `onGreenEnvironmentFor`, so `LoopFile.ci` is a `CiPolicy`, and adds `LoopLabels.onGreen`, `retiredLoopKeys`, and `RETIRED_CI_ON_GREEN_MESSAGE`. `@usine/engine` adds the label writer’s `onGreen` method, which returns `None` only for a loop that isn't configured, `Submission.ciInheritedMissingLabels`, and the required `CiGreenLabels` argument of `RunStore.finishAttempt`. `@usine/orchestrator` adds `MissingLabelsFailureView`, removes `CiLabelExpressionError`, which `POST /api/runs/{runId}/apply-ci-labels` no longer returns, and drops the instance argument of `CiMonitor.applyLabelsAfterGreen`.
- e828b51: The new instance setting `settings.max_background_wait_minutes` limits how long a child that answers while its background tasks still run waits for that work to start a turn. The default is no limit: such a child waits for its background work and the turn it starts, however long they take. **Configuration > Settings** shows and edits the setting.
  
  Claude Code children apply the limit. When it passes and the child is still idle, the child returns its last answer as its report, and a warning names the limit and the background task IDs. Closing the child ends the Claude Code process, which stops its background tasks, and their results never reach the Attempt. The child's `SessionFinished` event sets `backgroundWaitLimitPassed`, and when the Attempt ends, even as a success, cleanup salvages its checkout as after a failure, so work that the child hasn't pushed is kept. Cleanup applies the limit that the Attempt started with. If that salvage doesn't push all the work, the checkout stays, and startup recovery salvages it again instead of removing it. A turn that starts within the limit runs to its own answer. If the operator holds or pauses the child when the limit passes, the child stays open without reporting idle. A Release of a held child then returns the answer, unless a turn started first. If the Claude process resumes in the meantime, the child reports the kept answer as idle, and a Release returns it. The limit runs in memory, so a child that was already waiting when usine restarted waits without one.
- dead029: A Claude Code child stops at its first request on usage credits. When a Claude subscription reaches its plan's usage limit and the account has usage credits turned on, Claude Code keeps working and bills the credits. A Claude Code child now stops at the first rate-limit report that says a request ran on usage credits, and the attempt ends with a capacity refusal: the run waits in its capacity group until the plan window resets, and **Needs attention** shows the reason. The report arrives after its request, so that request is already billed; other requests that Claude Code sent before usine closed the child can be billed too.
  
  The new instance setting `settings.allow_usage_credits`, `false` by default, lets Claude Code children keep working on usage credits instead. An attempt applies the value that it started with, and the supervisor keeps working on usage credits. **Configuration > Settings** shows and edits the setting.
- ef34505: A configuration save no longer pulls an SSH worker's attempt image. `Executor.preflight` takes an optional `PreflightImage`: `pull`, the default, pulls the image as before, and `defer` checks the image that the machine has, or with `docker manifest inspect` or `podman manifest inspect` that the registry has it. With `defer`, a machine without the image skips the checks that run the image, and the report gives the image as `missingImage` and the harnesses as deferred. The worker preflight of a save or reload, and the preflight of a worker whose connection a revision changes, use `defer`. When the machine lacks the image, the worker takes no attempt after the save until a `pull` preflight, which runs outside the save, pulls the image and checks the image's user ID, the shared caches, Podman's resource enforcement, and the harnesses. Startup, on-demand, and retried preflights still pull. A save doesn't wait for that `pull` preflight or for a retried preflight, but it waits for a startup or on-demand preflight that runs at the same time. A deferred preflight that checked a machine records its container limits and findings.
  
  A save that its client interrupts before the `store` step logs `Configuration save interrupted by the client; nothing was saved` at Info level, with the step that was running. `CurrentInstance.writes` and `GET /api/configuration/writes` list the saves that run now, each with the `save` ID that its client sent with the write, the revision it expects, and its step. The configuration form sends a `save` ID with each save, and when the save takes more than 3 seconds, the form shows the step of that save.
- d7e00bc: Configuration selects what coordinates an attempt. The `coordinator` setting in `usine.yaml` takes `session`, the default, where a Pi parent session coordinates the attempt, or `events`, where the event-driven coordinator applies rules to the attempt's lifecycle events with no parent session. An agent file's `coordinator` overrides the instance setting, and the scheduler resolves it when each attempt launches. Startup, reloads, and saved edits check the parent brain only of agents that resolve to `session`, so an instance whose agents all resolve to `events` starts without a Pi credential and quarantines no agent. Imports, reloads, and saved edits refuse `parent_model` or `parent_effort` in the same agent file or `settings` block as `coordinator: events`, with the field path in the problem. An agent file also accepts an optional `decision` with a `model` and an `effort` for its decision sessions, which run on the agent's own harness; no behavior reads it yet.
  
  `ParentKind` (`pi` or `none`) is now `CoordinatorKind` (`session` or `events`), and `RunSpec.parent` is now `RunSpec.coordinator`, which decodes as `session` for attempts stored without it. A fourth attempt journal migration rewrites a stored `RunSpec.parent` of `pi` or `none` as `session` or `events`. `Agent` adds the optional `coordinator` and `decision` (`DecisionBrain`), and `resolveCoordinator` returns the agent's kind, else the instance setting. `CheckoutRequest.coordinator` carries the resolved kind into the `RunSpec`. In the operator API, `SettingsView.coordinator`, `AgentFileView.coordinator`, and `AgentFileView.resolvedCoordinator` report the setting. The web configuration pages show the coordinator of the instance and of each agent and edit it in the settings and agent forms; an agent on `events` shows no parent model or effort.
- 292f47d: Requires `effect` 4.1.7 instead of 4.0.6 ([#1537](https://github.com/basaltbytes/usine/pull/1537)). The executor layers and `checkoutLifecycleFor` require `Digest` from `effect/crypto` instead of `Crypto`, and `readOutputs` takes the `Digest` service.
- e8003db: Attempts can run without a Pi parent session. `RunSpec.parent` selects the coordinator: `pi`, the default and the value that stored attempts decode as, or `none`, which runs the attempt on the event-driven coordinator. `RunSpec.outcomeLabels` gives that coordinator the labels the engine verifies after a success: `RunSnapshot`, `StepExecution`, and `CheckoutRequest` carry the outcome labels saved with the Run's Event, and preparation copies them into the `RunSpec`. Configuration doesn't set `parent: none` yet, so every configured attempt still runs its Pi parent.
  
  The event-driven coordinator starts one child with the rendered task and turns the child's end into the attempt's outcome: a report completes it, a reserved marker fails it with its typed failure, a provider capacity refusal fails it with `ProviderCapacityFailure` and the time the usage limit resets, and a launch or transport failure fails it with `InfraFailure`. Each lifecycle event goes through the `WakeUp` seam, and `WakeUp.rules` applies the event's rule, so the coordinator needs no model credential. Its state lives in the attempt journal in the runtime database: an orchestrator restart resumes the open child, applies a decision recorded before its transition, reads a child's recorded outcome instead of starting another child, and replaces a child that couldn't resume once within the child-session budget. Its outbox sends envelopes that the transcript didn't acknowledge again. A cancel settles an attempt without an outcome before its child stops, so a restart doesn't resume it. It refuses operator input for now.
  
  `@usine/durable/live` routes each attempt to the runtime that started it and requires the runtime database's `SqlClient` for the attempt journal; the orchestrator's `runtimeLayer` and the exe.dev engine layer take the shared database layer. `AttemptJournal` adds `startDelegation`, `saveProgress`, `settleDelegation`, `settleOpen`, `recordResult`, and `recordUnsupervised`, and a second migration adds their columns. `@usine/durable/testing` exports `routedRuntimeLayer`, and its `layer` runs attempts through the router.
- 650d14a: An orchestrator upgraded before its gateway keeps attempts running. Preflight reads the gateway's provider report: while the gateway reports `anthropic` and `openai` instead of protocol IDs, attempts on its workers call `/anthropic` and `/openai/v1`, and the orchestrator logs a warning once for each worker. The coordinator and supervisor model route reads the same report when it opens, on each credential check, and every two minutes, and uses those prefixes too, as it does for a gateway without the report. After the gateway is upgraded, the next preflight switches attempts to `/anthropic-messages` and `/openai-responses/v1`, and the route switches at its next report read without an orchestrator restart.
  
  `PreflightReport.gatewayUpgrade` and `MachineCheck.gatewayUpgrade` say why a worker's gateway is older than the orchestrator: it serves only the provider prefixes, or it has no provider-credentials admin API. Needs attention shows each such worker as a `WorkerGatewayNeed`, **Gateway upgrade needed**, without blocking its attempts. `GatewayAdmin.providers` returns the reported providers with the path prefixes the gateway serves, and `GatewayAdmin.servesProviderCredentials` checks the provider-credentials route and logs a warning when the route answers with an error other than 404.
  
  When a gateway answers 404 for the provider-credentials route, Settings > Provider connections says that the gateway is older than the orchestrator and names the `@usine/gateway` version that the server depends on. The server logs a provider destination's error when it changes rather than on every poll.
  
  `@usine/core` exports `GATEWAY_LEGACY_PROVIDERS`, `gatewayLlmProtocolOf`, and `GatewayLlmProtocolFromName`, which read a gateway slot's provider name from before protocol slots as its protocol. A harness credential's `gatewayPath` must start with its protocol.
- 53d8927: Breaking: a loop declares its successful ends as named outcomes in `labels.outcomes`, which replaces `outcome_labels` with no compatibility period. Each outcome has a kebab-case name, a required `when` text, and optional `add` and `remove` lists. The agent starts its final report with `[usine:outcome <name>]`, and usine applies the outcome's label changes, records the outcome on the attempt, and the run succeeds. usine appends one line per outcome to the task and leaves it out of the recorded prompt; a loop with one outcome needs no marker. A report without a marker or with an undeclared name, or an outcome label change that GitHub refuses, fails the run with an `AgentFailure` in Needs attention, where the operator picks an outcome to close the run as succeeded, also through `POST /api/runs/{runId}/pick-outcome`. A loop with a `ci` policy can't declare outcomes. A loop file with a non-empty `outcome_labels` fails validation with a message that names `labels.outcomes`, and a stored loop with it is quarantined while the other loops run; rewrite it with `labels.outcomes`. The empty `outcome_labels` that earlier versions exported and stored for every loop is ignored with a warning in a loop file and removed from a stored loop when the store opens. `@usine/core/loop` replaces `OutcomeLabels` with `OutcomeName`, `LoopOutcome`, `LoopOutcomes`, and `markedOutcome`; `StepResult` adds `outcome` and `RunState.Failed` adds `pickableOutcomes`. `@usine/engine` removes `@usine/engine/completion-check` and `Submission.outcomeLabels`, adds the label writer’s `outcomes` method, `RunEngine.pickOutcome`, `Submission.outcomeInstructions`, and `OutcomeLabelsRefusedError`, and drops the `outcome_labels_json` column. `@usine/config` removes `UndeclaredOutcomeLabelWarning`, and `@usine/executor` and `@usine/durable` drop the outcome labels of `CheckoutRequest`, `RunSpec`, and the coordinator context. The operator API removes `outcomeLabels` and `undeclaredOutcomeLabels` from `LoopFileView` and adds `LoopLabelsView.outcomes`, `RunView.pickableOutcomes`, `RunFailureNeed.outcomePick`, and the `outcome` of each succeeded or failed attempt.
- c8241d7: SSH worker preflight with a container runtime now checks that the SSH user can read the host kernel journal or ring buffer. A missing permission appears under **Preflight findings** on the worker's page, with the fix, and doesn't block attempts. `PreflightReport` and `MachineCheck` have a `findings` field, and the worker configuration and preflight views return `findings`.
  
  A container started again for a reason other than a memory kill now still records the processes the kernel killed before the start. The `dmesg` fallback filters `oom-kill:` lines on the worker instead of sending the whole ring buffer over SSH, the executor reads `dmesg` when a readable journal has no `oom-kill:` line instead of stopping at the journal's `-- No entries --` placeholder, a readable journal with no `oom-kill:` line no longer fails the read when `dmesg` is restricted, the executor logs which kernel log it read, and Podman's cgroupfs container cgroups (`libpod-<id>`) match. Out-of-memory records keep at most `MAX_KILLED_PROCESSES` (20) processes, and their kill count includes the rest; older records keep their first 20 processes.
  
  Attempt outcomes now name the killed-process list with its visible label, so screen readers announce it once. The **First time right** statistics hide the memory-kill line when the window has none.
- 07b1f29: OpenCode agents can run models of the OpenCode Go plan through the gateway. Connect the plan's key with `usine login opencode-go --api-key`, or `OPENCODE_GO_API_KEY` on the gateway, and set `model` to `opencode-go/<model ID>`, such as `opencode-go/glm-5.3`. A model ID without a provider stays an OpenAI model. The gateway holds the key, and the worker gets only the caller token and the URL of the gateway's `opencode-go` slot.
  
  - `@usine/core`: the provider catalog adds `opencodeGo`, whose slot `opencode-go` serves `/chat/completions` and `/responses` at the plan's OpenAI upstream, `/messages` at its Anthropic upstream, and `/models/{model}:streamGenerateContent` at its Google upstream, each with the key in that protocol's header. It passes OpenCode's session headers and the Anthropic version and beta headers, and accepts only an API key.
  - `@usine/gateway`: the gateway serves the `opencode-go` slot and returns the plan's error bodies unchanged, so OpenCode recognizes its limits.
  - `@usine/agents`: a `HarnessDescriptor` lists the providers that an attempt API key outside a sandbox doesn't reach in `gatewayOnly`, and returns the others as `apiKeyProviders`. A `HarnessCredential` names the variable of each provider's slot URL in `slots`, which `slotEnvironment` renders for the providers that a gateway holds. A descriptor's `modelNotation` and `providerOf` read the provider of a model, as a branded `ModelChoice`, and `reaches` tells whether a route reaches it; `admitBrain` refuses a gateway-only provider's model outside the gateway route. `catalog.modelProvider` and `catalog.modelGatewayProvider` return a brain's provider, and whether a gateway holds its slot. OpenCode lists `openai` and `opencode-go`, reads the gateway's OpenAI slot from `USINE_OPENCODE_OPENAI_BASE_URL` and the attempt's API key's base URL from `USINE_OPENCODE_BASE_URL`, uses the attempt's API key on a gateway route without a slot of the model's provider, reads the provider of the model in OpenCode's `provider/model` notation, and refuses a provider that it doesn't list with the list in the message. Its session allows only the model's provider, and preflight and launch check the model against that provider.
  - `@usine/cloudflare`: the Worker serves `opencode-go.usine.internal` for a sandbox with the plan's key, and denies it otherwise, as for every catalog provider.
  - `@usine/executor`: a gateway route sets the URL of each slot of a harness that the gateway holds in the variable that the descriptor names, and the attempt's gateway credential kind, credential route, provisioner API key, caller token, and logged slot follow the provider of its model, not the harness's first provider. An attempt whose model's provider slot the gateway doesn't hold gets no caller token, so an OpenCode attempt on the provisioner's `openai` key sends only that key to OpenAI. A provisioner's `api_keys` give an attempt only a key that the harness reaches with one. The gateway upgrade notice lists only the paths that changed with slots.
  - `@usine/config`: configuration admits an agent on a gateway route only when the worker's gateway holds the slot of its model's provider, so it refuses an OpenCode Go agent on a worker whose gateway doesn't list `opencode-go`.
  - `@usine/server`: the agent and worker references document the OpenCode Go provider.
- 1b8a6ff: Operator reads return summaries by default, so that each fits in one MCP tool result. `GET /api/overview` and `GET /api/projects/:project` return each lane's card count without its cards, and leave out project runs and labels; `X-Usine-View: full` returns every card, run, and label. A task read returns the task's items, its lane, `runsTotal`, and its newest runs that fit 10 KB, without comments or commit ranges; `X-Usine-View: task` and `X-Usine-View: full` add them. Task runs are `RunSummaryView` in every representation, so a run's task prompt and result text are on run detail only. A page of lane cards or task runs ends before 20 KB of JSON.
  
  `GET /api/projects/:owner/:repository/items/:item`, the `item` tool, returns the body, comments, and reviews of an issue or pull request on the board as polling stored them, in pages.
  
  MCP tool results are cut at 24 KB, and errors at 10 KB, with a note that says how to read the rest.
  
  The supervisor's model relay forwards `POST /v1/messages/count_tokens` for the configured model through the gateway, and `GatewayModelRoute` has `countTokens`. `usine stop`, `usine restart`, and `usine status` read runs from the `shell` representation of the overview.
- 2d9ee2e: A model provider is one catalog entry, and the gateway serves one slot for each. An entry gives the provider's ID, its slot at the gateway, its label, each wire protocol's upstream, routes, and key header, the credentials it accepts, the request headers that pass to the upstream, and the variable that replaces its upstreams. One key can serve several protocols: each path under the slot goes to the upstream of the protocol that serves it, with the key in that protocol's header. A provider with a static key needs only its entry. The Anthropic and OpenAI providers are entries with the slots `anthropic-messages` and `openai-responses`, and behave as before, subscription logins included.
  
  - `@usine/core/agent/provider`: `ModelProvider`, `ProviderProtocol`, `KeyHeader`, `ApiKeyCredential`, `SubscriptionCredential`, `ModelProviderCatalog`, the `ModelProviderId`, `GatewaySlot`, `WireProtocol`, `RoutePattern`, `HeaderName`, `GatewayVariable`, and `UpstreamBase` schemas, and `modelProviders`, the catalog of the `anthropic` and `openai` entries. `/worker` no longer exports `GatewayLlmProvider`, `GatewayLlmProtocol`, `GATEWAY_LEGACY_PROVIDERS`, `gatewayLlmProtocolOf`, or `GatewayLlmProtocolFromName`; `ModelProviderCatalog.find` and `slotFromName` read a slot or a provider ID.
  - `@usine/agents/harness`: `HarnessDescriptor.providers` lists the providers a harness can use, in the order it prefers them; `HarnessCredential` drops `provider`, `protocol`, `label`, `apiHost`, and `apiKeyBaseUrl`, and its `gatewayPath` becomes `slotPath`, the path under the slot. `HarnessCatalog.providers` lists each declared provider once, `gatewayProvider` returns the provider whose gateway credential a harness uses, and the catalog refuses a provider ID that two harnesses define differently. A pool route `gateway-api-key` or `gateway-subscription` needs a provider of the harness that accepts that kind of credential.
  - `@usine/gateway`: `GatewaySettings.catalog` holds the providers it serves, and `LlmProviders` holds an `LlmProvider` (an `ApiKey`, `AnthropicSubscriptionToken`, or `ChatGptLogin`, and an optional upstream) by slot; `AnthropicApiKey`, `OpenAiApiKey`, `AnthropicProvider`, and `OpenAiProvider` are removed. The gateway reads each provider's credential from the variables of its entry, reads a caller token from each protocol's key header, and refuses paths outside the entry's routes. `GET /v1/providers` also lists every slot it serves, with its routes, as `slots`. `provider-credentials.json` keeps its format.
  - `@usine/config`: `gateway.llm_providers` accepts the slots of the harness catalog's providers, and their IDs as before slots. `ProviderApiKeys` maps a catalog provider ID to a variable, so a provisioner's `api_keys` accepts any catalog provider and refuses an unknown one; stored `anthropic` and `openai` keys read as before.
  - `@usine/executor`: the gateway preflight refuses a gateway that doesn't serve a listed slot, or a route under it that the catalog declares, and asks to upgrade the gateway to the orchestrator's release; it reports a gateway that doesn't list its slots in `gatewayUpgrade`. `ProviderApiKeys` is a record by provider ID, and `provisionedApiKey` returns the key with its provider. `GatewayModelRoute.request` takes a slot and a path, and replaces `countTokens`. The supervisor relay forwards a model request to any route of a catalog provider.
  - `@usine/durable`: `GatewayModelTransport` takes a slot and, for requests, a path.
  - `@usine/orchestrator`: provisioner views replace `anthropicKeyEnv` and `openaiKeyEnv` with `apiKeys`, the variable of each provider's key by provider ID.
  - `@usine/server`: the operator API's provisioner views have `apiKeys`, and the worker page lists each provider's API key variable.
- cfd02df: The `coordinator`, `parent_model`, and `parent_effort` keys are removed from agent files and from `settings` in `usine.yaml`. Every new attempt runs on the event-driven coordinator. An attempt that an earlier version started with a Pi parent session keeps that parent when an orchestrator restart reattaches it, and its transcript still shows its parent model.
  
  usine ignores the three keys when an imported agent file or `usine.yaml` still has them, and logs a warning that names them. When usine opens the configuration store, it removes them from the stored settings and agents in one revision with the message `Removed coordinator, parent_model, and parent_effort, which usine ignores`, so no agent is quarantined because of them. Reverting a revision reads the values of earlier revisions without these keys.
  
  Configuration saves, reloads, and startup no longer check a parent model, effort, or credential, so the `coordinator-brains` step and `ValidationTimeoutError` are removed. The configuration pages, the agent and settings forms, and the operator API's `AgentFileView` and `SettingsView` no longer show a coordinator, parent model, or parent effort.
  
  `Agent` drops `parentModel`, `parentEffort`, and `coordinator`, and `resolveParentModel`, `resolveParentEffort`, `resolveCoordinator`, and `DEFAULT_COORDINATOR` are removed. `AttemptContext`, `Submission`, `StepExecution`, and the run snapshot drop `parentModel`, and `CheckoutRequest` drops `parentModel`, `parentEffort`, and `coordinator`. `@usine/orchestrator` removes the `/parent-admission` and `/parent-models` subpaths, `checkCoordinatorBrains`, `coordinatorBrainTimeout`, `registerParentAdmission`, and `ValidationTimeoutRefusal`.
- c7bd772: SSH workers keep their disks from filling up with worker images. After each image pull, usine removes the other images of the attempt image's repository. It keeps the current image, the most recently built other image, and every image that a container uses. After a rollback, the retained image can be newer than the current image. Cleanup recognizes Docker Hub name aliases and tracks images replaced by mutable tags such as `latest`.
  
  Preflight and each new attempt, before its checkout starts, check the free disk space on the filesystem of the worker's `root` and on the container runtime's image storage. Below the threshold, the check fails with a `disk` capability error that states the free space and the threshold. **Needs attention** shows the error, and attempts wait until a preflight passes. The threshold defaults to 10 GiB; set `min_free_disk_gib` on the worker to change it, or to `0` to turn the check off. An attempt whose check fails before its checkout fails with an infrastructure failure, which usine retries.
  
  When one of usine's own commands on a worker, such as an image pull or a checkout, reports `ENOSPC` or `No space left on device` during preflight or preparation, usine reports the same `disk` error instead of the command's failure. A report from the attempt's agent keeps the outcome that the agent gave it.
- 738c15c: Startup recovery stops tracking a finished attempt whose machine and checkout are both gone, so later starts skip it instead of visiting it at every start. `Executor.recover` and `StepExecutor.recover` now return `RecoveredLeftovers` from `@usine/core/attempt/salvage`: `gone` when neither the attempt's machine nor its checkout is left, otherwise `found`. When a recovery returns `gone` for a closed attempt, the engine sets its `leftoversDiscardedAt` after recording the attempt's comments, through the new `RunStore.discardClosedAttempt`. Open attempts and attempts whose recovery failed stay tracked. Startup logs one summary per configured worker with the attempts visited, kept, and discarded. The per-attempt lines "Resolved retained SSH machine for attempt recovery", "The Attempt's machine is gone", and "The Attempt's sandbox is gone" are now logged at debug level.
  
  The first preparation on a remote worker after a start no longer warns about the checkouts of attempts that are being reattached: the attempt that started the sweep, and each attempt whose parent task `isLive` reported live. The sweep logs the remaining paths under `attempts/` as one warning with their count, and the paths at debug level.
- 338a541: The supervisor runs on an instance without a worker gateway. Its model requests then go through the orchestrator host, which adds the credential of the host's Claude Code or Codex login that local attempts and `usine login` already use, so the quickstart needs no other sign-in; no credential enters the supervisor's container. Without a host credential for the provider of the supervisor's harness, the supervisor's status is `setup-required` with the provider and the fix. The model relay carries the container's requests over the container runtime's exec channel instead of a bind-mounted socket, so the supervisor runs on Linux with Docker or Podman, on macOS with Docker Desktop, and on Windows through WSL2; native Windows isn't supported. The startup check sends a request through the relay from inside its container, so a host whose container can't reach the relay reports the cause instead of `ready`. The host route refuses a provider's redirect, and **Settings > Provider connections** shows the local Codex credential as the supervisor reads it. Pi opens its seat on `host-login`. A `configuration` change notice tells readers to read the status again when the startup check ends and after a local provider connection changes. `@usine/executor/supervisor` exports `ModelRoute`, `ModelRouteError`, `SupervisorRoute`, and `hostModelRoute`, and `GatewayModelError` is now `ModelRouteError`; `@usine/agents/harness` exports the host login locations and `hostCredential`; `@usine/gateway/llm` exports the gateway's request rules and `refreshChatGptTokens`.
- e9c05b3: On an instance with a local worker, the supervisor runs on the orchestrator host, as local attempts run: with the harness's own binary, login, and tools, such as the login that `claude auth login` sets, the local worker's login lock, and no container runtime or usine sign-in. Only instance admins can ask it there: for any other member, starting a conversation or posting returns `409` with `SupervisorNotReady` and the reason "On this instance the supervisor runs on its host with the harness's tools. Only instance admins can ask it.", and the inbox shows that reason in place of the message box. Its status is `ready` when the harness passes the preflight that local attempts run, and otherwise names the preflight's reason. An instance without a local worker keeps the read-only supervisor sandbox, and every member who can post asks it as before. Startup logs `Chose where the supervisor runs` with the placement and the reason, `GET /api/conversations/status` returns `placement`, `tools`, and the caller's `refusal`, and setup, **Configuration > Settings**, and the new conversation pane describe the supervisor by its placement. A conversation whose earlier turns ran in the supervisor sandbox starts a new harness session on the host; its messages and events stay. For integrators, `SupervisorSandbox` is now `SupervisorPlacement`, `SandboxRequest` is `SeatRequest`, and `missingCredential` is `brainUnavailable`.
- c5be05b: The orchestrator can run supervisor turns in a read-only container on its host, with the instance's source to read, on Claude Code, Codex, and Pi. No interface opens a supervisor conversation yet.
  
  `RoleSpec.nativeTools` is `none`, `read`, or `all`. A role that keeps only `read` tools gets Claude Code's `Read`, `Grep`, and `Glob`, or Pi's `read`, `grep`, `find`, and `ls`. A harness that can't turn its own tools off keeps them all, and `AdmittedBrain.ownToolsKept` and `HarnessPresentation.ownTools` carry the descriptor's reason. The supervisor role keeps `read` tools, so it no longer requires `closed-tools`, and Codex serves it. On an exec shell host, Pi runs its read and search tools' file operations on that host, and its grep runs as a Node.js script there, with Pi's glob, pattern, and output limits.
  
  `@usine/agents/supervisor` exports the `SupervisorSandbox` port: `open` starts the sandbox of one turn and returns the seat that the turn runs on, with each `SupervisorSource` under the seat's directory, and `unavailable` says why sessions can't run. `@usine/executor/supervisor` provides it as one Podman or Docker container per turn, with no network, the sources and the session's directory read-only, and no instance file but the conversation's own directory. A relay forwards the harness's model requests to the orchestrator, which sends them through the instance's gateway model route with the instance's credential. The relay and the route drop every header in `CALLER_CREDENTIAL_HEADERS`, which `@usine/gateway/admin` now exports. The sandbox writes the harness's settings without following a symbolic link, and runs one turn of a conversation at a time. A container whose orchestrator stops ends itself, and the next start removes any that remain. `makeSupervisorSources` exports each repository's default branch head, without its history, for the sandbox to mount, and holds each tree until the turn ends. It removes a tree once the tree is no longer the head and no turn holds it.
  
  `@usine/orchestrator/parent-models` exports `instanceModelRoute`. The orchestrator provides the container sandbox, with the attempt image and the instance's gateway route. On a host without Podman or Docker, or an instance without a gateway, the instance starts, logs `The configured supervisor is unavailable on this orchestrator` with the reason, and `SettingsView.supervisor.unavailable` carries it. `SettingsView.supervisor.ownTools` says when the supervisor's harness keeps all its own tools. **Configuration > Settings** and the settings form show both.
- ce404bf: Supervisor turns run under the documented systemd unit, which sets `NoNewPrivileges=yes`, on a host with only Docker or Podman. The harness's home is now an in-memory filesystem of `supervisor_limits.conversation_size_mib` in each turn's container, and usine keeps each conversation's saved home on the orchestrator as an archive at `.usine/supervisor/homes/<sha256>.tar`. usine copies the archive into the container before the harness starts, and copies the home back when the turn ends, up to `conversation_size_mib`. A save that fails or exceeds the limit keeps the previous archive and fails the turn with the reason. Pi's session files on the orchestrator are checked against the same limit before and after each turn. Conversation storage no longer needs FUSE, `fuse2fs`, `fusermount`, `e2fsprogs`, `fallocate`, `/dev/fuse`, or `user_allow_other`.
  
  `conversation_size_mib` now defaults to 128. The home and `/tmp` count against `memory_mib`, and together they may use at most half of it; otherwise usine refuses turns and names the settings.
  
  Startup runs a check in the background: a container with a turn's limits and in-memory home, into which usine copies a small home and back out. **Configuration > Settings** and `GET /api/conversations/status` report the supervisor as ready only after the check passes, and give the reason while it runs or after it fails. Under `NoNewPrivileges`, rootless Podman is reported as unable to run, because it needs the setuid helpers `newuidmap` and `newgidmap`.
  
  Startup removes the ext4 conversation images of earlier `next` versions and every conversation directory they used, and logs one line for each. The next turn of such a conversation starts a new harness session.

### Patch Changes

- 8a441c2: When boxd refuses to create a machine as invalid (`INVALID_ARGUMENT`), for example because it reserves the machine name, worker preflight now fails with boxd's message, which names the machine. Before, usine reported the machine as unavailable and retried creation, which failed the same way.
- 3719899: boxd worker preflight logs a warning when boxd stores the snapshot as `archiving`, `archived`, or `unarchiving`, because boxd creates machines only from a local snapshot. A region that boxd lists without an API endpoint fails preflight like an unknown region.
  
  When boxd refuses a session before it expires, the boxd driver exchanges the API key again and retries the call once. It renews sessions 5 minutes before they expire. A token exchange that answers HTTP 400 or a server error other than 502, 503, or 504 fails as a worker fault instead of an outage that launch retries.
  
  Every saved revision of a boxd worker with the same API key, region, and endpoint shares one API client and one `Exec` connection, instead of keeping two HTTP/2 session managers per revision until shutdown. Concurrent callers that wait for a boxd driver now share its build's result, so a boxd outage fails them together instead of one after another.
- 2b38c6f: The local executor prepares, releases, and recovers attempt checkouts through the checkout lifecycle that the other worker kinds will share. A reattached local attempt fails its preparation, and its run retries on a new attempt, when its parent task was created for another checkout path, such as after the instance folder moved. The checks run before the attempt's credential is issued, and a new attempt's credential is issued once the repository's clone lock is held. Harvest and step-output commands run with the credential's environment. A failed step-output preparation reports the failing command. Log and error messages name the `local` worker kind, such as "Preparing local Attempt workspace", and a recovery that finds no checkout logs that nothing is left to reconcile.
- 11c9212: The SSH, exe.dev, and Cloudflare executors prepare, release, and recover attempt checkouts through the checkout lifecycle that the local executor uses. SSH and exe.dev attempts behave as before. On a Cloudflare worker, a checkout kept while its parent task's stop was unconfirmed is checked for existence when a `cancel` confirms the stop, and its sandbox is destroyed if the checkout is gone or the sandbox no longer runs. A sandbox that a recovery can't destroy is logged, and the next start reconciles it. Cloudflare log and error messages use the same wording as the other worker kinds with the `cloudflare` label, such as "Preparing cloudflare Attempt workspace", and name the sandbox in the `host` field.
- d31f919: An attempt's checkout has remote-tracking branches, as a regular clone does. The executor gives each repository's cached clone the standard fetch refspec, `+refs/heads/*:refs/remotes/origin/*`, when it creates the clone and each time it prepares a checkout from an existing one. In a checkout, `git fetch origin <branch>` now updates `origin/<branch>`, so commands such as `git rev-parse origin/main`, `git diff origin/main...HEAD`, and `git branch --set-upstream-to=origin/<branch>` succeed. Checkouts that share a cached clone share these refs, so when two checkouts fetch the same moved branch at the same time, one fetch can fail with `cannot lock ref`, and running it again succeeds. Preparing a checkout doesn't update these refs, and each checkout's base commit stays in its private ref.
- 4ff30ae: `@usine/agents/child-host` exports `STDIN_ENVIRONMENT_PREFIX`, the start of a remote command line that reads the secret environment block from stdin, and the `HostInput` and `HostCommandOptions` types: a command on a host takes its input as a stream, so an `ExecShell` command no longer buffers a `"pipe"` input without a limit. An `ExecShell` command whose input stream fails reads end of file, also when `endOnDone` is `false`. `@usine/agents/harness` no longer exports `gatewayTokenVariables`, which had no caller.
  
  When an SSH client exits with code 255, the executor logs it at debug instead of as a warning, so a booting machine that preflight or preparation polls no longer logs a warning on each try; the caller that handles the `HostUnreachable` error chooses the level. When the gateway preflight's check of the variables sent on stdin fails with output on stderr, the error's cause keeps the names of the variables that the machine didn't receive and the exit code next to the stderr.
- 0d63891: Pi children run on the Pi packages 1.7.0, and Claude Code children on the Claude Agent SDK 0.3.332. Worker images install Claude Code 2.1.332, the version that the SDK expects: the attempt image is `ghcr.io/basaltbytes/usine-worker:claude-2.1.332-codex-0.172.0-opencode-2.3.2-05f91f426636`, and the Cloudflare sandbox image and Hetzner workers install the same version. In Pi, a ChatGPT subscription login is now the **OpenAI Codex** entry under **Sign in with an account**.
- b9ec633: An attempt container on an SSH worker mounts the SSH user's login files for its harness only when the harness uses that login. When the gateway holds the provider's credential (`llm_providers`) or the provisioner gives the attempt an API key, the container gets no login files for that harness, even when they exist on the machine. Preflight logs, at Info, which login files the worker's containers mount for each harness if the machine has them, and why.
- 56d8fb0: On an SSH worker, usine now creates the attempt home of each harness that needs one, with mode `0700`, before the attempt's container starts, whether or not it writes a file there. Before, the OpenCode home was never created, so the container started without it and OpenCode sessions failed with `PermissionDenied`. An attempt container whose writable directory is missing on the machine now fails the attempt with an error that names the directory, instead of starting without it. The warning about skipped machine paths now also names each missing login file.
- 053494a: Agents can run on OpenCode: set `harness` to `opencode` and `model` to an OpenAI model ID from OpenCode's catalog, such as `gpt-5.4-mini`. The harness pins `@opencode/cli` 2.3.2 and runs `opencode serve` behind the OpenCode bridge on SSH workers, on an OpenAI API key from the attempt or through the gateway's `openai-responses` slot; local workers, which offer only the host's login, refuse it. Its sessions run the coding agent: they take steering, operator messages, and interrupts, report each message that OpenCode reads, wait for background commands, subagents, and input that OpenCode hasn't read yet, report tokens and cost, end with a capacity refusal on a distant retry, a quota, or a plan limit, and reopen their saved session after a restart. Each session gets its own OpenCode data directory, OpenCode reads no configuration from the checkout except its root `AGENTS.md`, and tool commands run with the worker's environment, not with OpenCode's directories. Preflight checks the OpenCode version and the model on every credential route. OpenCode serves no structured completions, so it refuses decision models, and it doesn't run at the orchestrator, so it refuses the supervisor role.
  
  - `@usine/agents/harness`: the catalog registers `opencode`. A `worker.install` entry takes `method: "launcher"`, and `workerImageInputs(catalog, placement)` returns the packages and tag of the harnesses that run at `placement`, with launchers in `launcherPackages`, which images install without optional dependencies into a prefix of their own. The Cloudflare sandbox image installs only the harnesses with a `sandbox` placement, so it doesn't install OpenCode.
  - `@usine/executor`: the attempt image is `ghcr.io/basaltbytes/usine-worker:claude-2.1.311-codex-0.172.0-opencode-2.3.2`, which also installs `rg`. It installs OpenCode's launcher into `/usr/local/lib/usine-launchers`, so the launcher fetches only the platform's binary, and its build fails when that prefix holds a platform package. Hetzner workers install OpenCode the same way, and `rg` too.
- 08de94f: OpenCode starts in a Docker or Podman attempt container that mounts the shared pnpm store (#1450).
  
  - `@usine/agents`: OpenCode sessions, the `opencode --version` check, and the model check keep OpenCode's data, configuration, state, and cache directories in the session's data directory or a temporary directory, never in the home directory. The model check keeps its database there too, even on a worker that sets `OPENCODE_DB`. A version check that exits with a code other than 126 or 127 fails with its exit code instead of an installation check, and the **Harness prerequisite check failed** log entry has the exit code and the end of the command's error output. `hostOutput` and `probeOutput` return the command's trimmed `stderr`.
  - `@usine/executor`: the attempt image gives the `usine` user `~/.local`, `~/.local/share`, `~/.local/state`, and every parent of the shared cache mounts, which the runtime would otherwise create as root. The image's tag ends with the first 12 hexadecimal digits of the SHA-256 digest of the image's files, so a worker that has the earlier image pulls the new one: `ghcr.io/basaltbytes/usine-worker:claude-2.1.311-codex-0.172.0-opencode-2.3.2-68d8c89ccdaa`.
- 1634d92: The model provider catalog refuses entries that could send a key to the wrong place, the gateway's provider report stays readable by orchestrators from before the catalog, and the gateway ignores a stored credential under the wrong slot.
  
  - `@usine/core/agent/provider`: a catalog refuses two providers that read the same credential or upstream variable. `KeyHeader` refuses a hop-by-hop header or one that frames the body, such as `host`, `connection`, `transfer-encoding`, `content-type`, or `content-length`. `ModelProvider` refuses two protocols whose routes can match one path. `RoutePattern` refuses a `.` or `..` segment, and two placeholders in one segment without a literal between them. `ProviderProtocol.serves` compiles its routes once and matches a path in time linear in its length. `HOP_BY_HOP_HEADERS` lists the headers that a proxy never forwards; `routeServes` is removed.
  - `@usine/gateway`: `GET /v1/providers` reports each slot's credential kind as `credential` on its entry in `slots`, and lists in `providers` only `anthropic-messages` and `openai-responses`, so a third slot with a credential no longer fails the read of an orchestrator from before the catalog. The gateway ignores a record in `provider-credentials.json` under a slot whose provider doesn't accept it, and logs the slot and the record's kind at Warning.
  - `@usine/executor`: the gateway preflight reads each slot's credential kind from `slots` when the gateway reports it there, and from `providers` otherwise.
- c8a33e0: A model provider that reads one gateway variable for two purposes, such as an upstream variable that is also its API key variable, is refused, so the gateway never reads a key as an upstream URL. A gateway's provider report with a credential kind that the orchestrator doesn't know no longer fails the read: the slot keeps its routes, and preflight refuses only a worker whose `llm_providers` lists that slot. When the gateway ignores a saved ChatGPT login because its slot's provider no longer accepts it, the next save of the provider credentials deletes the login's `codex-<id>.json` file with its record.
- c60ec85: The Pi parent session is removed. Every attempt runs on the event-driven coordinator, and Pi remains a harness for children.
  
  - `@usine/durable` no longer depends on `@earendil-works/*` packages and drops the `./harness`, `./parent`, `./gateway`, and `./backup` exports. `layer` in `@usine/durable/live` provides `AttemptRuntime` from the coordinator with the SQLite attempt journal and takes no arguments. `layer` in `@usine/durable/testing` provides the coordinator on an in-memory attempt journal with stub children; `fauxParent`, `PARENT_MODEL`, `answer`, `delegate`, `ParentStep`, and `routedRuntimeLayer` are removed. `ParentReported` and `ParentFailed` are renamed `ReportRecorded` and `FailureRecorded`.
  - `@usine/core` removes `CoordinatorKind` and the `coordinator`, `parentModel`, and `parentEffort` fields of `RunSpec`. A stored `RunSpec` that has these keys still decodes. `Started.parentModel` and `Attempt.parentModel` stay for stored attempts; a new attempt has none.
  - `@usine/agents`: the `durable-coordination` capability and the `journaled` role persistence are removed, because no session runs inside the durable journal.
  - `@usine/engine` no longer writes a `Started` envelope's parent model to the attempt.
  - `usine up` no longer opens `.usine/durable.sqlite`, and `usine backup` and an upgrade rollback leave it unchanged. The file can be deleted. An open attempt that an earlier version started with a Pi parent isn't reattached: its checkout is salvaged, it fails as an infrastructure failure, and its run starts the next attempt on the coordinator.
  - The run page no longer shows **No parent session**. It still shows the parent model of an attempt that an earlier version started with one.
- eb58cad: Configuration checks, worker preflight, and coordinator startup admit brains through role declarations. A refusal names the missing capability, placement, or credential route with the harness's reason. For example, a Pi child placed on an SSH or container worker is refused with "Pi runs its tools in the orchestrator process and supports only local children".
- 5ae7631: Send gateway tokens and provisioner API keys to SSH workers as an environment block on each command's standard input instead of OpenSSH `SendEnv`, so they reach boxd workers and stay out of the local SSH client's environment. Gateway preflight fails with a `gateway` capability error naming the variables that don't arrive. Tailnet gateway setup no longer configures sshd `AcceptEnv`.
- eb60495: Startup recovery stops tracking a finished attempt whose checkout is gone from the long-lived machine of an SSH or exe.dev worker, so later starts skip it. Before, `recover` returned `found` whenever the worker's machine answered, and every start visited each attempt the worker ever ran. A machine created for one attempt still counts as a leftover until it is deleted. The per-worker summary "Startup checkout reconciliation finished on a Worker" now splits `kept` into `kept` (leftovers found or kept on the worker), `failed` (reconciliation failed), and `empty` (still tracked, with nothing left on the worker).
  
  On an SSH worker, that recovery also removes the attempt's saved connection record, even if another attempt's cleanup failed on the same machine, and logs that removal at Info. Each attempt that startup keeps tracking now logs why at Info.
- c7ac247: Wait for automatic Git maintenance during supervisor source preparation. Maintenance continues to consolidate cached packs and finishes before preparation returns, preventing detached Git processes from racing cache cleanup.
- 33bab87: Require container seats for supervisor sessions and enforce configurable CPU, memory, process, temporary storage and persistent conversation limits. Conversation storage on Docker and Podman requires Linux FUSE and a preallocated ext4 filesystem. Make relay request and supervisor Codex frame limits configurable, bound Pi file reads, restrict model forwarding, and remove labeled containers at turn end, shutdown and startup before reopening a conversation.
- 4faa2c7: A provisioned machine on a tailnet checks that it reaches the gateway up to three times, 13 seconds each, with 3 seconds between tries, before usine deletes the machine. A boxd machine reaches the gateway only through Tailscale's relays, so the first request after a join can time out while the relay path comes up.
  
  When a check fails during machine creation, the worker's preflight shows the failure until a machine creation succeeds. That success now restores the worker's earlier preflight result on **Workers** and in `/api/desk`, instead of leaving the worker `Failed` while attempts run on it.
- Updated dependencies [6b7ec62]
- Updated dependencies [c99ca54]
- Updated dependencies [4289b0b]
- Updated dependencies [2cc7a34]
- Updated dependencies [f8f311c]
- Updated dependencies [2b3ac6b]
- Updated dependencies [55c75fe]
- Updated dependencies [095438d]
- Updated dependencies [6aa5e72]
- Updated dependencies [539349e]
- Updated dependencies [ef7e38b]
- Updated dependencies [fe7ceaa]
- Updated dependencies [beaf1bf]
- Updated dependencies [7626bb7]
- Updated dependencies [b6fd6b2]
- Updated dependencies [4ff30ae]
- Updated dependencies [039daa4]
- Updated dependencies [322d45e]
- Updated dependencies [f898c14]
- Updated dependencies [bfa02ef]
- Updated dependencies [c8ea557]
- Updated dependencies [589ad7b]
- Updated dependencies [59274dc]
- Updated dependencies [71ecb9e]
- Updated dependencies [e828b51]
- Updated dependencies [322d45e]
- Updated dependencies [dead029]
- Updated dependencies [8bcadee]
- Updated dependencies [b71cabb]
- Updated dependencies [f600836]
- Updated dependencies [f889e77]
- Updated dependencies [4c72a8e]
- Updated dependencies [650d14a]
- Updated dependencies [3fef8e2]
- Updated dependencies [4eec609]
- Updated dependencies [d6fb554]
- Updated dependencies [1195c25]
- Updated dependencies [34f71e5]
- Updated dependencies [dd2a806]
- Updated dependencies [d7e00bc]
- Updated dependencies [64afcbb]
- Updated dependencies [6e55876]
- Updated dependencies [8e2003f]
- Updated dependencies [fd52df7]
- Updated dependencies [ae523e4]
- Updated dependencies [18ff7ca]
- Updated dependencies [292f47d]
- Updated dependencies [292f47d]
- Updated dependencies [292f47d]
- Updated dependencies [292f47d]
- Updated dependencies [292f47d]
- Updated dependencies [e8003db]
- Updated dependencies [8b21328]
- Updated dependencies [d159025]
- Updated dependencies [650d14a]
- Updated dependencies [c0621d1]
- Updated dependencies [a651eed]
- Updated dependencies [eb83984]
- Updated dependencies [fa97db3]
- Updated dependencies [0d63891]
- Updated dependencies [f21fd97]
- Updated dependencies [cb70a0c]
- Updated dependencies [53d8927]
- Updated dependencies [c8241d7]
- Updated dependencies [93bb829]
- Updated dependencies [3eccfe4]
- Updated dependencies [edf94cf]
- Updated dependencies [07b1f29]
- Updated dependencies [053494a]
- Updated dependencies [9a85543]
- Updated dependencies [3eccfe4]
- Updated dependencies [23e2eb8]
- Updated dependencies [d185132]
- Updated dependencies [08de94f]
- Updated dependencies [eb83984]
- Updated dependencies [2a76a52]
- Updated dependencies [360d371]
- Updated dependencies [b74919c]
- Updated dependencies [a38a607]
- Updated dependencies [2882f71]
- Updated dependencies [9c76424]
- Updated dependencies [b74919c]
- Updated dependencies [fa97db3]
- Updated dependencies [d10d1b2]
- Updated dependencies [eb83984]
- Updated dependencies [1634d92]
- Updated dependencies [2d9ee2e]
- Updated dependencies [e740eff]
- Updated dependencies [c8a33e0]
- Updated dependencies [360d371]
- Updated dependencies [bc13744]
- Updated dependencies [6d484d1]
- Updated dependencies [cfd02df]
- Updated dependencies [c60ec85]
- Updated dependencies [eb83984]
- Updated dependencies [eb58cad]
- Updated dependencies [fa97db3]
- Updated dependencies [eb58cad]
- Updated dependencies [b74919c]
- Updated dependencies [3cb4de1]
- Updated dependencies [c7bd772]
- Updated dependencies [c7f39bc]
- Updated dependencies [324bfed]
- Updated dependencies [738c15c]
- Updated dependencies [5ae7631]
- Updated dependencies [6a42cb3]
- Updated dependencies [1eddd3d]
- Updated dependencies [1b04776]
- Updated dependencies [338a541]
- Updated dependencies [e9c05b3]
- Updated dependencies [7bc55d5]
- Updated dependencies [4aebd77]
- Updated dependencies [33bab87]
- Updated dependencies [c5be05b]
- Updated dependencies [ce404bf]
- Updated dependencies [eb83984]
- Updated dependencies [039daa4]
- Updated dependencies [b1b75bd]
  - @usine/durable@0.4.0
  - @usine/agents@0.8.0
  - @usine/core@0.8.0
  - @usine/gateway@0.4.0
  - @usine/cloudflare@0.3.0

## 0.6.0

### Minor Changes

- 6e60662: Brand Schema records and errors so TypeScript callers construct or decode validated values. Compose decoding with Effects and report invalid input through existing operation error channels. Keep formatting helpers pure and treat internal encoding failures as defects. Configuration and HTTP JSON formats remain unchanged.
- 8c079aa: Route coordinator model requests through the instance's first configured gateway with a caller token. The orchestrator host needs no provider login when a gateway is configured. Check coordinator gateway credentials at startup and keep usage in the API-key or ChatGPT plan pool. Expose the gateway model route for orchestrator-hosted runtimes.
- dba9075: Support gateway credentials over Tailscale on long-lived SSH workers. Set `tailnet.gateway_address` with a gateway; preflight configures gateway access through passwordless sudo, and attempts use direct internet egress.
- 548e6b7: Register harness preflight and launch through `Harnesses` on `@usine/agents/harness/node`. Registration rejects incomplete descriptor/runtime pairs and duplicate IDs. Gateway, injected-key, and Cloudflare preflight use the registered runtime with their credential route. Refusal messages name the harness and its installation location, mention a login only for host-login probes, and retain sandbox-image guidance for Cloudflare. Successful binary probes log the installed version.
  
  Replace the three harness-specific backend tags with `ChildBackend`, and rename the single-harness layers to `claudeChildLayer`, `codexChildLayer`, and `piChildLayer`. Replace `ClaudeLoginLock` and `claudeLoginLockLayer` with `HostLoginLock` and `hostLoginLockLayer`; `withLock` takes the harness ID before the worker and machine. Share one lock layer between the executor and attempt runtime.
  
  `preflight` accepts a `ProbeTarget` and requires the injected `Harnesses` service. Build the registry once with the process spawner and shared `HostLoginLock`, then provide it to the executors and durable attempt runtime. Registration errors remain typed until the server reports a startup failure. It returns capability gaps as readiness reports and fails on transport errors or timeouts. Custom `HarnessProbe` wrappers forward the worker and machine context in their second argument.
- 77ede43: Read harness credential environment variables and configuration files from descriptors, and manage SSH attempt homes per harness.
  
  Gateway credential slots and URL prefixes use `anthropic-messages` and `openai-responses`. Upgrade the gateway first, then the orchestrator, replacing `anthropic` and `openai` in `gateway.llm_providers`. For one release, the gateway accepts the previous URL prefixes as deprecated aliases so running attempts can finish. Preflight normalizes previous provider IDs and requires a gateway with credential reporting. Provisioner API-key names, Cloudflare provider records, and gateway credential environment-variable names stay the same.
- a1032fd: Support rootless Podman for SSH attempt containers alongside Docker. Check rootless prerequisites and resource enforcement during preflight, preserve host-owned mounts with keep-id, and use the selected runtime for cancellation, salvage, OOM recording, and cleanup.
- 8cef39b: Apply SSH and Cloudflare connection changes without restarting. New attempts use the updated connection; open and retained attempts keep their original machine, container settings, gateway, and client through recovery and restart. Cancel provisioning retries when an SSH worker switches to a fixed destination. Persist per-attempt connection metadata using credential references in the Node orchestrator.
- 7c58461: Add opt-in machine reuse for Boat and Hetzner SSH workers with `provisioner.reuse: { attempts: 5, max_age: 2h }`. Reuse requires Docker, successful cleanup, gateway attachment revocation, and preflight before each assignment. Machines retire at the attempt or age limit and when their worker connection is removed.
  
  Show machine assignment counts and age on the overview and worker page, and persist daily machine-start counts for statistics.
- d0900a3: Refresh open run views during machine preparation and quota backoff for project readers. Machine creation takes the run’s ID and loop so its notices use the project scope. Keep idle boards cached when GitHub polls return unchanged items.
- 69ba086: Collect typed JSON step outputs from attempt checkouts, preserve them across restarts, and store gzip bodies separately from run results. Run evidence includes output refs. Output collection enforces file-size, count, envelope, and pinned-commit limits, and excludes `.usine/` from commits and salvage.

### Patch Changes

- 6a1cf79: Run SSH attempt containers with memory-backed `/dev/shm` and `/tmp` storage. Configure their capacities per worker with `container.shm_size_mib` and `container.tmpfs_size_mib`; each defaults to 2048 MiB and is capped at the container memory limit.
- 1ae89b1: Recover Boat attempts when SSH endpoints change, retain the previous working address, and retry stopped or deleted sandboxes on a fresh machine.
- edc1f40: Log missing attempt images on Boat machines at Info level without snapshot rebuild advice. Boat snapshots do not retain container images; each new machine pulls the image during preflight.
- 09417f7: Preserve Claude Code sessions across orchestrator restarts on container-isolated SSH workers. Store projects in an attempt-scoped worker directory until checkout cleanup, and remove orphan session directories during sweeping and provisioned machine resets. Harness descriptors declare container session storage independently of credential wiring.
- 853527d: Use the shared Codex CLI version check for Cloudflare sandboxes so accepted versions and rejection messages match local and SSH workers.
- 92f21ce: Keep remote Codex app-servers running through SSH drops and reattach to their pending turns. Resume the saved thread once if the app-server exits, preserving operator pauses and idle sessions. Record child transport failures as infrastructure failures even after earlier child reports or parent blockers, so attempts retry automatically from recorded salvage.
  
  Preserve the original task when an app-server exits before saving its first user message. Recovery continues saved work when the task is already recorded.
  
  Replay unread operator guidance when recovering a Codex thread. Report delivery after the recovered turn accepts the messages, and preserve unread guidance while the child waits for the operator to resume it.
  
  Replay incomplete output frames after an SSH disconnect, preserving the last complete output offset.
  
  Discard incomplete input frames before journaling them so reconnecting preserves the running app-server. Acknowledge guidance included in resumed input when Codex reads it, preventing replay after another pause.
  
  Preserve the recorded process-loss error when the app-server exits before the first turn request starts, so recovery resumes the saved thread.
- 389f35e: Generate worker image packages and tags from harness descriptors. Export `workerImageInputs` from `@usine/agents/harness`, derive the default SSH attempt image from it, and keep both Dockerfiles, Hetzner cloud-init, image publishing, and snapshot creation consistent with the catalog.
- 8d28709: Expose operations without arguments as Effect values in engine, GitHub App, and attachment services. Run them with `yield* service.operation`. Backup operations require `FileSystem` and `Path` from the application's platform layer.
  
  Use schema-backed errors and schema predicates, preserve typed failures during selective recovery, and compose services in their owning scopes. Sandbox errors expose `sandbox` in TypeScript while preserving the JSON `name` field.
- 236290b: Report attempt image presence, image inspection and pull durations, and container startup timings on SSH workers. Warn when a provisioned machine's snapshot lacks the image. Show Preparing the attempt image while the machine runs preflight and prepares its shared caches.
- 9290433: Define harness metadata in one platform-free catalog. Configuration validates registered harness IDs, workers share credential and login requirements, and operator clients receive labels and resume commands through the capabilities API. Harness IDs are branded strings, and Codex pricing reads the descriptor’s bundled rates. Existing launch, authentication, and version policies are unchanged.
- 12c3921: Check harness capabilities by role, credential route, and placement with one admission policy. Configuration and preflight refusals identify the missing requirement and adapter reason. Validate parent models, efforts, and credentials before accepting configuration imports, reloads, or saved edits. At startup, quarantine agents with refused parent brains and their loops in Needs attention while keeping the server available. Restore them after a corrected reload.
- 1c981c9: Scope child environments and forwarded credentials to the launched harness. Saved child continuations exclude credential routes and billing metadata, and resolve the current credential kind at every launch. Refuse moved homes and changed Codex model provider IDs before starting another turn.
  
  Add harness-owned login variables, continuation mismatch errors, and `HarnessSession.modelProvider`. Coordinator credentials use the shared `CredentialRoute` values through `credentials.route`. Cloudflare's `harnessEnvironment` accepts an `Option<Harness>` to select provider wiring or the base command environment.
- 1f12974: Apply webhook mode and URL changes and add Cloudflare workers without restarting the orchestrator. New Cloudflare workers resolve credentials and register a client before preflight; existing clients remain unchanged. A refused addition of a never-accepted worker releases its client, so a corrected revision can add the worker; an accepted worker keeps its client. Document why tracing and existing worker connection fields require a restart.
- 9786f67: An attempt whose CI pull request can't be verified now fails with the reason in its message. A handed-off head that differs from the checkout, a pull request that origin doesn't have or that comes from another repository, and a branch that isn't at the pushed head are agent failures. A GitHub read that still fails is a retryable infrastructure failure.
  
  The pull request read during harvesting retries twice, on the same schedule as the GitHub polling reads, and logs the branch's commit on origin against the pull request's head on GitHub.
  
  A loop with a CI policy whose agent ends without a handoff now verifies the open pull request of the checkout's branch on origin and uses branches on origin at HEAD for detached checkouts. When only pull request refs match, it uses GitHub's commit-to-pull-request index. An unchanged detached checkout from a branch or tag revision fails as an agent failure instead of waiting on an unrelated pull request.
  
  For a detached fixed-commit checkout, indexed pull requests from a fork now fail with `RepositoryMismatch`. When an origin branch matches the detached HEAD but has no open pull request, verification fails with `PullRequestNotFound` even if a matching pull request ref is also on origin. The commit index is queried only when no origin branch matches.
  
  A plain success whose GitHub or git verification read fails now records an `InfraFailure` instead of an `AgentFailure`. This includes persistent authorization failures such as HTTP 403, so the attempt can run up to three times. A local branch pushed under a different remote name fails with `BranchNotAtHead`; an explicit handoff verifies the pull request's source branch independently of the local branch name.
- 02860bd: Allow shared cache preparation on SSH workers without GNU date. Omit unreadable container run durations from the preparation log and record the raw timing output at debug level.
- d740598: Forward parent steers to the single live child and record the receiving child in delivery receipts. Require a separate parent turn when a steer cannot be delivered, including after a restart. Withdraw unread guidance on interruption and keep the parent paused until new guidance or release. Show forwarding, parent delivery, and unread steers in the run transcript.
- 6316707: Connect Claude and ChatGPT from setup, Settings, or `usine login`, with subscription and API-key options. Save completed logins on the configured gateway or in local harness storage, show credential metadata, and replace or disconnect credentials without manually transferring files.
- 973b47b: Serve the version endpoint before startup recovery so instances with long attempt histories pass upgrade health checks. Cache SSH checkout listings per connection, avoid connection records for finished attempts without checkouts, and log reconciliation progress at Info.
- 5796627: Verify explicit CI handoffs against the pushed origin branch when GitHub's pull request head is stale. Keep CI pending until the PR head catches up, and classify unverified handoffs as retryable infrastructure failures.
- 4d60236: Record kernel task names and host PIDs for processes killed by attempt container memory limits. Show available process details and missing-detail counts below attempt outcomes, and report memory kills and repeated kills beside first-time-right statistics. Older records retain their kill counts with empty process lists.
  
  Serialize the repository check and build tasks to fit the worker memory limit, matching the existing test command. Document gate memory requirements and host kernel-log permissions.
- 10154eb: Restore child holds in the runaway guard after an orchestrator restart so supervised time stays excluded from the wall-clock limit.
- ba8c2a5: Preserve SSH attempt Codex homes across orchestrator stops while their checkouts remain, so Codex children can resume saved threads after restart. Remove homes after checkout cleanup or during the startup sweep when their checkouts are gone.
- a2c28c1: Retry missing attempt image pulls on the same SSH worker machine after 5 seconds and then 15 seconds before failing preflight. Log each pull attempt and include up to 1,000 characters of stderr in failed pull warnings.
- 1948b10: Record the resolved billing pool on parent and child sessions and preserve parent billing across restarts. API-key sessions record their endpoint's provider name when available. Usage reads the recorded pool, with compatibility for older transcripts.
- 8412ddc: Use Effect services for platform operations and deterministic service keys. Report worker JSON encoding failures as defects and preserve synchronous formatting and validation boundaries. Gateway composition supplies Crypto for auth-file names. Check all configured Effect diagnostics directly with the patched compiler.
- d0900a3: Publish web change notices after committed writes. Idle connections send heartbeats without rebuilding overview, desk, or configuration projections. Filter live notices and bounded replay by project access.
  
  Refresh open statistics at UTC midnight as rolling windows advance.
- Updated dependencies [6a1cf79]
- Updated dependencies [e0cedc8]
- Updated dependencies [6e60662]
- Updated dependencies [47c0f07]
- Updated dependencies [df0bd8f]
- Updated dependencies [b70b5fe]
- Updated dependencies [09417f7]
- Updated dependencies [b7ff637]
- Updated dependencies [5c3a684]
- Updated dependencies [10822d3]
- Updated dependencies [1674238]
- Updated dependencies [3e822f6]
- Updated dependencies [92f21ce]
- Updated dependencies [01467e3]
- Updated dependencies [8c079aa]
- Updated dependencies [389f35e]
- Updated dependencies [a1c0d36]
- Updated dependencies [8d28709]
- Updated dependencies [e007d09]
- Updated dependencies [10154eb]
- Updated dependencies [5d1254b]
- Updated dependencies [9290433]
- Updated dependencies [12c3921]
- Updated dependencies [548e6b7]
- Updated dependencies [1c981c9]
- Updated dependencies [82b55aa]
- Updated dependencies [9786f67]
- Updated dependencies [7e5bb5b]
- Updated dependencies [9d7dfb0]
- Updated dependencies [35f68ef]
- Updated dependencies [d740598]
- Updated dependencies [fc15261]
- Updated dependencies [3229601]
- Updated dependencies [bb96f16]
- Updated dependencies [4f87593]
- Updated dependencies [77ede43]
- Updated dependencies [6316707]
- Updated dependencies [5796627]
- Updated dependencies [89ae7ee]
- Updated dependencies [4d60236]
- Updated dependencies [9476883]
- Updated dependencies [b6a858e]
- Updated dependencies [0e34ec1]
- Updated dependencies [10154eb]
- Updated dependencies [10154eb]
- Updated dependencies [10154eb]
- Updated dependencies [4d5036a]
- Updated dependencies [7c58461]
- Updated dependencies [1948b10]
- Updated dependencies [9cf0b5e]
- Updated dependencies [9e30c8c]
- Updated dependencies [ef5aa4d]
- Updated dependencies [69ba086]
- Updated dependencies [8412ddc]
- Updated dependencies [d0900a3]
- Updated dependencies [81330c9]
- Updated dependencies [fc18d3f]
- Updated dependencies [0e34ec1]
- Updated dependencies [d0900a3]
  - @usine/core@0.7.0
  - @usine/agents@0.7.0
  - @usine/durable@0.3.0
  - @usine/gateway@0.3.0
  - @usine/cloudflare@0.2.0

## 0.5.0

### Minor Changes

- d1fd769: Run Boat workers with gateway-held Claude and ChatGPT subscriptions over Tailscale. Add saved snapshot validation, per-sandbox ephemeral auth keys, gateway name resolution, and tailnet cleanup. Configure a prepared snapshot and Tailscale OAuth environment variables to use a Boat gateway without LLM API keys.
- a22dc8e: Create provisioned machines after persisting their attempt, with the attempt label present in the creation request. Retry provider failures within the same attempt and release its machine on cancellation. `WorkerMachines.create` now requires the attempt ID; the separate `assign` operation is removed.
  
  Resume worker reservations when creation backoff expires, even if the attempt that started the pause was canceled.
- a22dc8e: Configure provisioner SSH waits, creation backoff bounds, and machine check intervals through `provisioner.timings`, in seconds. Defaults preserve the existing wait and backoff durations, with machine checks every 24 hours.

### Patch Changes

- 8cb790a: Classify Boat plan limits, including paid-plan machine sizes, as quota refusals. Keep temporary API rate limits separate and preserve the provider message.
- a7692ae: Upgrade the Codex protocol baseline and worker images to 0.164.0, which includes updated TLS certificate roots. Preflight rejects 0.153.4 and accepts 0.159.0 through 0.159.3 for one release while existing worker images upgrade. The gateway model-provider configuration remains compatible. Claude Code stays at 2.1.308.
- 129d669: Start with healthy workers when another worker fails preflight. Exclude failed workers from scheduling, show their messages in Needs attention, and retry with backoff until they recover. Worker preflight includes address and credential initialization. Startup still fails if every worker fails, and live reload still refuses revisions whose preflight fails.
- 9ea42f2: Confirm parent stops before releasing reattached checkouts, including read-permission checkouts. Save each checkout's base commit so recovery removes clean checkouts without creating salvage branches, preserves committed work, and harvests comments with a fresh credential when a later stop succeeds.
  
  Keep a Cloudflare sandbox when its reattachment closes before launch and the parent stop fails. Revoke its credentials while preserving the checkout for recovery.
- 06a10bf: Disable Codex plugin and app sync, startup update checks, and analytics in child and preflight commands. Disable Claude Code's claude.ai connectors and nonessential traffic in the attempt environment on every worker kind.
- 52c76fa: Warn at SSH worker preflight when concurrent container memory limits exceed host memory minus the 1 GiB reserve. Set each container's swap limit equal to its memory limit to prevent attempts from swapping the host.
- 0f4d653: Report an HTTP 403 on the executor's salvage push as a `GitHubPushFailure` with the repository, refused ref, GitHub's stderr message, and the single-repository installation token scope. The run page and Needs attention show the failure while the checkout remains available for salvage recovery. The failure does not retry the attempt automatically, and a later successful salvage preserves its failure history.
  
  `SalvageRetained.pushFailure` records the typed failure. Older salvage records decode this field as `None`. Canceled attempts remain canceled, and questions and blockers retain item suppression.
- 56e79a7: Settle attempts after confirmed cancellation so a task that completes or fails while its relay fails doesn't trigger repeated cancellation on restart. Preserve terminal delivery state and skip settlement during worker drains.
- 52c76fa: Show workers with three consecutive unanswered probes in Needs attention, with the last answer time and links to affected runs. Keep worker status visible beyond recent transcript pages, clear recovered workers even after an orchestrator restart, and recheck memory on slot reductions during reload.
  
  Distinguish a worker's first confirmed answer from outage recovery in the transcript and its checkpoints.
- a22dc8e: Sweep a removed provisioned worker's machines before discarding its provider token. Warn at startup about machines for the instance whose worker is no longer configured, and use fresh credentials when a worker is added again.
  
  Preserve machines with unrecovered checkouts when their worker is removed and restored. Retain their recovery metadata without retaining the removed worker's credentials.
- 7247fc9: Share a persistent Turborepo cache between attempt containers alongside the pnpm store. Derive each container's CPU limit from all host CPUs divided by `max_concurrent_attempts`, and pin Node.js 22 for the attempt image and new worker machines.
- 8e49188: Add `githubBotLogin(kind, appLogin)` to share the GitHub writer mapping between the scheduler and run reader. Local, SSH, and Cloudflare workers use the supplied App login; exe.dev workers use the integration bot declared in the exe.dev adapter.
- Updated dependencies [d1fd769]
- Updated dependencies [a7692ae]
- Updated dependencies [6541e90]
- Updated dependencies [3fa96e0]
- Updated dependencies [c3ace3b]
- Updated dependencies [6d7f66f]
- Updated dependencies [93bbe77]
- Updated dependencies [7bf348a]
- Updated dependencies [a22dc8e]
- Updated dependencies [a7f5a57]
- Updated dependencies [06a10bf]
- Updated dependencies [56d4c04]
- Updated dependencies [9af38cb]
- Updated dependencies [f54b3bd]
- Updated dependencies [0f4d653]
- Updated dependencies [56e79a7]
- Updated dependencies [52c76fa]
- Updated dependencies [98eb9cd]
- Updated dependencies [2ca5ae8]
- Updated dependencies [460d50b]
- Updated dependencies [4f37e20]
  - @usine/core@0.6.0
  - @usine/agents@0.6.0
  - @usine/cloudflare@0.1.1
  - @usine/durable@0.2.1
  - @usine/gateway@0.2.1

## 0.4.0

### Minor Changes

- 8ea9f5b: The run page shows how many processes the kernel killed for memory in an attempt's containers on an SSH worker, and separately gives the memory limit of the last container with recorded kills, under the attempt's outcome (#600). Before, a command that needed more than `memory_mib`, such as Chromium or Vitest during `pnpm test`, was killed while the container kept running, and only the agent saw it.
  
  - Before the release removes an attempt's container, it reads the `oom_kill` count of the container's cgroup from `/sys/fs/cgroup/memory.events`, and counts one more for each start after the kernel killed the container's init, since a start gives the container a new cgroup. A count above zero is recorded through `Sink.outOfMemory` with the container's ID, and a warning logs it as `The kernel killed processes in the container for memory`. A reattachment runs the attempt in a new container, whose kills add to those of the earlier container. A count that can't be read or recorded is logged and doesn't stop the removal.
  - `@usine/core/attempt` exports `OutOfMemoryKills`, with `kills` and `memoryMib`, `ContainerOutOfMemoryKills`, which adds the `container` ID, `totalOutOfMemoryKills`, and `Attempt.outOfMemory`. `@usine/core/worker` exports `ContainerId`. `AttemptChannel.Sink` has `outOfMemory`, which takes one container's kills.
  - `RunStore.recordOutOfMemory` stores each container's kills in the new `out_of_memory_json` column of `usine_attempts`, and replaces the count of a container recorded before. `Attempt.outOfMemory` and `AttemptView.outOfMemory` add up the kills of the attempt's containers, with the memory limit of the last one, or return none and null.
- b3e696a: Adds the `cloudflare` Worker kind, which runs each attempt in its own Cloudflare sandbox ([#551](https://github.com/basaltbytes/usine/issues/551)).
  
  - `@usine/cloudflare` is the Worker that you deploy to your Cloudflare account: a Durable Object per attempt that owns one container from a named image, a WebSocket exec stream whose commands keep pid, log, and exit-code files so a dropped stream can attach again, a stop that ends every process that a command started, including what it left running after it exited, a keepalive alarm that also keeps a held sandbox running, an image init that records the platform's SIGTERM, and outbound handlers that add the attempt's installation token for `github.com` and `api.github.com` and the provider API key for Claude Code and Codex, only on the provider routes that the harnesses call. Each sandbox applies its credential changes one at a time and refuses credentials older than the ones it holds, so a delayed renewal can't undo a revocation. The container receives no credential and reaches no other host, except the hosts in `ALLOWED_HOSTS`. Every request needs the Cloudflare Access service token headers. The package also exports the sandbox API contract, the stream messages, and the harness environment, and ships the Wrangler configuration and the image's Dockerfile.
  - `@usine/config` accepts `kind: cloudflare` workers with `worker_url`, `access_client_id_env`, `access_client_secret_env`, `image`, `instance_type` (default `standard-4`), and `llm_providers`, each with an `api_key_env`. `@usine/core` adds `cloudflare` to the Worker kinds, and the `CloudflareInstanceType`, `CloudflareImageName`, and `CloudflareLlmProvider` schemas.
  - `@usine/executor/cloudflare` creates a sandbox per attempt, checks the attempt's harness version in it before it grants credentials, runs each child, git, and gh command in it through the sandbox shell, renews the installation token in the Worker, stops the sandbox's commands and destroys it when the attempt ends, revokes the credentials of a sandbox that it keeps and holds it until it reconciles or destroys it, drains an attempt within the platform's 15 minutes after SIGTERM by salvaging its checkout and failing it retryably, reattaches a live attempt after a restart, and destroys a worker's orphan sandboxes. Sandbox names and orphan cleanup are scoped to the usine instance, the GitHub App, so instances that share a deployed Worker keep apart. Preflight checks the Worker's health route, its image, the provider keys, and the image's Claude Code and Codex versions. Each child reports the outbound handler's API key as its credential, so a Codex child runs without a ChatGPT login check, and Claude Code and Codex children count in the API keys pool.
  - `@usine/orchestrator` runs the instance on the Cloudflare executor when every worker is `cloudflare`, and its new `/cloudflare` subpath reads each worker's Access service token and provider keys at startup.
  
  Sandboxes can't be kept in the EU: the Sandbox SDK 1.0 needs the `durable_object` scheduling policy, which rejects `jurisdiction` placement.
- 80f2eb6: **Discard leftovers** removes the Codex homes of the discarded attempts from an SSH worker that `usine.yaml` no longer declares. `StepExecutor` has a new required member, `discard(worker, attempts)`, which `RunEngine.discardLeftovers` runs after it stops tracking the attempts, and which never fails. The checkouts stay for the operator to remove.
  
  The SSH executor records how to reach each long-lived worker's machine when it adds the worker, in the new `SshExecutorOptions.workerRecordsDirectory`: its destination, port, identity file, and root, without secrets. `sshWorkerRecordsFor(directory)` from `@usine/executor/ssh` returns `discard`, which reads that record and removes `<root>/workers/<name>/codex/<attempt>` for each attempt over SSH. Without a record, or if the machine can't be reached, it logs that and removes nothing. The orchestrator records SSH workers in `.usine/ssh-workers/` in the instance directory and passes that `discard` to `StepExecutor` with every executor kind, so a discard still works after `usine.yaml` replaces the SSH workers with workers of another kind.
- 80f2eb6: An SSH worker no longer keeps the Codex home of an attempt that a crash ended. `Executor` has a new required member, `sweep`, which removes the files on the workers that no attempt holds or can use, and never fails. `StepExecutor.sweep` in the orchestrator's scheduler runs it before the sweep of provisioned machines, after startup recovery and at each reconcile.
  
  The SSH executor's sweep lists `<root>/workers/<name>/codex/` on each worker with its own machine and removes each Codex home whose attempt has no checkout there and that no attempt in this process holds. An attempt holds its Codex home from before the executor writes it until cleanup removes it, so a running attempt keeps its home, and so does a checkout that startup keeps for a reattachment. The local, exe.dev, and Cloudflare executors remove nothing.
- 9be864d: Two instance folders that share a GitHub App and an SSH worker machine no longer remove each other's attempt containers at startup.
  
  - `usine up` reads the instance ID from `.usine/instance-id`, and writes a new UUID there at its first start. A file that doesn't contain a UUID stops `usine up` with status 1 instead of being replaced, because with a new ID usine no longer removes the containers it left before.
  - Each attempt container gets the label `dev.usine.instance-id=<instance ID>` beside `dev.usine.instance=github-app-<App ID>`, and a process removes only the containers that have both its labels. A container that an earlier version left after a crash has no ID label, so no process removes it; remove such containers once with `docker rm`.
  - `@usine/core/instance` adds `InstanceId`. `SshExecutorOptions` requires `instanceId`, and `runtimeLayer` and `workerEngineLayer` in `@usine/orchestrator` take it after the instance directory.
- b2df567: An SSH worker's attempt containers get CPU, memory, and process limits derived from the machine for each limit that `workers[].container` leaves out of `usine.yaml`. Preflight reads the machine's CPUs (`nproc`), `MemTotal`, and the lower of `kernel.threads-max` and `kernel.pid_max`, subtracts a reserve for the machine's own processes (0.5 CPU, 1024 MiB, 1024 tasks), and divides by `max_concurrent_attempts`. A machine with 4 CPUs and 8 GiB gives each container 3.5 CPUs and 7168 MiB with one slot, and 1.16 CPUs and 2389 MiB with three. A value in `usine.yaml` still wins. A provisioned worker derives the limits for one attempt on its first machine each day, and its machines keep them until the next day's first machine.
  
  - `SSH Worker runs each Attempt in its own container` logs the limits each time the executor records them, including for a container started before any preflight on the worker, and `SSH Worker preflight verified` logs them at preflight, with `derivedLimits`, `slots`, `machineCpus`, `machineMemoryMib`, and `machineTasks`. The **Workers** page shows the limits that the last preflight applied and which ones it derived.
  - `WorkerContainer.cpus`, `memoryMib`, and `pids` in `@usine/config`, and the same fields of `SshWorkerAddress.container` in `@usine/executor/ssh`, are `Option`s; `None` derives the limit.
  - `PreflightReport` has `containerLimits`, and `MachineGrant.checked` is a `MachineCheck` with the checked brains and the limits. `@usine/core/worker` exports `ContainerLimits` and `CONTAINER_LIMITS`, the names of its fields.
  - `WorkerPreflight` keeps the last limits that a machine check applied, and `WorkerConfigurationView.containerLimits` returns them. `ContainerView` returns null for a limit that `usine.yaml` leaves out.
- 9c7ea97: Requires `effect` 4.0.6 instead of 4.0.0-rc.111 ([#494](https://github.com/basaltbytes/usine/issues/494)). `WorkerCredential.value` still keeps the `Redacted` token that the `CredentialProvider` issued, so releasing an attempt's checkout wipes that token, and `Redacted.value` on it throws. Effect 4.0's `Schema.Redacted` would store a copy, which left the issued token readable after the release.
- 2183c07: An SSH worker whose machine has Docker runs each attempt in its own container, so attempts on one machine can't read each other's checkouts, tokens, caller tokens, or processes.
  
  - The container runs the image that `workers[].container.image` names in `usine.yaml`, or `ghcr.io/basaltbytes/usine-worker` at the harness versions of the release (`ATTEMPT_IMAGE` in `@usine/executor/ssh`). `cpus`, `memory_mib`, and `pids` limit each container.
  - It mounts only the attempt's checkout and the SSH user's harness login files read-write, and its cached clone and credential directory read-only. It uses the machine's network and gets the attempt's variables, secrets included, on `docker run`'s standard input.
  - Every command for the attempt runs in it with `docker exec`: the children, git in the checkout, the harvest, the salvage, the pre-push hook, and the attempt's harness check. The checkout is a repository of its own that reads the cached clone's objects through an alternate.
  - The container is removed with the checkout. Before a process starts its first container on a worker, it removes the containers that earlier processes of the instance left on that machine.
  - Preflight checks Docker, pulls the image, checks the image's user ID, and probes the harnesses in a container from the image. Only a machine without Docker, whose SSH user has no Docker access, runs attempts as the SSH user; preflight reports the worker as degraded in the log, on the Workers page, and on the desk. With Docker, a Docker that doesn't answer fails preflight.
  - A file outside every container's mounts records each checkout that a container had, so a reattachment or recovery never runs git in it as the SSH user, whatever the attempt changed in the checkout. A checkout from before Docker on a machine that now has it, or a container's checkout on a machine that no longer has Docker, is refused and left for the operator.
  
  `Executor.preflight` returns a `PreflightReport`, `SshExecutorOptions` takes the `instance` label, `SshWorkerAddress` takes `container`, and `RemoteShell` takes an optional `container` that wraps each command line in `docker exec`. `infra/worker-image/Dockerfile` defines the image, and cloud-init installs Docker.
- 9782e74: An SSH worker can set `provisioner` instead of `destination` in `usine.yaml` to create a machine for each attempt, a Hetzner Cloud server from a snapshot or a Boat sandbox, and delete it after the attempt. A failed creation isn't an attempt failure: the run keeps its place in the queue, and the worker pauses its creations with a backoff. Preflight checks the provider's token and resources without creating a machine, and refuses a harness without a credential outside the machine: the gateway's, or an API key from `provisioner.api_keys`: `anthropic` for Claude Code, `openai` for Codex. The executor connects to each machine only with a host key known before the first connection: one it generates and sets through a Hetzner server's user data, or the one that Boat's API returns. The other checks run on the worker's first machine each day. `infra/hetzner/snapshot.sh` builds the Hetzner snapshot.

### Patch Changes

- 1f7b315: Change the license from MIT to AGPL-3.0-only. Versions published before this one stay under MIT.
- 9be864d: The attempt image, `ATTEMPT_IMAGE` in `@usine/executor/ssh`, runs Node.js 24, the major version that `infra/hetzner/cloud-init.yaml` installs on the worker machine; it ran Node.js 22. `NODE_MAJOR` in `infra/worker-image/Dockerfile` now sets both, and `infra/hetzner/render-cloud-init.sh` writes it into the cloud-init user data that `create-worker.sh`, `snapshot.sh`, and `gateway.sh worker-user-data` send. The image keeps its tag, so workers get Node.js 24 at their next preflight.
- d819599: Attempts commit as the GitHub App's bot account on every worker kind. Before, a local worker's commits took the identity in the operator's global git config, unless the agent passed one itself.
  
  `@usine/core/worker` adds `BotAccount`, a bot's `BotLogin` and `BotUserId`, with its ID-based noreply address in `noreplyEmail`. `GitHubApp.botAccount()` returns the App's bot account, read from `GET /users/<slug>[bot]` once per App slug; the bot's user ID differs from the App ID.
  
  `CheckoutRequest` requires `commitAuthor`. The local, SSH, and exe.dev executors set it as `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, and `GIT_COMMITTER_EMAIL` in the parent's and children's environment, which git prefers to `user.name` and `user.email` in any config. The values aren't secret, so remote workers export them in the command line and the machine's sshd needs no `AcceptEnv` change.
  
  The scheduler reads the bot account for each attempt and sets both `commitAuthor` and, on local and SSH workers, `botLogin` from it. If the account can't be read, the attempt fails before preparation: with an infrastructure failure, which is retried, or without a retry if GitHub refused, for example because the App has no installation.
- 1514af9: On a provisioned worker, the Claude login lock covers one machine instead of the whole worker ([#591](https://github.com/basaltbytes/usine/issues/591)). Each machine has its own login, so a Claude child or preflight check on one machine no longer waits for a Claude start on another. A worker's long-lived machine keeps one lock for all its attempts.
  
  `ClaudeLoginLock.withLock(worker, machine)` takes the provider's `MachineId` of a provisioned machine, or `None` for the worker's shared login. `ChildRequest` and `AttemptRequest` require `machine`, which the executor sets from the attempt's machine. `AttemptRequest.machine` isn't stored; each `execute` call supplies it.
- 4942c44: Codex children on an SSH worker behind a gateway can use the gateway's OpenAI credential, a ChatGPT login or an API key, instead of a login on the worker. A worker's `gateway.llm_providers` accepts `openai` beside `anthropic` (`GatewayLlmProvider`).
  
  With `openai` listed, the executor writes Codex's `config.toml` with a `model_provider` for `llm.<domain>/openai/v1` to the attempt's Codex home, `<root>/workers/<name>/codex/<attempt>`, exports that directory as `CODEX_HOME`, and sends the caller token as `USINE_GATEWAY_TOKEN`, over SSH (which the worker's sshd must accept in `AcceptEnv`) or to the attempt's container. The container mounts the Codex home read-write, and cleanup removes it after the container; `RemoteAccess` adds `writablePaths` for it. Preflight reads the gateway's OpenAI credential kind, checks only the `codex` binary and its version, and logs each provider's mode (`gateway-api-key`, `gateway-subscription`, or `worker-login`) in `SSH Worker Gateway verified`.
  
  A Codex child with a gateway credential skips the login check and ignores login changes; `brainPool` puts it in `apiKeys` for an API key and in `chatgptPlan` otherwise. `@usine/agents/preflight` exports `unsupportedCodexVersion`.
- 4ef6777: Fixes the salvage of an attempt whose container on an SSH worker stopped before the attempt ended, for example because the kernel killed it for memory or a test signaled its init. The salvage ran `docker exec` in the stopped container, failed, and kept the checkout without pushing its work. The release now starts the container again with `docker start`, salvages in it, and then removes it. A warning logs the container's status, exit code, and whether it was killed for memory.
- afbac5c: A salvage git command that doesn't finish within the 10-minute command timeout no longer crashes the release of a failed attempt's checkout. Before, the salvage read the message of the timeout's cause, which has none, and threw "Cannot read properties of undefined (reading 'trim')". The run then failed with "Step executor defect; operator intervention required" instead of the attempt's own failure, and the checkout and its provisioned machine stayed on the worker without a recorded salvage (#602). Now the run fails with the attempt's own failure, and the salvage records `Retained` with the worktree's path, so the checkout stays on the worker as it does after any other failed git command.
  
  A worker command that exceeds the timeout now fails with the message `<command> didn't finish within 10 minutes`, instead of `Can't run <command>`, which also named a command that couldn't start.
  
  `@usine/durable/testing` adds `StubChild.crash`, which ends a stub child without a result, as a Claude child whose output stream fails, so the parent's `subagent` call fails with a `stream` `SessionOperationError`.
- f01e5f2: Salvage commits and salvage rebases are authored and committed by the attempt's `commitAuthor`, the GitHub App's bot account, on every worker kind. Before, they used `usine <usine@basaltbytes.dev>`, which no GitHub account owns. The executor's git commands on a checkout now set the same `GIT_AUTHOR_*` and `GIT_COMMITTER_*` variables as the attempt's children.
  
  `Executor.recover` takes a third argument, `commitAuthor`: an effect that returns the salvage commit's author. It runs only before a salvage, so removing the checkout of a succeeded or `read` attempt doesn't read it, and its failure leaves the checkout for a later reconciliation. The orchestrator passes the App's bot account.
- fdbad56: The salvage commit leaves out the `.pnpm-store`, `node_modules`, and `.turbo` directories at any depth, even if the agent staged them, as well as what Git ignores. It also leaves out each file larger than GitHub's 100 MiB limit. Before, `git add --all` staged pnpm's store when pnpm created it in the checkout, which it does when its default store is on another filesystem, as in an SSH worker's container. GitHub then refused the push for its files over 100 MB, so the salvage kept the checkout and pushed nothing (#581). A checkout whose only changes are in those directories now has nothing to salvage. A salvage that leaves out a file over the size limit pushes the rest and records `PartlyPushed`, with a message that names the files and their sizes, so the worktree that has their only copy stays on the worker.
  
  `@usine/core/attempt/salvage` adds `SalvagePartlyPushed` to `AttemptSalvage`, with the salvage `ref`, the pushed `commit`, the worktree's `path`, and a `message` that names the files left out. The engine resumes the run's next attempt from its `ref` and `commit`, as it does from a `Pushed` salvage. The executors keep its worktree, provisioned machine, or Cloudflare sandbox, as they do for a `Retained` one. The run drawer shows the pushed ref and commit, the worktree's path, and the files left out.
- fdbad56: A salvage push that GitHub refuses for a file over its size limit (`GH001`) is now recorded as `Rejected`, and startup recovery doesn't push the same commit again. Before, the salvage recorded it as `Retained`, and every startup pushed the checkout again before the HTTP server listened, about a minute each time, and GitHub refused it each time (#581).
  
  `@usine/core/attempt/salvage` adds `SalvageRejected` to `AttemptSalvage`, with the worktree's `path`, the refused `commit`, and the remote's `message`. `AttemptRecovery` requires `rejected`, the attempt's recorded `SalvageRejected` or `None`, and the engine's salvage candidates fill it from the stored salvage. The executors keep the worktree, the provisioned machine, or the Cloudflare sandbox of a `Rejected` salvage as they do for a `Retained` one. Recovery records the same `Rejected` salvage while the checkout's head is the refused commit, and salvages and pushes again once the checkout changes. A recovery that can't inspect the checkout, or can't commit its changes on top of the refused commit, also records the same `Rejected` salvage instead of `Retained`, so that a later startup doesn't push the refused commit again. The run drawer shows the rejected work's path and GitHub's message.
- 9827419: Share a persistent pnpm store volume across attempt containers on each SSH worker machine. Initialize volume ownership with the image's usine UID before use, refuse a store owned by another UID, and log disk usage at preflight.
- e5d9dcb: Fixes two cases where usine acted as if an attempt's parent task had stopped when it couldn't confirm the stop. The executor salvaged and removed the attempt's worktree under a parent task that could still run, and the run's retry, or the next run of the loop on the item, could start on another slot or worker beside it.
  
  While a stop is unconfirmed, the executor now keeps the worktree without salvage, and the next confirmed stop salvages and removes it. No run of the loop starts an attempt on the item until a reconcile confirms the stop. The run page and the item's stalled entry on **Overview** show **Waiting for attempt \<n\> to stop on \<worker\>**, and the **Needs attention** entry says that no new attempt starts on the item.
  
  `StepExecutor.interrupt` and `Executor.cancel` take a `StopReason` (`cancel`, `failed`, or `startup`, from `@usine/core/attempt`), which the executor logs. `UnconfirmedStop` records the run's loop and item and the reason, `RunDetailView.unconfirmedStop` names the attempt that an open run waits for, and the desk's stall reasons gain `WaitingForStopView`.
- Updated dependencies [1f7b315]
- Updated dependencies [8ea9f5b]
- Updated dependencies [d819599]
- Updated dependencies [2f78d3a]
- Updated dependencies [1514af9]
- Updated dependencies [b3e696a]
- Updated dependencies [4942c44]
- Updated dependencies [113d150]
- Updated dependencies [80f2eb6]
- Updated dependencies [3d54b01]
- Updated dependencies [9be864d]
- Updated dependencies [b2df567]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [9c7ea97]
- Updated dependencies [2fad241]
- Updated dependencies [8425053]
- Updated dependencies [2fad241]
- Updated dependencies [4942c44]
- Updated dependencies [d82c6cd]
- Updated dependencies [266986a]
- Updated dependencies [4c63872]
- Updated dependencies [9077f43]
- Updated dependencies [6388474]
- Updated dependencies [afbac5c]
- Updated dependencies [fdbad56]
- Updated dependencies [fdbad56]
- Updated dependencies [2183c07]
- Updated dependencies [9782e74]
- Updated dependencies [e5d9dcb]
  - @usine/agents@0.5.0
  - @usine/core@0.5.0
  - @usine/durable@0.2.0
  - @usine/gateway@0.2.0
  - @usine/cloudflare@0.1.0

## 0.3.0

### Minor Changes

- 0fc7e8f: An attempt reports when its worker stops responding or a child can't reach its model provider. These reports don't stop or fail the attempt.
  
  Adds the payloads `WorkerUnresponsive`, `WorkerResponsive`, and their union `WorkerNotice` to `@usine/core/attempt/channel`, and the session events `ProviderRetrying` and `ProviderRecovered`, with the `ProviderRetries` count, to `@usine/core/agent/session`. Adds `notify` to `AttemptRuntime` in `@usine/durable/attempt-runtime`, which records a `WorkerNotice` in the transcript, and adds both worker payloads to `TranscriptPayload` in `@usine/orchestrator/operator`.
  
  On SSH and exe.dev workers, the executor probes the worker over a new SSH connection every minute, with `ConnectTimeout=20` and a 45-second limit. The run page shows the reports as yellow lines, and the current activity says what isn't responding and since when.
- d062b4d: Fixes Claude children failing when two attempts start on one worker and share its Claude login. A Claude child whose first turn fails with `Failed to refresh OAuth token: another Claude Code process ...` without spending tokens restarts after 15, 30, then 60 seconds.
  
  Adds `ClaudeLoginLock` and `ChildRequest.worker` to `@usine/agents/runtime`, and exports `claudeLoginLockLayer` from `@usine/executor`. `claudeChildLayer`, `claudeChildBackendLayer`, the local, exe.dev, and SSH executor layers, the `@usine/durable/live` `layer`, and the `@usine/orchestrator` worker compositions require `ClaudeLoginLock`. Provide one `claudeLoginLockLayer` to both the executor and the attempt runtime.
- 0799f4f: The exe.dev worker runs its Pi parent in the orchestrator as a durable task and its Claude Code and Codex children on the VM over SSH, so an exe.dev attempt reattaches after an orchestrator restart instead of failing. A Pi brain is unavailable on exe.dev.
  
  `@usine/executor/exe-dev` requires an `AttemptRuntime` and no longer launches the run host: it removes `ExeDevExecutorOptions.runHost`, `RunHostCommand`, and the `run-host` worker capability, and `ExeDevExecutorOptions.ssh` takes an `SshCommand` from `@usine/agents/child-host`. Preflight runs the `@usine/agents/preflight` checks on the VM over SSH, and the `@usine/orchestrator/exe-dev` `layer` requires an `AttemptRuntime`.
- 31137ed: The executor opens and maintains its own SSH forward to each gateway's admin API (#249). In `@usine/config/factory`, `gateway.destination` and `gateway.admin_port` replace the admin API URL.
  
  `@usine/core/worker` adds `GatewayAdminPort`, `SshWorkerGateway` in `@usine/executor/ssh` takes `destination` and `adminPort` instead of `adminUrl`, and `sshWorkerAddressesOf(config)` in `@usine/orchestrator/ssh` passes both to the executor. The executor restarts a closed forward with a backoff from one second to one minute, sends a failed admin request once more through a reopened forward, and checks at preflight that the forward opens.
- af28e0e: An attempt that fails or is canceled records the comments and reviews it posted on its run's item, and the task page lists them for every ended attempt.
  
  Adds `Attempt.comments` and `AttemptChannel.Sink.comments` to `@usine/core`, `harvestPostedComments` to `@usine/core/step/harvest`, and `RunStore.recordComments` with a `comments_json` column in `usine_attempts` to `@usine/engine`. `TaskView.comments` in `@usine/orchestrator` includes these comments, newest first.
- 7db1cae: Fixes an orchestrator restart running the agent again when the attempt's parent had finished but the engine hadn't recorded the outcome. The engine finishes the open attempt with its stored result or failure, and fails it as interrupted only if nothing was stored.
  
  Adds `AttemptRuntime.finished`, `AttemptRuntime.recordResult`, `Executor.outcome`, and `StepExecutor.outcome`, and `Executor.isLive` is true for an attempt whose parent succeeded before its checkout was harvested. In `@usine/durable/testing`, a `StubStorage` task's `state` is a tagged value: `live`, `finished` with `report` and `result`, or `canceled`.
- 66f6b0b: Adds `GET /v1/providers` to the gateway admin API. It returns an `LlmProviderList` (`@usine/gateway/admin`) of the LLM providers the gateway has a credential for, with the credential kind, `api-key` or `subscription`, but never the credential; `@usine/core/worker` adds `GatewayCredentialKind`.
  
  `ChildSession` records `gatewayCredential`, `brainPool(brain, gatewayCredential)` takes it, and the new `sessionPool(session)` reads a recorded session's pool, so a Claude Code child whose gateway used an API key counts in `apiKeys` and is priced at the model's API rate. `AttemptRequest` (`@usine/durable/attempt-runtime`) requires `gatewayCredential`.
  
  At preflight, the SSH executor reads the gateway's Anthropic credential kind for a worker whose `llmProviders` lists `anthropic`. A gateway without an Anthropic credential fails preflight with a `gateway` capability error, and a gateway too old to respond keeps the Claude plan pool with a warning.
- eedf20c: Behind a gateway, Codex, and Claude Code if the gateway has no Anthropic credential, use the operator's login on the worker machine and reach their provider through the gateway's forward proxy (ADR 0027, amendment of 2026-10-15).
  
  Preflight on an SSH worker behind a gateway accepts these brains if the machine reaches each login host through the forward proxy: `api.anthropic.com` and `platform.claude.com` for Claude Code, `chatgpt.com` and `auth.openai.com` for Codex. A refused host fails preflight with a `gateway` capability error that names the host to add to the egress allowlist, and `SshExecutorOptions.harnessReadiness` replaces only the login and binary checks.
- b49ed35: `harvestFacts` records the comments and reviews that the attempt's bot login posted on its run's item since the worker prepared the checkout, as `Comment` facts. An attempt whose parent's last turn answered the operator succeeds if it posted a comment or review on the item, instead of failing with `AgentFailure`.
  
  Adds `BotLogin` to `@usine/core/worker`, `Comment.kind` (`CommentKind`) to `@usine/core/step/result`, `RunSpec.preparedAt` and `RunSpec.botLogin` to `@usine/core/attempt/channel`, and `CheckoutRequest.botLogin` to `@usine/executor`. `stepExecutorLayer` and the local, SSH, and exe.dev engine compositions require `GitHubApp`.
- 91e2b70: A loop file can set `permissions: read` to give its attempts a GitHub token that can't push (ADR 0011, amendment of 2026-10-19). The default, `write`, keeps the current token, and a `read` token keeps `pull_requests: write` and `issues: write`, so review loops still post.
  
  Adds `LoopPermissions` to `@usine/core/loop`, `LoopFile.permissions` to `@usine/config/loop`, and a permission level to `GitHubApp.workerToken`, `CheckoutRequest`, `CredentialProvider.issue`, and the engine's run records; a migration adds `permissions` to `usine_trigger_events`, with `write` for existing events. An exe.dev worker refuses `read` attempts with a `credentials` `WorkerCapabilityError`, a `read` checkout gets a pre-push hook that explains the refusal, and a failed `read` attempt is removed without salvage.
- 01306e6: `harvestFacts` and `harvestPostedComments` leave out a comment or review that could belong to another attempt: one posted while another attempt of the same agent was open on the item, one posted after the attempt's window ended, or one created before the checkout was prepared and edited since. The harvest summary counts these as `ambiguous`, `outside`, and `edited`.
  
  `@usine/core/attempt` exports `AttemptWindow`, `windowOf`, `windowHolds`, `windowsOverlap`, and `AttemptWindows`. The harvest functions take `windows`, an `AttemptWindowsRead`, and `harvestFacts` fails with a `HarvestError` at the new `windows` stage if the read fails; `AttemptChannel.Sink` and `RecoverySink` add `windows`, which the engine reads with `RunStore.attemptWindows`.
- 99164fa: The local worker runs its Pi parent in the orchestrator as a durable task, and a live attempt reattaches after an orchestrator restart instead of failing.
  
  `@usine/executor/local` requires an `AttemptRuntime`, drops `LocalExecutorOptions.runHost`, probes harnesses with `@usine/agents/preflight` (override with `harnessReadiness`), and passes the parent task only the attempt's allowlisted environment. Adds `Executor.isLive`, `CheckoutRequest.reattach`, `StepExecutor.isLive`, `StepExecution.reattach`, `AttemptRecovery.open`, and `@usine/core/step/harvest`; `RunStore.beginAttempt` takes the run's live attempt id and can reattach it without spending a retry. The orchestrator's local `layer` requires the `AttemptRuntime`, and `runtimeLayer` provides `@usine/durable/live` on the instance directory.
- b601259: After an orchestrator restart, a reattached attempt's runaway guard resumes from its recorded totals instead of starting over, and sends each 80% warning at most once per attempt. If the guard can't read the transcript or unsupervised time, it cancels the parent task, records the salvage, and fails the attempt with an `InfraFailure`.
  
  Adds `AttemptChannel.Sink.transcript` to `@usine/core`, which the engine reads from the run tables, and `AttemptRuntime.recordUnsupervised`, `AttemptRuntime.unsupervised`, `AttemptRuntime.attached`, and `StubStorage.unsupervised` to `@usine/durable`. A wall-clock guard records its unsupervised time every 30 seconds, so a crash loses at most 30 seconds, and the wall clock starts once the launch registers the attempt's session.
- 466e711: When an attempt ends without success, the executor commits uncommitted changes, pushes HEAD to `usine/salvage/<run>/<attempt>`, shows the ref in the run drawer, and checks it out for the next retry.
  
  `max_attempt_minutes` and `max_attempt_tokens` have no default: an absent setting leaves that half of the runaway guard off, and an armed limit steers the parent once at 80% before tripping. Consumed tokens count output plus uncached input for Codex, Claude, and Pi. The attempt channel protocol is version 7, and stored protocol-v6 transcripts stay readable.
  
  Startup reconciles retained and crashed attempts before workflow recovery, work is retained if salvage inspection or a snapshot fails, and local credentials and exe.dev grants renew throughout an attempt.
- 7b157ff: Runs attempts on SSH workers behind a gateway, with no GitHub token on the worker machine (ADR 0027).
  
  In `@usine/config/factory`, an `ssh` worker takes an optional `gateway` with `domain`, `destination`, `admin_port` (default 7070), `admin_token_env` (the environment variable that contains the admin token, which never goes in the file), and `llm_providers` (`[anthropic]` if the gateway has the Anthropic credential). `@usine/core/worker` adds `GatewayDomain` and `GatewayLlmProvider`, and `@usine/gateway/admin` exports `AttachmentId`, `InstallationCredential`, `CallerToken`, and `GATEWAY_TOKEN_HEADER`.
  
  The SSH executor attaches each attempt's token to the gateway instead of writing it on the machine, clones from `http://git.<domain>/`, and sends the caller token only through SSH `SendEnv`. Preflight checks the admin API, that sshd accepts the `SendEnv` variables, and access to `git.<domain>`, and reports a gap as a `WorkerCapabilityError` with the new `gateway` capability; it refuses a Codex brain, and a Claude brain unless the gateway has the Anthropic credential.
  
  The SSH layer requires an `HttpClient`, `RemoteAccess` adds `shell`, `RemoteWorker.repositoryUrl` takes the machine, and `sshWorkerAddressesOf(config)` fails at startup with the variable's name if an admin token variable is unset.
- 7882203: Adds an `ssh` worker kind for any Linux machine that the orchestrator connects to over SSH (ADR 0026). In `usine.yaml`, an `ssh` worker takes `destination` (`user@host` or an SSH configuration alias), optional `identity_file` and `port`, and `root`, the directory for `workers/<name>` on the machine.
  
  `WORKER_KINDS` in `@usine/core/worker` adds `"ssh"` with the `SshDestination`, `SshPort`, `SshIdentityFile`, and `WorkerRoot` schemas, `Worker` in `@usine/config/factory` is a union of `LocalWorker`, `ExeDevWorker`, and `SshWorker`, and `@usine/executor/ssh` is a new adapter. Each attempt's token is written next to the worker's checkouts with mode 600 and removed when the attempt ends; all attempts on a worker run as one SSH user and can read each other's tokens (#231).
  
  `@usine/orchestrator/ssh` composes the engine with the SSH executor and exports `sshWorkersOf(config)`. `runtimeLayer` and `operatorObservationLayer` move from `@usine/orchestrator/local` to `@usine/orchestrator/runtime`, and `runtimeLayer(instanceDirectory, instance)` no longer takes local executor options and selects the SSH executor when every worker is `ssh`. The exe.dev adapter's span and log names change to `RemoteExecutor.*` and "remote".
- 7853f53: The SSH layer adds `SshWorkers`: `addWorker` and `removeWorker` change workers at runtime, opening a gateway's admin forward with its first worker and closing it with its last.

### Patch Changes

- b36ffc7: Canceling an attempt during preparation or process startup releases its resources and prevents the launch.
- ca2e7a5: Adds `CredentialUnavailableError.reason`: `refused` (final) or `unreachable` (retryable).
- b928d0d: Adds TSDoc to every field of the `@usine/executor` schema classes and worker options, and to `CredentialProvider.issue` and `Executor.kind`.
- 425e240: A gateway admin request that gets no answer through an open forward fails with `the admin API through <gateway> has not answered since <time>: no answer (TransportError)`, and the retry warning includes `unansweredSince`. The next answered request clears the time.
- 23e8f15: Startup reconciliation lists local worker checkouts once instead of checking each attempt, caches a listing failure until restart without blocking other workers, and still records salvage before it removes a checkout.
- 990612d: An operator message to the Pi parent places a hold, as on a child (ADR 0018, amendment of 2026-10-19). After the parent answers, it waits for another message or **Release parent** instead of ending the attempt; a steer places no hold, and a message to a parent that waits on a child is queued until the child returns.
  
  Adds `InterventionState.queued` to `@usine/core/attempt/channel`, with a second receipt that reports delivery or `InterventionRejected`, and `AttemptReport.answeredOperator` and `harvestedResult` to `@usine/durable/attempt-runtime`. An attempt whose parent ended on its answer to the operator, with no commit, pull request, or comment, fails with `AgentFailure`, and the runaway guard's wall-clock ceiling pauses while the parent is held.
- 5870baf: Rewrites error messages, API errors, CLI output, and web UI text in the Google developer documentation style. Messages name the problem and the fix, use lowercase common nouns, and quote names from configuration, such as `worker "eu-one"`. The startup line in setup mode is now `usine is running in setup mode at …`.
- 2729e91: Startup reconciles the leftover checkout of a succeeded attempt: both executors remove it without salvage or a credential. `RunStore.salvageCandidates` lists every attempt with a `succeeded` flag on `AttemptRecovery`, and the exe.dev executor lists each worker's leftover checkouts once per start.
- 81c048b: `Executor.recover` stops a live parent task and reconciles the checkout of an open attempt that no run reattaches, instead of leaving it. If the parent task can't be confirmed stopped, `recover` and `cancel` fail with a `cancel` `ExecutorOperationError` and leave the checkout in place.
- c604a43: At startup, the engine records the comments that an open attempt posted on its run's item if its parent task failed before the orchestrator stopped. `@usine/core/attempt/salvage` exports `RecoverySink`, which `Executor.recover` and `StepExecutor.recover` take instead of the salvage callback, with a `comments` recorder.
- 42780b5: A retried attempt starts from the run's current revision, the default branch tip for an issue run, and rebases the previous attempt's salvage onto it. A salvage with no changes is dropped, and one that doesn't rebase cleanly stays on its branch and appears in the new `RunSpec.conflictingSalvage` and `Started.conflictingSalvage`, which the prompt and transcript mention.
- e5d9483: Rewords TSDoc for `Executor.isLive` and `Executor.outcome`.
- ff148e0: Retries a failed exe.dev credential grant renewal every minute until it succeeds, and sizes the grant window independently of `max_attempt_minutes`. The run drawer shows the last salvage failure of a retained worktree, which every startup retries; the recorded failure includes git's stderr and names a stalled push instead of a bare `TimeoutError`.
- 6714868: Repeated cancellation keeps an attempt's typed failure, and concurrent cancels wait for checkout and credential cleanup. After a run ends, operator input is rejected.
- d933ab6: Each package writes its `tsc -b` build info under `dist/`, so removing `dist` also removes the incremental state. The build info isn't published.
- d3942c0: An attempt that starts while its worker is silent gets `WorkerUnresponsive` at once, not at the next unanswered probe.
- fcd3671: An attempt that joins a silent worker's liveness watch gets `WorkerUnresponsive` at the next unanswered probe, and gets `WorkerResponsive` only after a `WorkerUnresponsive`.
- 425e240: The SSH and exe.dev executors probe each worker once a minute while any attempt runs on it, instead of once a minute per attempt. The notices go to the transcript of every attempt on the worker.
- d98bef0: Worker preflight checks the machine's memory against `max_concurrent_attempts`, and `Executor.preflight` takes `maxConcurrentAttempts` as a third argument. Preflight fails with the new `memory` capability below 1.5 GiB per concurrent attempt, or with no swap and more than one concurrent attempt, and warns below 3 GiB per concurrent attempt.
- Updated dependencies [0fc7e8f]
- Updated dependencies [794a1cf]
- Updated dependencies [3ed742f]
- Updated dependencies [0275eff]
- Updated dependencies [6672585]
- Updated dependencies [425e240]
- Updated dependencies [8292038]
- Updated dependencies [acef6eb]
- Updated dependencies [a3a230c]
- Updated dependencies [d062b4d]
- Updated dependencies [af28e0e]
- Updated dependencies [7a6d96f]
- Updated dependencies [759db71]
- Updated dependencies [caf041d]
- Updated dependencies [8292038]
- Updated dependencies [0799f4f]
- Updated dependencies [14c2d3c]
- Updated dependencies [d3942c0]
- Updated dependencies [31137ed]
- Updated dependencies [af28e0e]
- Updated dependencies [7db1cae]
- Updated dependencies [a3a230c]
- Updated dependencies [a3a230c]
- Updated dependencies [a3a230c]
- Updated dependencies [425e240]
- Updated dependencies [66f6b0b]
- Updated dependencies [6eb66ff]
- Updated dependencies [be90a08]
- Updated dependencies [a55d12d]
- Updated dependencies [b49ed35]
- Updated dependencies [91e2b70]
- Updated dependencies [990612d]
- Updated dependencies [8e2da2d]
- Updated dependencies [01306e6]
- Updated dependencies [5519ca3]
- Updated dependencies [9b78093]
- Updated dependencies [458033e]
- Updated dependencies [e518906]
- Updated dependencies [7078fa8]
- Updated dependencies [7078fa8]
- Updated dependencies [4d4c6bd]
- Updated dependencies [5870baf]
- Updated dependencies [fba2a72]
- Updated dependencies [71c8b48]
- Updated dependencies [99164fa]
- Updated dependencies [b601259]
- Updated dependencies [2729e91]
- Updated dependencies [07a4145]
- Updated dependencies [ebfb373]
- Updated dependencies [a999ca0]
- Updated dependencies [0799f4f]
- Updated dependencies [42720dd]
- Updated dependencies [c604a43]
- Updated dependencies [42780b5]
- Updated dependencies [e5d9483]
- Updated dependencies [cba7d35]
- Updated dependencies [36788c2]
- Updated dependencies [6764fa7]
- Updated dependencies [466e711]
- Updated dependencies [455652c]
- Updated dependencies [7b157ff]
- Updated dependencies [7882203]
- Updated dependencies [761099a]
- Updated dependencies [d933ab6]
- Updated dependencies [a3a230c]
- Updated dependencies [10ab5af]
  - @usine/core@0.4.0
  - @usine/agents@0.4.0
  - @usine/durable@0.1.0
  - @usine/gateway@0.1.0

## 0.2.1

### Patch Changes

- 5828a95: Persists Claude and Codex child sessions, and the run drawer shows copyable resume commands. Protocol v6 needs the orchestrator and run host upgraded together; v3 to v5 transcripts stay readable.
- 8b9d544: Adds operator takeover, session pause and resume, and edit-and-retry (protocol v5). A message to a child holds its result until release, holds pause the elapsed-time limit, and v3 and v4 transcripts stay readable.
- Updated dependencies [5828a95]
- Updated dependencies [8b9d544]
  - @usine/core@0.3.0

## 0.2.0

### Minor Changes

- 3f80f88: Applies `settings.max_children` as a child-session budget per attempt; an excess spawn fails without a retry (protocol v4). v3 transcripts stay readable.
- 333eacd: Adds `settings.parent_effort` in `usine.yaml` and `parent_effort` in agent files for the Pi parent's reasoning effort, which defaults to the child's. A parent model that can't run it fails with `UnsupportedEffortError`.
- 57a374f: Preflight checks harness executables and logins on local and exe.dev workers, and Codex requires codex-cli 0.144.0 with ChatGPT authentication. Capability gaps need operator action; incomplete checks are retried.

### Patch Changes

- 410607d: Ignores non-repository entries when pruning local worker bare caches, and keeps Turborepo's worktree cache out of repository cache storage.
- 7dc019e: Logs the process console to stderr and tolerates stray Effect diagnostics on the attempt channel.
- Updated dependencies [3f80f88]
- Updated dependencies [162b323]
- Updated dependencies [a36f46e]
- Updated dependencies [333eacd]
- Updated dependencies [bd45cf4]
- Updated dependencies [e7adbd8]
- Updated dependencies [57a374f]
  - @usine/core@0.2.0

## 0.1.0

### Minor Changes

- da13037: Runs attempts through an in-process Pi parent with the usine subagents extension and a headless Claude Code child, and streams typed session events over protocol v2.
- 27004c2: Adds the exe.dev worker adapter, with time-boxed GitHub integration grants, cached remote worktrees, capability preflight, and idempotent cleanup.
- fb24c80: Adds Codex app-server and API-key-only Pi children to the subagents extension (protocol v3).
- 6e61cbf: Adds the local worker runtime: scheduling, isolated Git worktrees, per-attempt credentials, durable transcripts, structured results, and cancellation.

### Patch Changes

- 7bd5cdb: Logs and attempt failures include redacted run-host frame diagnostics, without frame content or credentials.
- Updated dependencies [da13037]
- Updated dependencies [16e7212]
- Updated dependencies [a8d8df4]
- Updated dependencies [27004c2]
- Updated dependencies [57d383b]
- Updated dependencies [fb24c80]
- Updated dependencies [ae86c6c]
- Updated dependencies [6e61cbf]
- Updated dependencies [1a9669d]
- Updated dependencies [bc17c21]
- Updated dependencies [3041f9d]
  - @usine/core@0.1.0

## 0.0.1

### Patch Changes

- 781b664: First publish of the nine usine blocks. `@usine/core` contains the event, run, step, and attempt domain model, the run state machine, and the attempt failure kinds.
