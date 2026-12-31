---
title: Use your GitHub login
description: Run a local instance as your own GitHub account, without a GitHub App.
---

A local instance can act on GitHub as your own account instead of a GitHub App. usine then polls, changes labels, merges, and runs attempts with the token of your `gh` login or of `USINE_GITHUB_TOKEN`, so you don't create or install an App. This is a personal identity. Use it for an instance on your own machine; an instance that other people sign in to, or one with remote workers, needs a GitHub App.

## Prerequisites

- GitHub CLI signed in to github.com as the Unix user that runs usine (check with `gh auth status`), or a classic personal access token with the `repo` and `workflow` scopes
- Write access to every repository in the registry
- Only `local` workers and `plugins.github.webhooks.mode: off`, which are the defaults

## Turn on a personal identity

For a new instance, run `usine up`, open the sign-in link, and keep **Use my GitHub login** selected under **Connect GitHub**. Setup selects it when every worker is local and usine can use your token; it shows `usine acts as octocat, with the token from gh.` followed by the trade-offs. Select **Continue as octocat**. Setup then checks that your account can read and push to each repository in the registry:

- If it can't use one, setup lists each such repository under **usine can't use these repositories** with the reason and the fix, such as `octocat can read acme/site but can't push to it. usine needs write access to push branches and change labels.`, and saves nothing. Fix the access, then select **Continue as octocat** again.
- Otherwise, setup saves `github.identity: personal` in the settings document, makes your account the instance admin, and signs your browser in as that account. Setup moves on to **Provider connections** and the **Supervisor** section; select **Open usine** to start the runtime.

When a worker isn't local, the option is turned off with `Only for instances whose workers are all local. Worker build is ssh.` When usine can't use your token, the option shows the reason, such as `gh isn't signed in to github.com. Run gh auth login as the user that runs usine.`; fix it, then select **Check again**.

To set the identity without setup, add the setting to `usine.yaml` before the first `usine up`:

```yaml
github:
  identity: personal
```

For an existing instance, edit the settings document, add the same `github` block, and restart:

```sh
usine config edit settings instance
usine restart
```

