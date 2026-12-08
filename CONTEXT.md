# Usine

usine runs coding agents against GitHub issues and pull requests, using loops that the operator defines.

## Language

In UI copy and documentation, write glossary terms as lowercase common nouns. Capitalize them only in headings and code identifiers. For UI copy, follow the Voice section of `apps/web/DESIGN.md`.

**Loop**:
A named definition within a project of a trigger and the agent run to start for each matched item.

**Instance repo**:
The git repo that contains an instance’s bootstrap files and configuration import and export files.

**Revision**:
A recorded change to the instance configuration, with a number, actor, time, optional message, and each entity’s value before and after the change.

**Registry**:
The list of managed repos in the instance configuration, with optional tags.

**Managed repo**:
A repo that the registry declares and that loops run against.

**Project**:
A named group of managed repos with one board, the loops that run on them, and the labels declared for them.

**Member**:
A GitHub login enrolled in an instance, which can sign in unless a personal identity limits sign-in to its own account. What it can see and do comes from its role bindings.

**Role binding**:
A grant of one role to a member, on the instance or on one project. Instance roles: admin. Project roles: viewer, operator, maintainer.

**GitHub identity**:
The GitHub account that an instance acts as when it polls, writes, and pushes: the instance's GitHub App, or a personal identity.

**Personal identity**:
A GitHub identity that is the operator's own GitHub account, for a local instance without a GitHub App.

**Board**:
The kanban view of a project's tasks, grouped into lanes. Dragging a card changes the labels of the task's current item on GitHub.

**Overview**:
The page at `/` that lists, across all projects, statistics, items that need attention, running attempts, stalled items, recent runs, and worker slots. In code and in the API, it's called the desk (`/api/desk`); its statistics come from `/api/statistics` and `/api/statistics/runs`.

**Task**:
A group of linked issues and pull requests in one project, with their runs.

**Current item**:
The item of a task that the board places in a lane: the item with the newest open run, or else the latest open PR, the latest closed PR, or the originating issue.

**Release pull request**:
A pull request whose head branch matches one of its project's release branch patterns, such as `changeset-release/*`. usine never merges one.

**Lane**:
A board column that maps to one or more GitHub labels or item states.

**Declared label**:
A GitHub label that a project names, with an optional color and description, so that usine creates it in the project's repositories.

**Selector**:
A repo name or tag that limits which repositories in a project a loop applies to. A loop without a selector applies to every repository in its project.

**Trigger**:
The condition that starts a loop: a stream with a selection expression, or a schedule.

**Stream**:
The kind of state that a trigger evaluates: `issue`, `pr`, or `schedule`.

**Tick**:
One scheduled time of a schedule trigger. After downtime, only the latest missed tick fires.

**Payload slice**:
The fields of GitHub's object graph that the engine fetches for an item of a given stream. Selection expressions and prompt templates read from it.

**Event**:
A deduplicated input to the engine: a trigger match, an approval, or a run-again request. The engine derives its dedup key from its content.

**Hint**:
An optional request to fetch a repo or item before the next poll. Hints reduce latency; polling still detects every change.

**Item**:
An issue or pull request in a managed repo.

**Lifecycle**:
The sequence for one event: open a run, try its step as one or more attempts, and close the run.

**Run**:
The work for one event of a loop. Only one run per dedup key can be open. Open states are `pending`, `waiting`, `queued`, `running`, and `awaiting CI`; closed states are `succeeded`, `handed off`, `failed`, and `canceled`.

**Outcome**:
A named successful end of a loop's run, with the label changes that usine applies to the item when the run ends with it. The agent picks one with the outcome marker, or the operator picks one in Needs attention.

**CI wait**:
The interval after an agent session ends during which a run waits for checks on its recorded pull request head.

**Run check run**:
The GitHub check run that usine posts for each run of a pull request loop that sets `check`, on the head in the run's trigger payload. It reports the run's state and whether the loop stored an output for that head.

**Step**:
A named unit of a run with a stored result and step outputs. In v1, each run has one step: the agent action.

**Step output**:
A typed JSON document that an attempt writes in its checkout and the orchestrator stores with the step result.

**Attempt**:
One try of a step on a worker. A retry creates a new attempt in the same run.

**Attempt window**:
The time from an attempt's start to its recorded outcome. The run reader uses it to assign GitHub writes to an attempt.

**Reattach**:
To resume an open attempt after an orchestrator restart from the coordinator's attempt journal.

**Approval**:
An event that lets a run of a gated loop leave the `waiting` state. It records the approving member's login; the web UI is the only approval channel.

**Ask**:
A request for an operator decision, such as an agent's question or blocker or an exhausted cycle budget. The operator answers it in Needs attention.

**Takeover**:
Sending operator messages to a running attempt's session as user turns. A takeover places a hold.

**Hold**:
A session state that stops an idle child from returning its result until the operator releases it.

**Edit-and-retry**:
Retrying a failed run with a changed task text, agent, or both. The change applies to all later attempts.

**Run again**:
An operator event that opens a new run for the item state of a succeeded or canceled run.

**Supersede**:
To cancel an item's open run because a newer event for the item arrived before any attempt started, and open a run for the newer event.

**Revoke**:
To cancel a run with no started attempt because its item no longer matches the trigger.

**Suppression**:
The state in which a loop opens no run for an item's current state, because an attempt ended with a question or blocker. A later different item state, a retry, or resolving the run's failure lifts it.

**Pause**:
A loop flag that stops the loop from opening runs and starting attempts. The orchestrator stores it, not the loop file.

**Orchestrator**:
The headless server that evaluates triggers, schedules attempts, stores state, and serves the UI.

