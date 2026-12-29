---
title: Access
description: Member roles, role bindings, sessions, device tokens, and local access.
---

Members sign in with GitHub (or, with a [personal identity](#personal-identity), with a one-time link), and role bindings govern project access and instance administration. Manage enrollment under **Instance > Members**, project roles under `<Project> > Settings > Access`, and instance admin roles under **Instance > Settings > Access**.

## Role binding

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | non-empty string | required | Unique binding identifier. |
| `member` | positive integer | required | Numeric GitHub user ID. |
| `role` | `viewer`, `operator`, `maintainer`, or `admin` | required | Cumulative role granted to the member. |
| `scope` | tagged scope | required | Project scope for project roles, or instance scope for `admin`. |

Edit one binding with `usine config edit binding alice-widgets`:

```yaml
name: alice-widgets
member: 12345
role: maintainer
scope:
  _tag: Project
  project: widgets
```

An instance admin binding sets `role: admin` and `scope: { _tag: Instance }`. Project scopes must reference an existing project. Because identity checks use numeric GitHub user IDs, a renamed GitHub login cannot impersonate another member.

## Roles

| Role | Scope | Default | Description |
| --- | --- | --- | --- |
| `viewer` | project | none | Read tasks, runs, transcripts, loops, lanes, and the project's configuration history. |
| `operator` | project | none | Viewer access plus approve, retry, cancel, message, pause, reset cycle budgets, create issues, and move cards. |
| `maintainer` | project | none | Operator access plus edit loops, declared project labels, and project lanes, and merge pull requests. |
| `admin` | instance | first enrolled member | Full access, including membership, bindings, workers, registry, settings, and upgrades. |

Roles on a project accumulate across bindings. API responses and the UI omit projects you lack read access to, while shared agents and non-secret settings remain readable to any member with project read access. Removing a member revokes their tokens and deletes their bindings; the UI blocks removing the last member or last instance admin.

## Credentials

| Credential | Type | Default lifetime | Description |
| --- | --- | --- | --- |
| Browser session | `HttpOnly` cookie | 30 days | Reflects current member bindings on every request and requires `X-Usine-CSRF` on writes. |
| Device token | bearer token | until revoked or expired | Intersects its permission ceiling (and optional operation ceiling) with current member bindings on each request. |
| One-time sign-in link | private URL | 10 minutes | Opens one browser session and enables local first-admin enrollment. |
| Local admin token | private file | one process start | Grants the local CLI instance admin access without a member identity. |

`usine sign-in <origin>` issues a device token after browser approval or GitHub code entry, displaying the secret once (the server stores only a hash) and listing active sessions and tokens on **Tokens** in the sidebar footer. A device token without admin access can list and revoke only itself. Device token scopes cannot exceed the caller's effective permissions, and read, operate, and maintain scopes are independent; an optional operation ceiling restricts the token to specific operation IDs (such as `operator.approve`, while still permitting session reads and sign-out). If a stored ceiling references an unknown or renamed operation ID, **Tokens** flags it so you can edit the token's scopes.

The local admin token is stored in `.usine/admin-token` (owner-only, mode `0600`) and regenerated on each startup. Local CLI edits record **local admin** as the actor, and can restore instance admin bindings if all admin access is accidentally removed.

Health, sign-in, `/api/openapi.json`, and `/api/version` are public; all other operator routes require authentication. Plugin webhook routes, `POST /webhooks/<plugin>` such as `/webhooks/github`, require no operator token: each verifies a delivery's signature with the secret that the plugin's entry maps (see [Webhooks](/reference/configuration/plugins/#webhooks)). See [Sign in to an instance](/guides/sign-in/) and [Grant member access](/guides/manage-members/).

## Supervisor turns on a member's computer

A member can [run supervisor turns on their own computer](/guides/run-the-supervisor-on-your-computer/):

| Action | Who can do it |
| --- | --- |
| Connect a computer | A member with their own device token that has all of the member's access. The instance refuses a browser session, the local admin token, a token with narrower scopes or an operation ceiling, and a token that doesn't list every plugin operation that the member can call. It makes the same check every 15 seconds and before each turn, and closes the connection of a token that fails it, such as after it's revoked or expires, or after the member gets more access. A token with less access than its member gets HTTP 403 `access.denied` with `data.reason` set to `full_access_required`. |
| List computers | Each member sees their own. For everyone else, including instance admins, a computer doesn't exist (HTTP 404 `conversation.computer_not_found`). |
| Rename, check, or remove a computer | Its own member, with a browser session or with a device token that has all of the member's access. Any other token gets HTTP 403 `access.denied` with `data.reason` set to `full_access_required`. |
| Run a turn on a computer | Its own member, with `operate` on the conversation's scope, and with a browser session or a token as in the row above. That includes a message without `place` in a conversation that runs on the computer. The instance checks the credential again before the turn starts, and fails a turn whose token lost some of the member's access. A message from another member, an event turn, or a turn that no member posted runs on the instance. |
| Run the turn that reports the answers to permission requests | It runs where the turn that made the requests ran, with that turn's credential. |
| Cancel a waiting or running turn | A member with `operate` on the conversation's scope. |
| Move a waiting turn to the instance | A member with `operate` on the scope who can also post to the instance's supervisor. The member who posted the turn must be able to post there too, because the turn runs with their access. If that supervisor runs on the host, both need instance `admin`. |
| Download a repository's source | The computer of an open turn that reads that repository, at the turn's revision. |

A turn's tool calls run on the instance with the posting member's access, wherever the harness runs.

## Personal identity

With [`github.identity: personal`](/reference/configuration/settings/#github-identity), usine acts on GitHub as the account of your token, and access follows that account:

| Behavior | Result |
| --- | --- |
| Enrollment | At each start, usine adds the token's account as a member if it's missing, updates its login, and grants it instance `admin` with a `personal-identity-<id>-admin` binding if it has no admin binding. Another member that still has the account's login, because the login moved to this account on GitHub, gets the placeholder login `former-<id>` until it signs in again. The `operator` setting isn't used. |
| Sign-in | Only the one-time sign-in link, which signs in as the token's account. GitHub web and device sign-in are off: `GET /api/auth/info` returns `"github": false`, and the GitHub sign-in endpoints answer HTTP 403 `auth.github_sign_in_off`. |
| Other members | Their device tokens and supervisor conversations are refused with HTTP 403 `access.denied`, whose `reason` is `personal_identity`. Their sessions can only read `GET /api/auth/session`, which returns no permissions and a `refusal` message, and sign out. Their records, role bindings, and tokens stay and work again after a switch back to a GitHub App. |
| Membership changes | Adding a member, or removing the token's account, fails with HTTP 409 `auth.personal_identity_members`, and **Instance > Members** has no **Add member** form. Role bindings stay editable, but a change that leaves the token's account without instance `admin` fails with HTTP 422 `configuration.invalid`. |
| Switch back to the App | At the first start with the App, usine removes the member that the personal identity enrolled, with its tokens and bindings, and the `personal-identity-<id>-admin` binding that it added to an existing member. |
| Local admin token | Unchanged. |

See [Use your GitHub login](/guides/use-your-github-login/).
