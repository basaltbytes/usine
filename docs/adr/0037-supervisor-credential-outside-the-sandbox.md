# The supervisor's credential stays outside its sandbox

On an instance without a local worker, supervisor turns run in the supervisor sandbox; with one, they run on the orchestrator host ([ADR 0038](./0038-supervisor-runs-where-agents-run.md)). The supervisor reads text from members, issues, pull requests, and tool results, and any of it can instruct the model ([ADR 0036](./0036-supervisor-permission-requests.md)). Every member who can read a conversation's scope reads its answers and permission requests, and Codex keeps its shell in the sandbox. A provider credential that the session could read could be copied into an answer.

So no instance secret is in the supervisor's container: no provider login, API key, database, or GitHub App key. The container has no network. Its harness sends model requests to a relay with a placeholder token, and something outside the container adds the instance's credential to each one:

- **A worker gateway**, when an SSH worker has one. The orchestrator host then needs no provider login.
- **The orchestrator host**, otherwise. The orchestrator reads the host's Claude Code or Codex login, which local attempts and `usine login` already use, and adds its credential with the gateway's request rules. The instance keeps one credential.

Pi runs in the orchestrator process and calls the model with its own host login, so it never had a credential in the container.

The relay serves only the configured model, with bounded requests and connections, so a session can't use the credential for another model. It reaches the orchestrator over the container runtime's exec channel on every host, because Docker Desktop refuses a container's connection to a bind-mounted host socket.

Claude Code's own login (`claude auth login`) refreshes, and a refresh invalidates every copy of it ([ADR 0027](./0027-gateway-credential-proxy.md)); on macOS it is stored in Claude Code's own format. The host route doesn't read it: connecting Claude through usine writes a setup token that attempts use too.

## Considered options

- **A gateway that usine starts on the host**: three listeners and two generated secrets for the same result as the host route.
- **A gateway that the operator installs**: a second login for every provider on an instance whose workers have no gateway.
- **Reading Claude Code's own login**: a private format, and a refresh that usine doesn't implement.
- **Mounting the host login with egress to the provider**: the session can read the credential.