**Worker**:
A machine that runs an attempt's harness children in a checkout: local, an exe.dev VM, or an SSH host. The coordinator always runs in the orchestrator.

**Provisioner**:
The setting of an SSH worker that creates and retires machines at Hetzner Cloud, Boat, or boxd (ADR 0029). A worker with one is a provisioned worker.

**Attempt channel**:
The messages of one attempt: session events from its children and coordinator, and operator input to a session.

**Transcript**:
The stored attempt channel messages of one attempt.

**Background work**:
Work that a session runs independently of its current turn, such as a test suite or a CI watch. A harness reports it as a snapshot in the session events.

**Preflight**:
A check that a worker can run attempts. It fails with typed capability errors and installs nothing; an SSH worker's preflight pulls its attempt image.

**Attempt container**:
The container that runs every command of one attempt on an SSH worker, with only that attempt's checkout and credentials mounted (ADR 0011).

**Gateway**:
A host that gives worker VMs without a public address SSH access, DNS, time, credential injection for GitHub and LLM requests, and an allowlisted forward proxy (ADR 0027).

**Attachment**:
An attempt's installation token, registered on the gateway for one worker and one repo until it expires or is detached.

**Caller token**:
The token that an attempt's children send to the gateway instead of a credential. The gateway accepts it while its attachment is valid.

**Agent**:
A named definition of standing instructions and a brain spec (harness, model, reasoning effort).

**Harness**:
The CLI or SDK that runs an agent session: Claude Code, Codex, OpenCode, or Pi. An agent's brain spec names it.

**Role**:
What a session does for usine, such as the coordinator, the coding agent, or the supervisor. A role states the placements, credential routes, tools, and persistence it needs; admission refuses a harness that lacks one. A member's access comes from a role binding instead.

**Supervisor**:
The role that observes and operates the factory for a member: it reads through the operator tools that the member's token allows, and each operation that changes the factory runs only under a standing grant or after a member answers a permission request. It reads the instance's source, runs at the instance's supervisor placement with the instance's `supervisor` brain, and keeps its conversation between turns.

**Supervisor placement**:
Where supervisor turns run, which of the harness's own tools they keep, and which members can ask: on the orchestrator host, as local attempts run and for instance admins only, on an instance with a local worker; in the supervisor sandbox otherwise. The instance's workers decide it at startup.

**Supervisor sandbox**:
The supervisor placement of an instance without a local worker: a container on the orchestrator host for each turn, with the instance's source read-only, no instance secret, and no network but the instance's model route.

**Conversation**:
A thread of member messages and supervisor answers on the instance or one project, readable by every member who can read that scope. Each message queues a turn that runs with the posting member's access, one turn at a time.

**Permission request**:
A supervisor turn's call of an operator operation that needs more than `read`, stored with its arguments, target, and project, which runs only after a member allows it. A member answers it once: allow once, allow always for the project, or deny.

**Standing grant**:
A member's answer that lets supervisor turns run one operation in one project without a permission request, while the member's own access permits that operation.

**Anchor**:
What a conversation is about, such as a walkthrough passage: a kind and a reference that usine stores without reading, and a key for lookup.

**Usine tool set**:
The tools that usine gives a session through the harness contract, defined once as a toolkit. The role that opens the session supplies their handlers, so it decides what each call can reach.

**Completion**:
One schema-checked value that a harness returns for one prompt, with no saved conversation.

**Pool**:
The billing source for an attempt's usage, such as API keys or a subscription plan. A harness descriptor declares each pool that its sessions bill.

**Capacity group**:
The harness and model of an attempt's children and the credential holder of that harness, which a provider capacity refusal applies to. Runs that need a group at capacity wait without an attempt, and one attempt at a time tests it.

**Credential holder**:
The gateway or worker that holds the credential a harness uses on a worker: the gateway when its `llm_providers` lists the harness's provider, and the worker otherwise.

**Model provider**:
A service that answers model requests, such as Anthropic or OpenAI, as one catalog entry: its upstreams and routes for each wire protocol, where a key goes in a request, and the credentials it accepts. A harness descriptor lists the providers its harness can use.

**Slot**:
A model provider's place at the gateway, such as `anthropic-messages`: the credential that the gateway holds for the provider, and its path prefix on `llm.<domain>`. A worker's `llm_providers` lists slots.

**Static key**:
A model provider's credential that stays the same until an operator replaces it, such as an API key. usine connects one for any catalog provider that accepts it.

**Subscription login**:
A subscription's credential from its provider's own sign-in: a Claude setup token (`claude`), which lasts a year and is replaced, or a ChatGPT login (`chatgpt`), which usine refreshes. usine implements each one's sign-in, so the logins are a closed set.

**Runaway guard**:
Optional per-attempt limits on wall-clock time and tokens, set in `usine.yaml`. Exceeding a limit fails the attempt without an automatic retry.

**Salvage**:
The branch `usine/salvage/<run>/<attempt>` that the executor pushes with the work of an attempt that didn't succeed. The run's next attempt starts from it.

**Coordinator**:
What starts an attempt's children and turns their reports into the attempt's outcome: the event-driven coordinator, which handles each attempt lifecycle event with a rule, or a child's report with a completion from the decision brain, and has no parent session.

**Decision brain**:
The model and effort that decide a child's report for the event-driven coordinator, set by an agent's `decision` field; the harness is the agent's own.

**Child-session budget**:
The maximum number of child sessions that an attempt's coordinator can start in one attempt.

**Cycle budget**:
The number of rounds that loops can run on one item before the operator must reset it.

**Block**:
A separately published engine package.
