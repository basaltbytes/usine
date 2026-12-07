# A GitHub App is a shared instance's identity; each attempt gets a single-repository token

usine acts on GitHub as one GitHub App, created during setup and installed on the managed repositories; a local instance can use a personal identity instead ([ADR 0040](./0040-personal-identity-for-local-instances.md)). Polling, labels, pushes, pull requests, comments, check runs, and commits all use the App. Agents share the identity and sign their content (`— usine agent: <name>`), and the App's bot account authors every attempt's commits. Only the orchestrator holds the App's private key, and no attempt inherits its environment.

For each attempt, the orchestrator mints an installation token that expires within an hour and opens only the attempt's repository. A loop sets its level: `permissions: write`, the default, or `read`, which keeps `contents: read` so that GitHub refuses pushes while reviews, comments, and labels still work. A `read` checkout's pre-push hook explains the refusal; the token is the control. A gateway (ADR 0027) or Cloudflare's outbound handlers add the token to GitHub requests; elsewhere, it is in a credential file for that attempt alone.

Two permissions are optional. Write tokens include `workflows: write` when the installation grants it, so agents can fix CI files; without it, GitHub refuses pushes that change them. The orchestrator's token includes `checks: write` when granted, so usine posts the check runs that loops name; without it, runs succeed with no check run, and **Needs attention** says so. Attempt tokens keep `checks: read`, so no agent can post a check run under the App's identity.

The token limits an attempt only while the attempt can reach no other credential. On the `local` kind, an attempt runs as the operator's Unix user and can read that user's files. On an `ssh` machine without a container runtime, attempts share one user and can read each other's tokens (ADR 0029).

## Considered options

- **A fine-grained personal access token**: the agent's activity looks like the operator's and lasts until revoked.
- **One App per agent**: real attribution and revocation, at the cost of setup and key custody per agent.
- **An installation-wide token on workers**: exposes every managed repository.
- **Per-scope permission lists in loops**: puts GitHub's permission model in loop files; two levels cover the cases.
- **Requiring `workflows: write` or `checks: write`**: stops every run when withheld.
- **`checks: write` on attempt tokens**: an agent could pass its own required check.
