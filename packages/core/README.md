# @usine/core

`@usine/core/conversation` defines `AttachedMessage` for member messages with files. Each `Attachment` carries an ID, name, media type, and size in bytes. `StoredAttachment` pairs the reference with its file data. `isAttachedMessage` distinguishes this shape from other JSON bodies.

`@usine/core/factory-event` defines `RunClosed`, `NeedOpened`, and `NeedClosed`. Each factory event has a sequence number, a UTC recording time, and a depth. Use the sequence number to recognize repeated deliveries.

`@usine/core/agent/provider` declares model providers as data. A `ModelProvider` has an `id` (`ModelProviderId`, such as `anthropic`, which names it in a provisioned worker's `api_keys`), a `slot` (`GatewaySlot`, such as `anthropic-messages`, its credential at the gateway, its `llm.<domain>` path prefix, and its name in `llm_providers`), a `label`, its `protocols`, the `credentials` it accepts, and optionally `passThrough`, `upstreamVariable`, and `mark`, the provider's mark in its vendor's colours. A `ProviderProtocol` gives a `WireProtocol`'s `upstream` (`CredentialUpstream`, an `UpstreamBase` that uses HTTPS, or plain HTTP to a loopback host, because the gateway sends the provider's key to it), the `routes` it serves under the slot (`RoutePattern`, such as `/v1/models/{model}`, whose placeholders match one plain segment; a route has no `.` or `..` segment and no two placeholders in one segment without a literal between them), the `KeyHeader` that a static key goes in, which is neither in `HOP_BY_HOP_HEADERS` nor a header that frames the body, and optionally the `methods` (`RouteMethod`) that each route accepts. `serves` matches a path against the routes, and `allows` a method and a path, which the protocol compiles once, in time linear in the path's length. Two protocols of one provider have no routes that can match one path. A provider accepts at most one `ApiKeyCredential` and one `SubscriptionCredential` (`claude` or `chatgpt`, a `SubscriptionLogin`), each read from a `GatewayVariable`. A subscription can add `aliases` for existing routes. Each alias maps a literal path to a path that the provider serves and uses the target's allowed methods. The ChatGPT login on `openai-responses` maps Pi's `/v1/codex/responses` to `/v1/responses`. A provider's `login` is its subscription login, if any; `passes` tells whether a request header reaches its upstreams; and `sharedUpstream` is the upstream that all its protocols have, if they have one. `ModelProviderCatalog` holds providers whose IDs, slots, and subscription logins are all distinct, and that read no credential or upstream variable in common: `find` looks a provider up by slot or ID, `signingIn` by subscription login, `slotFromName` decodes a slot or ID to the slot, and `providerId` validates a catalog provider ID. `selectProvider` returns the provider that a name selects by its slot, ID, or subscription login, given each provider's `ProviderSelectors`, and none for a name that selects several; the server and the CLI resolve an operator's provider name with it. `modelProviders` is the catalog that the gateway serves, with the `anthropic`, `openai`, `google`, and `opencode-go` entries; the harness catalog in `@usine/agents/harness` declares the same entries. `opencodeGo` is the OpenCode Go plan: one slot whose base URL serves `/chat/completions` and `/responses` at the plan's OpenAI upstream with the key in `authorization`, `/messages` at its Anthropic upstream in `x-api-key`, and `/models/{model}:streamGenerateContent` at its Google upstream in `x-goog-api-key`. It passes OpenCode's session headers and the Anthropic version and beta headers, and accepts only an API key.

Domain model for [usine](https://github.com/basaltbytes/usine): event, run, step, and attempt types for every other block, plus shared instance, repo, worker, and agent values.

0.x APIs change without notice. Supply the peer dependency `effect` at the pinned version.

`Harness` is a branded, kebab-case string. It validates ID syntax without fixing the set of harnesses; configuration validates membership through `@usine/agents/harness`.

`SupervisorLimits` in `/worker` defines positive host protection limits: 1 CPU, 1024 MiB memory, 256 PIDs, 64 MiB temporary storage and 512 MiB per conversation by default.

`outcomeLine` in `@usine/core/permission-request` displays the API error message for a failed call. If the response lacks a usable JSON message, it displays the first nonempty line of the stored error.

## Agent tools

The `@usine/core/tool` entry defines `ToolName`, the bare and bounded forms of `ToolEntry`, and the default tool list and budget shared by loop files and `RunSpec`. The `tool` moment identifies agent actions in effect history. A loop cannot select that moment in `effects.on`.

## Subpaths

| Subpath | Exports |
| --- | --- |
| `@usine/core/credential/request` | `credentialRequest` builds a web request with manual redirects. It sets the `CredentialHeader` only when the request and upstream origins match. |
| `@usine/core/changes` | `ChangeBus` publishes committed changes and retains them for replay. A `ScopedChange` with `transcript: true` signals that only the transcript grew. The flag stays out of the public `ChangeTarget`. |
| `@usine/core/activity` | The events of the activity log: `ActivityEvent`, a union on `type` with the `details` of each; `ActivityType`, `ActivityCategory` and `activityCategory`; `ActivitySequence`; `ActivityActor` and `usineActor`; and `isActivityFailure` |
| `@usine/core/event` | `Event`, `EventId`, `DedupKey` |
| `@usine/core/run`, `@usine/core/run/state` | `Run`, `RunId`, `CiFixRun` (the newest CI fix run of a source run, with its state); the run state machine as a tagged union with typestate transitions (`RunState.start`, `RunState.supersede`, and others) |
| `@usine/core/run/submission`, `@usine/core/run/again` | `SubmissionResult`, what recording a trigger match gave, and its members `Claimed`, `Queued`, `Suppressed`, `Ignored` (with `IgnoreReason`), and `CycleBlocked`; `RevokeScope`, which events a revocation removes; `RunAgain` and `RunAgainResult`. `@usine/engine/engine` re-exports them. |
| `@usine/core/project` | `ProjectId`; the board lane vocabulary (`LaneName`, `LaneItemState`, `LaneSource` with `LabelLaneSource` and `StateLaneSource`, `Lane`, `Lanes`, `SettledItemState`, `isSettledItemState`); and `Project`, a named group of repositories with its lanes, declared labels, and release branches |
| `@usine/core/configuration` | `ConfigurationEntityKind`, `ConfigurationEntityId`, `ConfigurationEntityKey`, `ConfigurationRevisionNumber`; `InstancePath`, `FileStage`, `ConfigProblem`, and `ConfigFileError`, a configuration diagnostic for one file or entity; `WebPages` |
| `@usine/core/trigger` | `Cron` and `TimeZone`, the settings of a schedule trigger |
| `@usine/core/attention` | `AttentionKey` and `AttentionRevision`: the exact content of an attention entry that an operator dismisses |
| `@usine/core/step`, `@usine/core/step/result` | `Step`, `StepName`; `StepResult` and its facts (`Commit`, `PullRequest`, `Comment`) |
| `@usine/core/step/harvest` | `harvestFacts`, `harvestPostedComments`, `Harvest`, `HarvestError`, `HarvestSpec`, `AttemptWindowsRead`: the commits and pull requests in an attempt's finished checkout, and the comments and reviews it posted on its item, read with the caller's `git`/`gh` runner |
| `@usine/core/attempt` | `Attempt`, `FailureResolution` (the time and operator of a failure resolution), `AttemptId`, `AttemptNumber`, `AttemptTask`, `TranscriptSequence` (the global append order of the stored transcript), `MemoryKilledProcess` (a kernel task name and host PID), `OutOfMemoryKills` (the processes the kernel killed in an attempt's containers for memory), `ContainerOutOfMemoryKills` (those of one container, by `ContainerId`), `totalOutOfMemoryKills`, `describeOutOfMemoryKills`, `shouldAutoRetry`, `MAX_AUTO_ATTEMPTS`, `ProviderRetry`, `pendingProviderRetry`, `CapacityGroup`, `capacityGroupOf`, `capacityGroupKey`, `capacityRefusals`, and `AttemptWindow`, `windowOf`, `windowHolds`, `windowsOverlap`, `AttemptWindows`, `attemptWindowsOf`, `emptyAttemptWindows` |
| `@usine/core/attempt/outcome` | `AttemptSucceeded`, `AttemptFailed`, `AttemptCanceled`, `AttemptAwaitingCi`, `AttemptHandedOff`, `AttemptOutcome` |
| `@usine/core/attempt/failure` | `GitHubPushFailure`, `InfraFailure`, `DefectFailure`, `ProviderCapacityFailure`, `AgentFailure`, `ConfigurationFailure`, `MissingLabelsFailure`, `RunawayFailure`, `ChildSessionBudgetFailure`, `AttemptFailure`, `isAutoRetryableFailure`, `isBranchUnpushed`, `isCutBeforeAgentStarted` |
| `@usine/core/attempt/salvage` | `SalvageRef`, `salvageRefFor`, `SalvagePushed`, `SalvagePartlyPushed` (pushed work whose checkout keeps the files that the push left out), `SalvageRetained`, `SalvageRejected` (a push that the remote refused for good), `AttemptSalvage`, `AttemptRecovery` (its `rejected` is the recorded `SalvageRejected`, whose commit recovery doesn't push again), `RecoveredLeftovers` (`gone` when recovery finds neither the attempt's checkout nor a machine created for the attempt), `RecoverySink` (its `windows` reads the windows a recovered attempt's harvest needs) |
| `@usine/core/attempt/start` | Why an attempt started: `StartedByEvent`, `StartedByRetry`, `StartedByEditAndRetry` (with the operator login), `StartedByInfraRetry`, `StartedByProviderRetry`, `StartedAfterRestart`, `AttemptStart`, `OperatorRetryStart` |
| `@usine/core/attempt/channel` | `RunSpec`, versioned envelopes, the `Sink` (stores envelopes, records the salvage, comments, and out-of-memory kills, reads the `transcript` and the harvest's `windows`), and the `admit` reducer. Import as a namespace (`AttemptChannel.Started`). |
| `@usine/core/agent`, `/agent/brain`, `/agent/session` | `Agent`, `AgentName`, `AgentPersona`, `githubSignature` (the last line of an agent's GitHub comments); `HarnessPresentation` (the harness metadata that clients show) with `ResumeCommand`, `SupervisorPlacementKind`, `SupervisorTools`; `BrainSpec`, `ModelId`, `Harness`, `Effort` (text of 1 to 64 characters that the harness interprets); `AgentSessionId`, session descriptors, `AgentSessionEvent`, `BackgroundWork` and `BackgroundWorkUpdated` (a snapshot of a session's background work: a list, an empty list, or not reported), `OperatorMessageId`, `usedUpUntil` (when used-up rate-limit windows reset), `ChildSessionBudget`, `ChildSessionCount` |
| `@usine/core/agent/capability` | `HarnessCapability`, `HarnessReady` with the `HarnessModels` that the same harness offers from one provider, `HarnessUnavailableError`, and the credential-free `HarnessReadiness` preflight response |
| `@usine/core/agent/mark` | `BrandMark` (a vendor's mark: a drawing for light backgrounds, and the vendor's drawing for dark backgrounds, `"light"`, or `"light-on-tile"`), `MarkDrawing`, `MarkPath`, `MarkPathData` (SVG path data that can't carry markup), `MarkLinearGradient`, `MarkGradientStop`, and `MarkColor` |
| `@usine/core/agent/pool` | `BillingPool`, `PoolDescriptor`, `PoolBilling`, `PlanWindows`, the `BillingPools` service, and `declaredPool` |
| `@usine/core/agent/provider` | `ModelProvider`, `ModelProviderCatalog`, and their parts, `modelProviders`, the catalog of the `anthropic`, `openai`, `google`, and `opencode-go` providers; and `ProviderConnection`, a provider that a destination lists with the state of its credential there, and the `AcceptedCredentials` it accepts |
| `@usine/core/computer` | A member's computer and where turns run: `ComputerId` (unique only within its member), `ComputerName`; `HarnessReport`, `OfferedModel`, and `SignInLabel` (the kind of account, never its name), what a computer reports about a harness; `Place`, the union of `InstancePlace` and `ComputerPlace`, and `instancePlace`; and `RanOn`, where a turn ran and with whose sign-in |
| `@usine/core/repository` | `RepositoryName`, `RepositoryRevision`, `CommitSha`, `RegistryTag`, `safeSegment`, `splitRepositoryName`, `canonicalRepositoryName`, `uniqueRepositoryNames` |
| `@usine/core/label` | `GitHubLabelName`, `GitHubLabelColor`, `DeclaredLabel` and `DeclaredLabels` (the labels a project creates), `canonicalLabelName`, `uniqueLabelNames`; `RepositoryLabel` with `RepositoryLabelName` and `RepositoryLabelColor`, a label as a repository reports it |
| `@usine/core/files` | `FileChanges` with `ChangedFile` and `FilePatch`: the changed files of a commit range; `FileChangesPage`, one page of them with the `total` and the `nextOffset`; `PullRequestFilesQuery` and `CommitRangeFilesQuery`, the two selections of files |
| `@usine/core/checks` | `nonBlankString`, a string schema that rejects text without a non-whitespace character with a given message |
| `@usine/core/pull-request` | `ReviewState`, the state of a submitted pull request review |
| `@usine/core/worker`, `/item`, `/loop`, `/instance` | `WorkerName`, `WorkerKind`, `GatewayCredentialKind`, `ContainerId`; `ItemKey`, `sourceItemKey`, `ItemRef`, `PullRequestNumber`; `LoopName`, `ApprovalRequirement`, `LoopFileName`, `PromptTemplate`, `PriorityValue`, `LoopPriority`, `LoopApproval`; `InstanceDirectory`, `InstanceId` |
| `@usine/core/cycle-budget` | `CycleRefund`, `CycleLimit`, `CycleGeneration`, `CycleCount`, `LoopCycleCount`, `CycleBudgetBlock`, `CycleBudgetAsk` |
| `@usine/core/merge` | `MergeMethod`, `BranchPattern` and `matchesBranchPattern` (`*` matches any characters except `/`, `**` any characters), and the `MergeRefusal` union of the reasons usine refuses a pull request merge, whose sentences are in the catalog of `@usine/api/messages` |
| `@usine/core/message` | `MessageCode` and `Message`: a text that usine writes for a person, as a code, its data, and a default English sentence |
| `@usine/core/can` | `Can`, whether one action on an object is allowed now for the member who read it, with the `Message` that says why when it is refused; `allowed`, `refused`, and `refusal` |
| `@usine/core/display` | The blocks that every client draws without knowing the kind: `Notice` (a code, data, a `NoticeSeverity`, a plain-text title, a Markdown sentence, and its `Action`s); `Action`, either an `OpenAction` that opens a URL or an `OperationAction` that calls an operation with its `parameters` and `repository`, asks first when `confirm` is set, and carries the `Can` of the member who read it; `Field`, one input of a form, whose `FieldInput` is a closed set (text, a secret that says only whether a value is set, a number, a toggle, a choice of `FieldOption`s, a list, or a CEL expression that the form's stream completes); and `Entry`, one line of what happened, `done` or `failed`, with an optional summary and link |
| `@usine/core/github-identity` | `GitHubIdentityKind`, and `FIX_GITHUB_ACCESS_GUIDE`, the docs guide whose sections fix each GitHub access problem |
| `@usine/core/retry` | `retryTransient`: at most two retries, about 1 and 3 seconds apart with jitter, of the failures that a predicate accepts. Given a refinement, `onRetry` receives the failure narrowed to the refined type. GitHub polling reads and harvest reads share it. |
| `@usine/core/plugin` | `PluginName`, `StreamName` (`github.issue`, or the bare `schedule`), `HostServiceName`; `SettingField`, `StreamCondition`, `StreamSubject`, and `LoopKey`, the parts of a stream's descriptor that a client reads; `SourceFailure`, a plugin's current failure as a need shows it, with its `RepairAction` buttons (`Open`) and its `SourceFailureCause` (`Failure`, another failure of the same plugin, or `Refusal`, a refused request). `@usine/plugin` re-exports them. |
| `@usine/core/factory-event` | `FactoryEventKind`, the kind of a factory event that a plugin receives. No kind exists yet, so it decodes nothing. |
| `@usine/core/expression` | `Source`, the text of a CEL expression, and `Environment` with its parts (`ObjectType`, `ObjectField`, `Variable`, `TypeReference`): the types and root variables an expression is checked against. `@usine/expression` checks and evaluates expressions and re-exports them. |
| `@usine/core/message` | The message catalog format: `MessageCode` (`<namespace>.<name>`), `MessageTemplate` (an ICU MessageFormat pattern with plain, `plural`, and `select` arguments only), and `MessageEntry` (a code, the schema of its data, a template, and an optional title). `checkEntry` refuses an entry whose template or title doesn't parse, or names a key that its data doesn't declare as a required string, integer, or boolean (`MessageEntryError`). `checkEntry` also refuses a `{x, date}`, `number`, `time`, or `selectordinal` argument, and an argument whose data is an object. `renderMessage` builds the sentence and the title from an entry and its data in English with `intl-messageformat`, and backslash-escapes Markdown in the string arguments that the sentence shows, not in a `select`'s value nor in the title (`MessageRenderError`); `renderMessageResult` does the same without an effect. `plainText` removes those escapes for a place that shows plain text. `messageNamespaces(entries)` returns the first segments of the entries' codes: `@usine/api/messages` computes the core's namespaces with it, since the core's catalog lives there. |

Branded schemas are exported under their brand name, as a value and a type. `PullRequest` and `Comment` facts use `URL` values in memory and strings in JSON, so step results round-trip through the channel and durable storage.

Parent and child sessions record the resolved `pool` at launch. API-key sessions can also record an `endpoint` provider name. Both keys are optional in serialized records, so older transcripts remain readable. `sessionPool` reads the recorded pool and applies the historical harness and model rule only when it is absent.

`Started.parentModel` is `None` for every new attempt. A `Started` that an earlier version stored for an attempt with a Pi parent session has that parent's model. A stored `Started` without the key decodes as `None`.

`AnswerWaiting` records when a session began waiting for background work. `AnswerWaitEnded` clears a wait that ends without a returned answer. `ReturnAnswer` asks the session to finish the wait as if the configured limit had passed.

`SessionStarted.prompt` records the exact initial prompt sent to a child. It is `None` for parents and older transcripts. `SessionStarted.serverRestarted` is true when the session continues after a restart of the server that stopped its earlier process.

## Runs

`@usine/core/loop` defines `ItemMode`. Exclusive loops can change the branch. Shared loops can run together on an item and leave its branch unchanged.

Each source builds its own opaque `ItemKey`. An `ItemRef` carries the source, stream, label, and optional URL for display. `reportedIssues` reads issue markers outside fenced code blocks. Harvesting verifies the named issues against the work repository, account, and attempt windows before recording any `Issue` facts.

The run state machine is `pending → waiting → queued → running → succeeded / failed / canceled`, plus `running → awaiting CI → succeeded / handed off / failed / canceled` for CI waits and `failed → running` on operator retry. `RunState.operatorActions(state)` returns which of approval, retry, failure resolution, cancel, and run again apply. Command handlers share these typed transitions.

- Run again opens a new run for the item state of a succeeded or canceled run. `RunAgain` (`/run/again`) records the original run and who asked.
- Failure resolution applies only in the failed state; operator views also hide it once the latest failed attempt is resolved.

An item-level `CycleBudgetAsk`, which can exist before another run opens, records the exhausted loop, its limit, and each participating loop's charged admissions, charged completions, and refunded runs. A `CycleRefund` identifies the outcome, the base commit and failing checks, or the base commit that a run merged when it only merged the base branch. Its `blocks` record the latest refused event per loop. `recordBlock` preserves repeated sightings, and `blockedLoop` identifies the most recently changed block. Older asks decode with empty `blocks` and use the exhausted loop as `blockedLoop`.

## Attempts

Each attempt records its child `BrainSpec`, the Pi parent model of an attempt that an earlier version started with one (none for every new attempt), why it started (`start`, none for attempts from before usine recorded it), when a restart last reattached it (`reattachedAt`), and how many processes the kernel killed in its containers for memory, with the memory limit of the last container that had kills (`outOfMemory`, none if it killed none or the attempt ran without a container). A reattachment runs the attempt in a new container, so `outOfMemory` adds up the kills and concatenates the available `processes` of each container. Kernel task names exclude arguments and can be truncated; older records decode with an empty process list. `RunSpec` is the immutable repo, payload, task, agent context, and child-session budget that the coordinator starts from.

Infrastructure failures (`InfraFailure`) retry automatically up to a cap, and provider capacity refusals (`ProviderCapacityFailure`) retry without one. If a failure while collecting results could cause a retry to open duplicate issues, `InfraFailure` keeps the original cause and the reported issue numbers. Only the operator can retry that attempt. `InfraFailure.agentFinished` marks a failed verification of a finished agent's pull request, which only the operator can retry either, because a new attempt would repeat finished work. The key is absent from every other failure. `InfraFailure.branchUnpushed` marks a session that ended as a success without its branch on origin; `shouldAutoRetry` permits one automatic retry of it in a run, within the cap and unless the attempt reported issues. The schema rejects a failure with both keys. Agent failures wait for the operator. `ConfigurationFailure` records an agent whose harness doesn't offer its model, with the agent, harness, and model; it never retries automatically, because every attempt with the same agent definition fails the same way. `MissingLabelsFailure` records green CI on a wait that lacked a loop's label changes because the operator changed the loop or upgraded usine while the wait was open; the agent did nothing wrong, and the operator applies the labels. Runaway guard failures, exhausted child-session budgets, and `DefectFailure` never retry automatically; `DefectFailure` records a defect caught at a boundary that needs a serializable outcome, with its original cause.

`GitHubPushFailure` records the repository, refused ref, and diagnostic for an HTTP 403 on a push with a single-repository installation token. It does not retry automatically. `SalvageRetained.pushFailure` preserves this failure alongside the retained checkout; older salvage records decode it as `None`.

`Attempt.failureResolution` records when an operator marked its failure resolved and the configured operator login, if any. It stays with that attempt across later retries. Older resolutions without a recorded time have `None`.

## Attempt windows

`Attempt.workerKind` is the kind of the attempt's worker when the attempt started, which decides the GitHub account it writes as; it is none for older records. `AttemptWindow` is when an attempt worked on its run's item: `startedAt` to `endedAt` from its record, with no end while open. `windowOf(attempt)` returns none for an attempt that ended before usine recorded end times. `windowHolds(window, at)` opens a window at its start second, since GitHub records times to the second. `windowsOverlap` says whether GitHub can record a time inside both windows.

Attempts on local and SSH workers all write as the same GitHub App. The harvest keeps a comment only if the bot login wrote it with the agent's signature, after the worker prepared the checkout (creation, or a review's submission), inside the attempt's own window, and in no window of the agent's other overlapping attempts.

For comments and reviews, the harvest reads `own` and `overlapping` from `AttemptWindows` through `AttemptWindowsRead` after GitHub lists the comments, so they include attempts started during the harvest and any end the orchestrator recorded first, as a cancel does before the executor stops. Comments after that end, and attempts started after it, don't count.

For reported issues, `harvestFacts` checks the creation time against `AttemptWindows.run`. It must fall inside an attempt of this run and outside the same agent's attempts on the item in other runs.

## Sessions and usage

Outbound `SessionEvent` envelopes keep parent and first-level child session identity. `ReasoningOutput` stores the full reasoning text supplied by the harness separately from the assistant's `TextOutput` and final answer.

`Steer` and `OperatorMessage` carry an `OperatorMessageId` UUID, assigned by usine when the action is constructed. `@usine/core/agent/session` owns the ID, and the session event `OperatorMessageRead` names the message that a session read. Encoding preserves it across retries and restarts. Legacy actions without an ID receive one when decoded. `HarnessSession.make` takes the harness's conversation ID; the Claude adapter draws a UUID for a new conversation, because Claude Code takes its ID from the caller.

An `InterventionApplied` receipt uses the original input sequence and intervention. Its state's `forwardedTo` is the child ID when a parent steer is forwarded, or `None` for direct delivery and older receipts. `queued` stays true until the receiving session reads the message. Later receipts update the same input's delivery status.

`SessionTokensUpdated` has a session's cumulative `TokenCount` and, as `costUsd`, the `UsdAmount` its harness priced it at: Pi from its model catalog, Claude Code from the Agent SDK. Codex sets no price. Older transcripts decode it to `Option.none()`.

The optional `context` field records the latest request's input tokens (`used`), including cache reads and writes, and the model's full context window (`window`). Both counts describe one request. Older reports and harnesses that lack either count decode to `Option.none()` for this field.

`HarnessSession.modelProvider` records the native provider ID used for Codex continuation, separately from the credential kind and billing pool. Older records decode it as `None`.

`ChildSession.gatewayCredential` is the `GatewayCredentialKind` the gateway in front of the child's worker used for its model requests: none if the child used its harness's login, and in older transcripts. `sessionPool(session)` reads the pool recorded at launch, with historical inference for older sessions; it is the only function in this package that names harnesses and pools.

`BillingPool` is a camelCase ID, such as `apiKeys`. Like `Harness`, it validates ID syntax without fixing the set of pools: harness descriptors in `@usine/agents/harness` declare each pool as a `PoolDescriptor`, with its label, its `PoolBilling` (`plan` for a subscription with usage limits, `metered` for usage billed per token), and its `PlanWindows` (`none`, `together` when each report carries every window, or `separately` when a report carries one window and an omitted window keeps its last reading). `BillingPools` is a required service with the catalog's pools in catalog order, which the server provides for its lifetime and a test provides with the pools it declares. `declaredPool(pools, id)` returns the pool that `pools` declares with that ID. For a pool that `pools` doesn't declare, such as one of a removed harness, it returns an `UndeclaredPool`: labelled with its ID, with `billing` `unknown` because usine can't tell how it was billed, and without plan windows.

`PoolRateLimitsUpdated.login` records the provider-reported `PoolLogin` with a rate-window snapshot. Older events and providers that omit the login decode it as `Option.none()`.

The optional `SessionStarted.harnessSession` (`HarnessSession`) records the harness's `HarnessSessionId` and the worker `cwd`, apart from usine's session identity. Its optional `home` is the directory the harness saved the session in when the attempt set one, Codex's `CODEX_HOME`. Older transcripts decode `harnessSession`, and a `HarnessSession` without `home`, to `Option.none()`.

Envelopes include `PROTOCOL_VERSION` (7), which the transcript store uses to read older envelopes. Version 7 added the previous attempt's pushed salvage to `RunSpec` (`resume`); version 6 added harness session metadata.

`@usine/core/upgrade` defines release versions, upgrade channels and modes, request timing, `UpgradeWait` (an idle upgrade that defers new attempts), and the durable helper outcome shared by configuration and operator surfaces. Rolled-back outcomes include `failureStage`: `install`, `health-check`, or `unknown` for records written before the helper recorded the stage.

`@usine/core/worker` also exports `BoatSnapshotName` and `TailnetAddress`, which validate saved snapshot names and Tailscale IPv4 addresses. It also holds the executor values that views show: `WorkerCapability`, `ExecutorOperation`, `MachineState`, `MachineUnavailableReason`, and `MachineStarts` (accepted provider creations of a worker on one UTC day).

`WorkerUnresponsive.unansweredProbes` records consecutive unanswered probes; older notices decode to 1. `WORKER_UNRESPONSIVE_PROBES` is the shared attention threshold of 3. The executor reports at that threshold so consumers can distinguish persistent outages from the first missed probe.

`ProvisionerTimings` in `/worker` validates provisioner waits and check intervals in seconds, including ordered creation backoff bounds. Defaults are 600 seconds for SSH, 30 to 600 seconds for backoff, and 86400 seconds between machine checks.

`ProviderCapacityFailure` records a temporary model provider refusal. It always permits an automatic retry, and `shouldAutoRetry` leaves such attempts out of the cap on `InfraFailure` retries. `CapacityGroup` is the group that a refusal applies to: an attempt's child harness and model, and the holder of the credential that the harness used. `capacityGroupOf` returns an attempt's group with the caller's `CredentialHolderOf`, and `capacityGroupKey` identifies a group. `capacityRefusals` splits a run's consecutive refusals into the `streak` in the group of the latest one and those `elsewhere`. `CredentialHolder` (`/worker`) is a `WorkerCredentialHolder` for a worker's own login or its provisioner's API key, or a `GatewayCredentialHolder`, by the gateway's `ssh` destination, for a provider credential that a gateway holds for the workers behind it. `awaitsProviderRetry` returns whether a running run's latest attempt ended with a capacity refusal. `pendingProviderRetry` derives the next attempt number, provider message, and earliest start from the refusals of the streak: `capacityBackoff` of their count after the latest one (5, 15, and 30 minutes, then 60), or the latest `resetsAt` they report, the provider's usage-limit reset time, if that is later. `ProviderRetry` describes the next attempt of a run that waits for provider capacity, which is attempt 1 for a run that waits before its first attempt. Its `testedByAnotherRun` is true while another run's attempt tests the capacity group. `StartedByProviderRetry` distinguishes these starts from infrastructure retries.

## Project identities

`ProjectId` from `@usine/core/project` is a lowercase slug of letters, digits, and separating hyphens. Project-owned loops use `project/loop` as their `LoopName`; repository identities remain independent of project membership.

## Member authentication

Authenticated operator actions use `ActingMember` and `requestActor` from `@usine/core/operator`. Operator cancellations record the member login in `OperatorCanceled.by`; older cancellations decode with no actor. The approval channel is `ui`.

`ProvisionerReuse` in `@usine/core/worker` defines a positive attempt limit and a compact maximum machine age (`2h`, for example). The attempt limit includes the first assignment; maximum age is bounded to 24 days.

## Access control

`@usine/core/access` defines role bindings, permission grants, scope checks, and request permissions. `OperatorActor` includes GitHub logins and the reserved `local admin` attribution.

## CI waits

`@usine/core/ci` exports `CiPolicy`, `CiHandoff`, and the CI resolution variants. `CiHandoff` is the CI wait that a run records: the harvested pull request and head, the loop's fix loop and timeout, the label changes to apply when CI passes, and `loopLabels`, which says whether those changes include the loop's (`recorded`), lack them because the loop wasn't configured (`unconfigured`), or come from a wait that an earlier version recorded (`unrecorded`). A CI fix carries the state of the wait it took over, so `missingLabelsOf` names the loop of an earlier run in the fix chain whose changes the wait lacks. `missingLoopLabels` returns that loop and the reason as a `CiMissingLoopLabels`. `CiPassedWithoutLabels` settles green CI on a wait without a loop's changes as a failed run with a `MissingLabelsFailure`. `UnverifiedHandoff` still decodes `HeadMismatch` and `PullRequestNotOpen`, which versions with an agent CI handoff recorded. `CiHandoff.onGreen` holds bound effects and accepts older label mutations. `distinctEffects` deduplicates by effect name and arguments. `AwaitingCi` is an open run state; `AttemptAwaitingCi` records an ended session whose CI outcome is pending. Harvested `PullRequest` facts include the pushed `head`, with `None` for older facts. With `requiresCi`, the fact of the pull request that started the run has a `mergedBase`: the newest base branch head that the pushed head merged, if every commit added since the head in the run’s payload is a merge of a base branch head. Harvesting reads both heads’ commits from GitHub’s comparison with the base branch. A merged commit must be the payload’s `baseRefOid` or a head from the last 100 pushes in GitHub’s activity of the base branch. A failed read leaves `None`. A `HarvestSpec` with `requiresCi` verifies the open pull requests of the checkout's branch against origin: GitHub's `head` filter on the attempt's repository finds them, and the branch must point at the checkout's final commit, even when the pull request API reports an older head. A detached checkout queries branches on origin at its HEAD. An unchanged detached checkout fails with `PullRequestNotFound` unless its revision is the fixed base commit. When only pull request refs match, it reads each pull request whose `refs/pull/<n>/head` is that HEAD and keeps the open ones whose head repository has the attempt's repository ID and whose head on GitHub is that HEAD. A candidate branch or pull request whose read fails is skipped if another candidate has an open pull request. GitHub reads retry failures and invalid output with `retryTransient`.

Each try of the verification has 30 seconds. A try that times out or whose `git` read fails repeats, up to three tries in total, with the backoff of `retryTransient`. The reason of a failed verification is the one of its last try. Within a try, each GitHub read makes up to three calls of its own. If a read fails all three and no other candidate verifies, the verification ends with `GitHubReadFailed` and without another try. A time limit that interrupts these calls starts them again in the next try, so one read can make up to nine calls. Each `git` and GitHub read logs its command, `durationMs`, and outcome at Info, also when the time limit interrupts it.

A verification that fails returns no pull request and sets `Harvest.unverifiedHandoff`, which the executor copies to `StepResult.unverifiedHandoff`:

| Reason | Meaning | `unverifiedHandoffFailure` |
| --- | --- | --- |
| `PullRequestNotFound` | No open pull request heads the branch or detached HEAD. | `AgentFailure` |
| `RepositoryMismatch` | The pull request, or every open one at a detached HEAD, comes from another repository. | `AgentFailure` |
| `BranchNotAtHead` | The branch on origin is missing or at another commit. | `AgentFailure` |
| `GitHubReadFailed` | A GitHub API read failed or returned invalid output on each of its three calls within one try, and no other candidate verified. Keeps the read's error as `cause`. | `InfraFailure` |
| `GitReadFailed` | A `git` read of the checkout or of origin failed or returned invalid output on the last of three tries. | `InfraFailure` |
| `VerificationTimedOut` | The `git` and GitHub reads took longer than 30 seconds on the last of three tries. | `InfraFailure` |

These `InfraFailure`s set `agentFinished`, so the engine doesn't start another attempt for them.

`unpushedBranchFailure` returns the failure of a session whose checkout's branch isn't on origin at all. An executor fails the attempt with it before it releases the checkout, so the work is salvaged. It returns `None` while the checkout is at the head of the pull request that started the run (`startingHead`), because the report's outcome then decides the run.

`describeUnverifiedHandoff` returns the reason as the failure message shows it.

`HandedOff` is a closed, neutral run state with the failed head, reason, fix loop, and fix run ID. `CiHandedOff` settles a CI wait into this state and ends its attempt as `AttemptHandedOff`.

`WorkflowRerun` names a repository and a GitHub Actions `WorkflowRunId`. Set `failedOnly` to repeat failed jobs and their dependents. `CiIncomplete.workflowRunIds` supplies the IDs that the failed run keeps in `incompleteWorkflowRunIds`.

`CiTimedOut` settles a CI wait that remains pending at its deadline as an `InfraFailure`. `CiIncomplete` settles a CI wait whose workflow run didn't run in full, such as a run that failed with no failed job or whose gate job failed because the jobs it needs stayed queued, as an `InfraFailure` for the operator. It also settles a CI wait whose workflow run failed while GitHub still reports the checks as green or pending at the deadline, or whose workflow run is still going at the deadline with a failed or canceled job. `CiIncomplete.canceled` reports that GitHub canceled the workflow runs, and sets `ciCanceled` on the `InfraFailure`. Both keep the recorded wait on the `Failed` state as `unfinishedCi`, and `operatorActions` reports `canApplyCiLabels` for it. `CiFailed` records an `AgentFailure` when failed CI cannot start a fix. `CiPullRequestClosed` settles a CI wait whose pull request was closed without a merge before CI passed: the run is `Canceled` with the cancel reason `PullRequestClosed`, and the attempt ends as `AttemptCanceled`.

Attempt timing and provider-retry helpers accept the metadata they use, so polling summaries can omit prompts and comments.

`ContainerScratchMib` in `@usine/core/worker` validates positive integer capacities for memory-backed container scratch filesystems.

## Schema contracts

Domain records and tagged errors use nominal Schema brands. Construct validated records with their schema’s `make` method, or decode input with `Schema.decodeUnknownEffect`; a structurally matching object does not satisfy the record type.

Run `pnpm --filter @usine/core check` after building dependencies to check TypeScript and Effect diagnostics with the patched compiler.

## Step outputs

`@usine/core/step/output` exports `StepOutput`, `StepOutputRef`, their branded fields, and the output limits. `StepResult.outputs` contains metadata only and defaults to an empty array when reading older results. `StepCompletion` (`/step/result`) contains the result and full output documents for executor transport and durable recovery.

`LoopLabelChange` (`/loop`) is a label change that usine applies to a run's item: `add` and `remove` lists of `GitHubLabelName`, each unique ignoring case and empty by default. `@usine/core/effect` defines the nine moments, loop declarations, bound arguments, and the context of each application. `afterCommit` selects all closing moments and effects without an inverse.

`LoopGreenLabels` (`/loop`) is the label change that a loop declares for a passed CI: `add` and `remove` on the run's item, and `pullRequest`, a `LoopLabelChange` on the pull request whose CI passed, or `None`.

`LoopOutcomes` (`/loop`) maps each `OutcomeName`, kebab-case, to a `LoopOutcome`: its `when` text for the agent and its `add` and `remove` lists. A key that isn't an `OutcomeName` fails decoding at its path. `markedOutcome(report)` returns the name inside the `[usine:outcome <name>]` marker that starts a report, and `outcomeMarker(name)` writes it. `StepResult.outcome` records the outcome that usine applied for a result, and `RunState.Failed.pickableOutcomes` the outcomes that the operator can pick when a report named none that usine could apply; `RunState.pickOutcome` moves such a run to `Succeeded`.

`@usine/core/label` exports `GitHubLabelName`, a trimmed label name of at most 50 characters, `canonicalLabelName`, the case-insensitive comparison key that GitHub uses, and `uniqueLabelNames`, a filter that rejects two names that GitHub treats as the same label. It also holds the label types that a plugin's source reads and reports: `DeclaredLabel` (a label that usine creates in a project's repositories, with its `GitHubLabelColor`), `RepositoryLabel` (a label in a repository's catalog, with its `RepositoryLabelName` and `RepositoryLabelColor`), and `InvalidItemLabelsError` (an item payload whose labels don't decode). `@usine/config/label` and `@usine/github/polling` re-export the types they declared before.

`@usine/core/cursor` exports `CursorKey`, the key of a durable cursor; `@usine/engine/cursor` re-exports it beside `CursorStore`.

SSH machine providers include Hetzner Cloud, Boat, and boxd. The worker schemas define boxd snapshot names, region ids, captured sizes, and egress allowlist entries.

## Supervisor turns on a computer

A `Conversation` and each `Turn` have a `place`. `turnPlace(place, member)` returns the place of a member's turn: a `ComputerPlace` only for the computer's own member, and the instance for everyone else. A follow-up turn keeps the place of the turn that it reports on. A turn whose computer can't take it yet is `Waiting`; `awaitComputer`, `moveToInstance`, and `startTurn` are its transitions, and `isOpen` counts it with the queued and running turns. `HarnessSession.computer` names the computer that saved a session, so a turn in another place opens a new one. `LimitReached` is the `TurnFailure` of a harness's usage limit, with its reset time.

## Supervisor event rules

A configuration entity of kind `rule` identifies a supervisor rule by name. A `MemberPost` from a rule sets `automatic` on its message so the rule's saver sees it as unread too.
