# @usine/plugin-sentry

Use `sentry.issue` to triage errors in a repository. The server polls Sentry and runs the tools with a server-side token. The agent can open a GitHub issue for the existing GitHub loops or open a pull request directly.

Install the plugin in the instance directory with `npm install --save-exact @usine/plugin-sentry`. Add the environment variables to the instance and import the plugin entry.

```yaml
plugins:
  sentry:
    package: "@usine/plugin-sentry"
    secrets: { token: SENTRY_AUTH_TOKEN, client_secret: SENTRY_CLIENT_SECRET }
    organization: acme
    projects: [api, web]
    poll_minutes: 5
    base_url: https://sentry.io
```

Use organization and project slugs. The last two settings show the defaults. For self-hosted Sentry, set `base_url` to its URL. The plugin can contact that host. Give the token `event:read` and add `event:write` for `sentry.archive` or `sentry.resolve`. The settings check tests project access. Preflight checks organization access. Sentry checks write permission when a tool acts. If Sentry refuses the token, an instance admin can repair it and select **Check again now**.

For faster reads, create a Sentry Internal Integration with the **issue** webhook at `https://<instance>/webhooks/sentry`. Set `SENTRY_CLIENT_SECRET` to its Client Secret. The server verifies the signature over the request bytes and queues an issue read. Omit the client secret mapping for polling alone. The webhook then returns 503.

## Triage an error

Save a loop such as `projects/main/loops/triage-sentry.md`. Declare the agent and repository in the instance first.

```markdown
---
trigger:
  on: sentry.issue
  if: 'item.status == "unresolved" && item.level in ["error", "fatal"] && item.project.slug == "api"'
repository: acme/api
agent: triager
tools:
  - sentry.get_issue
  - sentry.get_event
  - use: sentry.archive
    with: { projects: [api] }
outcomes:
  real: { when: "You opened an issue for a defect in this repository" }
  noise: { when: "Nothing in this repository needs to change" }
---

Read the latest event for {{ item.shortId }} with sentry.get_event.
Find the code involved and check for an existing issue.
For a new defect, open a GitHub issue with the cause, relevant frames,
{{ item.url }} and the ready-for-agent label. Report the issue number.
If nothing needs to change, archive the error and explain why.
```

For example, the report can start with `[usine:outcome real]` and include `[usine:issue 412]`. The run and item history link to the issue. The issue's task page links back to the triage run.

The first read records existing issues. Use `trigger.backfill: true` to handle them once. An issue starts at episode 0. A transition to `regressed` or `escalating` starts another episode. Counts and timestamps can change within one episode. To handle only new errors, include `item.substatus == "new"` in the condition. A transition that starts and ends between reads can go unseen.

The read tools are `sentry.get_issue`, `sentry.list_events` and `sentry.get_event`. They default to the run's issue. Pass `id` to select another issue or `eventId` to select an event instead of the latest. The acting tools are `sentry.resolve` and `sentry.archive`. Archive defaults to `until: escalating` and also accepts `forever`. Each tool can reach all configured projects unless the loop narrows its list with `with.projects`.
