# The supervisor runs where the instance's agents run

An instance with a local worker already runs attempts on the orchestrator host, as the orchestrator's user, with each harness's own login and all its tools. A supervisor sandbox on that host needs Docker or Podman and can't use the Claude Code login that the person installing usine already has: usine doesn't read or relay that login, and Anthropic's terms bar relaying Claude.ai credentials.

So the instance's workers decide the supervisor placement once, at startup. With a local worker, supervisor turns run on the orchestrator host as a local attempt's session runs: the harness's own binary, login, and tools on the `host-login` route, the attempts' environment, and the local worker's login lock ([ADR 0027](./0027-gateway-credential-proxy.md)). Without one, turns run in the supervisor sandbox, unchanged ([ADR 0037](./0037-supervisor-credential-outside-the-sandbox.md)). No setting forces the placement.

On the host, only instance admins can ask the supervisor. A tool call there runs as the orchestrator's user, who can read the instance database, the GitHub App key, and every file of that user, so a turn of a member with `read` on one project would reach all of it. A conversation's later turns also resume the session that its earlier turns shaped, so a member's message could plant text that an admin's turn later acts on with the harness's tools. An instance admin can already do what that user can, so admitting only admins removes both, without a reading mode for each harness. Other members get the reason when they post; nothing is stored or opened for them.

One service, the supervisor placement, holds what differs between the two: which members can post, the turns' tools, a turn's seat, readiness and its reason, what a turn saves, and the facts that the API and web UI show. Callers never ask which placement runs; only the module that selects it names both.

A turn's working directory holds a copy of its exported source and stays the same across a conversation's turns, so the harness reopens its saved session. A session saved in the sandbox starts again on the host.

## Considered options

- **A setting that forces the placement**: the workers already say where agents run.
- **Read tools for members who aren't admins on the host**: on the host, those tools read the instance's secrets, and the session that they shape reaches an admin's later turn.
