---
title: Access
description: Member roles, role bindings, sessions, device tokens, and local access.
---

Members sign in with GitHub, and role bindings govern project access and instance administration. Manage enrollment under **Instance > Members**, project roles under `<Project> > Settings > Access`, and instance admin roles under **Instance > Settings > Access**.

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
| `viewer` | project | none | Read tasks, runs, transcripts, loops, and lanes. |
| `operator` | project | none | Viewer access plus approve, retry, cancel, message, pause, reset cycle budgets, and move cards. |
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

`usine sign-in <origin>` issues a device token after GitHub authorization, displaying the secret once (the server stores only a hash) and listing active sessions and tokens on **Tokens** in the sidebar footer. Device token scopes cannot exceed the caller's effective permissions, and read, operate, and maintain scopes are independent; an optional operation ceiling restricts the token to specific operation IDs (such as `operator.approve`, while still permitting session reads and sign-out). If a stored ceiling references an unknown or renamed operation ID, **Tokens** flags it so you can edit the token's scopes.

The local admin token is stored in `.usine/admin-token` (owner-only, mode `0600`) and regenerated on each startup. Local CLI edits record **local admin** as the actor, and can restore instance admin bindings if all admin access is accidentally removed.

Health, sign-in, `/api/openapi.json`, and `/api/version` are public; all other operator routes require authentication, and GitHub webhooks verify HMAC signatures separately. See [Sign in to an instance](/guides/sign-in/) and [Grant member access](/guides/manage-members/).
