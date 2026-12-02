# The supervisor runs where the instance's agents run

An instance with a local worker already runs attempts on the orchestrator host, as the orchestrator's user, with each harness's own login and all its tools. A supervisor sandbox on that host protects nothing those attempts don't already reach, needs Docker or Podman, and can't use the Claude Code login that the person installing usine already has: usine doesn't read or relay that login, and Anthropic's terms bar relaying Claude.ai credentials.

So the instance's workers decide the supervisor placement once, at startup. With a local worker, supervisor turns run on the orchestrator host as a local attempt's session runs: the harness's own binary and login on the `host-login` route, the attempts' environment, and the local worker's login lock ([ADR 0027](./0027-gateway-credential-proxy.md)). Without one, turns run in the supervisor sandbox, unchanged ([ADR 0037](./0037-supervisor-credential-outside-the-sandbox.md)). No setting forces the placement.

On the host, a tool call runs as the orchestrator's user. An instance admin can already change what that user can, so an admin's turns have the harness's tools as a local attempt has them. Every other member's turns only read: Claude Code's read and search tools, Codex under its `read-only` sandbox policy, and Pi's read and search tools, run as processes with the attempts' environment. Changes to the factory still go through permission requests ([ADR 0036](./0036-supervisor-permission-requests.md)).

One service, the supervisor placement, holds everything that differs between the two: a turn's seat, readiness and its reason, the turn's tools, what a turn saves, and the facts that the API and web UI show. Callers never ask which placement runs; only the module that selects it names both.

A turn's working directory holds a copy of its exported source, so search tools that don't follow links find it, and stays the same across a conversation's turns, so the harness reopens its saved session. A session saved in the sandbox starts again on the host.

## Consequences

On the host, a member's read tools read any file that the orchestrator's user can read, including the instance database and the GitHub App key. The sandbox is the placement that keeps them out of reach.

## Considered options

- **A setting that forces the placement**: the workers already say where agents run.
- **Read tools for every member on the host**: an admin would ask for changes that a local attempt makes directly.