Running attempts resume after `usine restart`; pass `--wait` to let them finish first. A personal identity requires every worker to be `local` and [`plugins.github.webhooks.mode`](/reference/configuration/plugins/#webhook-hints) to be `off`; otherwise saving fails with `github.identity: personal requires every worker to be local, because attempts get your own GitHub token. Worker build is ssh.` or, at `plugins.github.webhooks.mode`, `github.identity: personal requires webhooks.mode: off, because webhook hints need a GitHub App.`

At startup, usine reads your token, checks it with GitHub, enrolls your account as an instance admin, and starts the runtime without App setup. Open the sign-in link that `usine up` prints, or run `usine sign-in-link`. To connect a model provider, open `/setup` and use **Provider connections**, or run `usine login claude` or `usine login chatgpt`.

## The token

usine reads `USINE_GITHUB_TOKEN` from the environment or the instance `.env` file when it's set. Otherwise it runs `gh auth token --hostname github.com`, again every minute, so it uses a token that gh refreshed. When `GH_TOKEN` or `GITHUB_TOKEN` is set in the usine process's environment, gh prints that variable instead of its stored login, and usine's messages name the variable. usine reads `USINE_GITHUB_TOKEN` once, when it starts; restart after you change it.

usine keeps the token in memory and checks it with GitHub every minute. If the token now belongs to another account, GitHub requests fail with a message such as `The gh login changed from octocat to hubot while usine was running. Restart usine to act as hubot, or switch gh back to octocat.`

usine can't use the token when:

- gh isn't installed, isn't signed in, or can't refresh its token
- `USINE_GITHUB_TOKEN` is set but blank, in the environment or the instance `.env` file; usine doesn't fall back to gh
- GitHub rejects the token
- the token is a fine-grained personal access token (prefix `github_pat_`), which can't read the check runs that CI waits read
- the token lacks the `repo` scope

When that happens at startup, `usine up` serves setup mode instead of the runtime and logs the reason. Setup shows **Use my GitHub login** with the reason, such as `gh isn't signed in to github.com. Run gh auth login as the user that runs usine.`, and **Check again**. Once the token works, select **Continue as** followed by your login, then **Open usine**. To act as a GitHub App instead, select **Create a GitHub App instead**, which saves `github.identity: app` and offers the choice again.

A token without the `workflow` scope works, but GitHub refuses pushes that change files in `.github/workflows`, and startup logs a warning. For gh, add the scope with `gh auth refresh --scopes workflow`.

If usine runs under systemd or launchd and `gh auth token` fails there, for example because gh can't reach the system keychain outside a login session, set `USINE_GITHUB_TOKEN` in the instance `.env` file.

### Token problems while usine runs

When the token stops working after startup, for example because you ran `gh auth logout`, the token expired, or you revoked it, every repository's poll fails. **Needs attention** then shows one **GitHub token unavailable** entry instead of an entry for each repository, such as **Polling acme/api failed**. The entry has the reason and the fix from the newest poll, such as `gh isn't signed in to github.com. Run gh auth login as the user that runs usine.`, and the time of the first poll that failed. Select **Details** in the entry's menu to read the whole message.

Only instance admins see the entry; a project member sees the poll failure entries of their project's repositories instead. While the entry lasts, every project in the sidebar shows that it needs you, because no repository is polled; a project member's projects aren't marked for it. A dismissed entry stays dismissed while polls keep failing for the token, even when the reason changes. It disappears at the first poll that succeeds, and if the token fails again later, a new entry appears.

### Organizations

For an organization that uses SAML single sign-on, the token must be authorized for it. With gh, sign in to the organization on github.com, then run `gh auth login` again; authorize a classic token for the organization in your token settings on github.com. An organization can also refuse a kind of token by policy.

At startup, usine checks each repository in the registry and logs a warning, `The personal GitHub identity can't use a registry repository`, for each one it can't use, with the reason and the fix. Other repositories keep running.

## What attempts get

Every attempt gets your token, which opens every repository your account can access, with your account's rights, and doesn't expire when the attempt ends. A GitHub App token opens one repository for at most an hour instead.

- The run page and the run drawer show `Attempts use octocat's GitHub token: access to every repository octocat can access, no expiry`. For a loop with `permissions: read`, they add `With permissions: read, only the pre-push hook stops pushes; nothing stops writes through the GitHub API`.
- Each attempt's credential is in its own folder under `<instance>/.usine/credentials/` (mode `0700`). usine removes the folder when the attempt ends, and `usine up` removes folders that a crash left. See [Workers](/reference/configuration/workers/#worker).
- usine replaces the token with `[REDACTED]` in transcripts and results, so a token that an agent printed isn't stored. See [Follow a run](/guides/follow-a-run/).
- Removing an attempt's credential doesn't revoke your token on GitHub: it stays valid after the attempt ends. To revoke gh's token, revoke **GitHub CLI** under **Settings > Applications > Authorized OAuth Apps** on github.com, then run `gh auth login`. To revoke a classic token, delete it in your token settings.

## Startup warnings

With a personal identity, startup logs these warnings:

| Warning | Meaning |
| --- | --- |
| `Attempts use the GitHub token of octocat: it has access to every repository that octocat can access, and it doesn't expire` | Logged at every start. |
| `Loops with permissions: read use the same token; only the pre-push hook stops their pushes, and nothing stops their writes through the GitHub API` | Lists the loops with `permissions: read`. |
| `Loop conditions that read label actors or authors can't tell your changes from usine's with a personal identity; their if conditions match usine's own changes too` | Lists the loops whose `if` condition reads actors or authors. See [Actors and authors with a personal identity](/reference/configuration/expressions/#actors-and-authors-with-a-personal-identity). |
| `The personal GitHub identity can't use a registry repository` | Names the repository, the reason, and the fix. |

The two loop warnings repeat after each configuration change.

## Changes on GitHub

GitHub shows your account as the author of usine's commits, pull requests, comments, reviews, label changes, and merges. Commits use your ID-based noreply address, `<id>+<login>@users.noreply.github.com`, which GitHub links to accounts created after July 18, 2017. For an older account, select **Keep my email addresses private** in your GitHub email settings again to get that address. Agents end their comments with their signature, `— usine agent: <name>`, which is how usine and you tell their comments from yours.

- You can't approve an agent's pull request, because GitHub doesn't let an author approve their own pull request. GitHub also doesn't notify you of your own activity, so agents' pull requests and comments send you no notifications.
- An approval expression that reads label actors or authors always requires approval. See [Approval](/reference/configuration/loops/#approval).
- usine posts no check runs, because GitHub lets only GitHub Apps create them. Runs of a loop with `check` still succeed, and **Needs attention** shows an entry for each such loop, such as **Loop widgets/walkthrough can't post its check run** with `GitHub lets only GitHub Apps create check runs, so usine posts no usine/walkthrough check run while it acts as octocat. Runs of this loop still succeed.`
- Webhook hints are off; polling detects every change.
- Polling, agents, and your other tools share your account's limit of 5,000 GitHub API requests per hour.

## Sign-in and members

Only your account signs in, with a link from `usine sign-in-link`. GitHub sign-in is off, other members' sessions and tokens are refused, and members can't be added: **Instance > Members** has no **Add member** form and says `This instance acts on GitHub as octocat, so only octocat can sign in. Create a GitHub App to add members.` A role binding change in the web UI or the operator API that removes your account's instance admin access is refused, so you can't lock yourself out; usine also adds the binding again at the next start. usine keeps other members and their role bindings, which work again after you switch back to a GitHub App. See [Sign in to an instance](/guides/sign-in/#sign-in-with-a-personal-identity) and [Access](/reference/access/#personal-identity).

## Check the result

Run `usine status` in the instance folder. The `github` line names your account and the token's source:

```text
  github    octocat, personal identity, token from gh
```

**GitHub identity** in **Instance > Settings** shows **Personal**, your account, and the token's source. `GET /api/github` returns the same facts as JSON, without the token. See [GitHub identity](/reference/operator-api/#github-identity).

## Switch back to a GitHub App

1. Run `usine config edit settings instance` and set `github.identity` to `app`.
2. Run `usine restart`.

If the instance folder still has the App's credentials (`.usine/github-app.json` or the `USINE_GITHUB_APP_ID` and `USINE_GITHUB_PRIVATE_KEY` variables), usine acts as that App again. Otherwise, setup opens so you can create and install an App. Members and role bindings return to what they were before the personal identity: at the first start with the App, usine removes the member that the personal identity enrolled, with its tokens and role bindings, and the instance admin binding that it added to a member who already existed. App credentials stay, and GitHub sign-in works again for every member.

While usine acts as your account, it reads the name of a former App from its saved credentials at startup, and CI waits keep ignoring the check runs that App posted.
