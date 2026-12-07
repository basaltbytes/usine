# A local instance can act on GitHub as the operator

A GitHub App ([ADR 0011](./0011-github-app-identity-scoped-worker-tokens.md)) suits a shared instance, not a developer's own one: each developer creates an App, an organization owner approves and installs it, many organizations don't let members create Apps, and an App on a personal account can't read the organization's repositories. It was also the longest quickstart step.

So a local instance can have a personal identity (`github.identity: personal`). usine reads the operator's token from `USINE_GITHUB_TOKEN` when it's set, otherwise from `gh auth token` every minute, and keeps it in memory and in each attempt's private credential folder. Polling, label writes, merges, and attempts use it, so GitHub shows the operator as the author of every commit, comment, and pull request. usine still tells its writes from the operator's: agents sign their comments, harvesting matches the signature, and usine records its own label writes.

Every worker must be `local`, so the token never leaves the machine. There it adds little exposure: a local attempt runs as the operator's Unix user and can run `gh auth token` itself. The web UI can be exposed as usual: every request is authenticated, only the operator's account signs in, through the one-time link, and the token never reaches a browser.

The operator gives up:

- per-attempt scoping: each attempt reaches every repository the account can, with its rights, until the token is revoked;
- `permissions: read` enforced by GitHub; only the pre-push hook stops a push;
- check runs, which only Apps can create, and webhook hints;
- other members, since GitHub sign-in needs the App's OAuth client;
- a separate rate limit: usine, agents, and the operator's own tools share 5,000 requests an hour;
- approving agent pull requests, whose author is the operator;
- label actors and authors: approval conditions that read them always require approval.

Switching is a configuration change and a restart; members, role bindings, and App credentials stay.

## Considered options

- **Fine-grained personal access tokens as the main path**: they can't read check runs, and organizations require an owner's approval by default.
- **An App per developer, created by setup**: the approval and installation steps stay.
- **One organization App with user tokens**: an owner still creates and installs it.
- **Refusing `permissions: read` loops**: no protection on a local worker, and operators would switch them to `write`, which removes the hook.
