# usine

usine runs loops against many repositories from one headless orchestrator. A loop defines a trigger and the agent run it starts, with any coding-agent harness. Configuration is stored in the instance database; files are an import and export format.

## Direction

usine must work with whichever model provider and login the operator has, on machines they choose.

- **Harnesses side by side.** Pi supports API keys and subscriptions across providers. Claude Code is required for a Claude subscription, which works only inside it. Codex is the ChatGPT subscription's client. OpenCode runs on an OpenAI API key. None is the default, and none is folded into another. Subscriptions and API keys are both supported, and a new harness is one folder in `@usine/agents` and one catalog entry.
- **Roles are declarations.** Write every role (the coordinator, the supervisor, the coding agent, and later roles) against the harness contract in `@usine/agents`. A role states the capabilities it needs; a harness descriptor declares its capabilities per credential route and rejects unsupported roles with a reason.
- **No provider names in generic places.** Don't name a provider or harness in a role's interface, a configuration value, an issue title for a generic feature, or a prerequisite.
- **One credential.** A feature uses the credential the attempt already has.
- **One way to call a model.** Every model call goes through the harness contract.
- **The coordinator applies rules to events.** It replaces the Pi parent session (#1150), with no parent model and no setting: every attempt runs on it (#1166).
- **Names.** The supervisor observes and operates the factory. The orchestrator is the server. The coordinator decides what an attempt does next.
- **Platform tools first.** For a worker provider, start from the goal and use the platform's own transport, snapshots, and network rules, even when an existing interface has to change.
- **Storage behind ports.** SQLite and Postgres adapters, with a contract suite per port.
- **Configuration in the database.** Files are an import and export format.

## Layout

- The `usine` CLI and the HTTP server are in `apps/server`. The web UI is in `apps/web`, and the docs site is in `apps/docs`.
- A module is usually a folder: look for `src/<name>/<name>.ts`. `exports` in `package.json` maps each public subpath to a file, and the folder name can differ: `@usine/engine/local-sqlite` is `packages/engine/src/database/local-sqlite.ts`.
- Tests are in `<package>/test/`. Only `apps/web` keeps them next to the source: `src/**/*.test.tsx` (project `unit`) and `src/**/*.browser.test.tsx` (project `browser`).
- TypeScript bases are in `tooling/tsconfig/`. pnpm settings and the version catalog are in `pnpm-workspace.yaml`. A package without a `vitest.config.ts` runs on the vitest defaults.
- Read Effect at `node_modules/effect/dist/<Module>.d.ts` and `node_modules/effect/src/`. Read any other dependency at `packages/<package>/node_modules/<dependency>/`; the root `node_modules/` holds only the root tools.
- Skills are in `.agents/skills/<name>/SKILL.md`; `.claude/skills/` links to them.

## Agent skills

### Issue tracker

Issues are in GitHub Issues on `basaltbytes/usine`; use the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Architecture docs

`docs/architecture/index.mdx` maps what is built: packages, processes, storage, workers, and gaps. Each page states the commit it describes.

### Writing

Write all prose in the [Google developer documentation style](https://developers.google.com/style): code comments, docs, changesets, and PR text. For doc comments, follow [API reference code comments](https://developers.google.com/style/api-reference-comments).

App text (UI labels, field hints, messages, errors, status lines, CLI output, and UI copy in issue specs): apply the `software-copy` skill. State the fact first, then the action if there is one. Field hints are at most one short sentence (omit the hint when the label and unit already explain the field), and never copy engineering rationale from a spec into UI text. Software, files, and workflows never act like people.

| Avoid | Write |
| --- | --- |
| `Minutes an attempt may run before the runaway guard fails it. Leave blank for no ceiling.` | `Max runtime per attempt. Blank for no limit.` |
| `Not connected. Usine connects again by itself.` | `Not connected. Reconnecting automatically.` |
| `Ships with usine` / `This instance acts on GitHub as octocat.` | `Bundled` / `Using personal GitHub account octocat.` |

Long-form human-facing prose (blog posts, announcements, marketing copy, emails): apply the `content-copy` skill.

During PR review of any diff touching `strings.ts`, `messages.ts`, `apps/web/src/features/**`, or `apps/rune/src/ui/**`, check every new or edited user-facing string against `software-copy`.

Route documentation updates by audience:

- **Public install, CLI, usage, or `package.json` `exports`:** update `<package>/README.md`. Keep it under ~120 lines as a public npm landing page (overview, install, minimal usage example, exported subpaths, links to `docs.usine.dev`, contributing, license).
- **User-visible behavior (CLI, configuration, web UI, operator API, or workers):** update the matching page under `apps/docs/src/content/docs/` in the present tense, and add a changeset.
- **Internal mechanics, edge cases, or test gotchas:** put them in code comments, `<package>/AGENTS.md`, `docs/architecture/`, or commit and PR descriptions; keep them out of package `README.md` files.

A changeset is `.changeset/<kebab-case-slug>.md`: frontmatter `"<package name>": patch` or `minor`, followed by one to two concise sentences describing the user-visible change (no implementation details or test notes). Release web changes as `@usine/server`; never name `@usine/web` or another private package.

### Coding

When you touch TypeScript, load the `effect-ts` skill: the monorepo uses Effect v4 throughout, with services, layers, typed errors, and Schema at every boundary. When you review code, also load the `coding-guidelines` skill: review is where its charter is enforced.

Rules:

- Fix review findings in the PR under review. A logic flaw, stall risk, or architecture gap is a change request, not a follow-up.
- Make everything observable from the first commit. Name spans with `Effect.fn`, annotate them with domain IDs, and emit structured `Effect.log*` at every decision point (skips, resets, backoffs, terminal outcomes), so the logs explain why nothing happened. Handle every error in a typed channel: log before `Effect.ignore`, isolate per-item failures so other items continue, and crash only on defects.
- Keep package modules platform-free, put Node adapters behind their own subpath exports, and keep platform services in layer requirements. See `@usine/engine/local-sqlite`.
- If files share a name prefix, put them in a folder named after the prefix and drop it from the file names (`store/{store,codec,queries}.ts`).
- Keep identities with their domain records and operations (`RunId` with `Run`). Split models by responsibility.
- Name public subpaths by capability (`@usine/github/polling`). Export same-package symbols explicitly and keep implementation details private.
- Import definitions from their owning package. Use named imports, except for tagged-union namespaces (`RunState.Failed`).
- Give a core branded schema, its brand, and its exported type the same name (`RepositoryName`).
- Comment only what the name and signature don't say, such as a unit, an error case, or a side effect. Put design rationale in the commit or the PR body.
- Build the web UI from the shadcn registry on Tailwind tokens. Before you change `apps/web`, read `apps/web/AGENTS.md` and load the `react-app-structure` skill for file placement. The components in `apps/web/src/components/ui/` are our code. Some come from shadcn, but they are meant to be tweaked, changed, and improved (that's the shadcn philosophy) and are never updated from the registry, so the usual code quality, constraints, and conventions apply to them.
- Use snake_case keys in exported and imported YAML (`usine.yaml`, loop and agent frontmatter) and camelCase in domain fields. Rename keys once, at the parse boundary, with `Schema.encodeKeys`; see `Settings` in `packages/config/src/factory.ts`.

### Checks

CI is the test gate: it runs the full suite on every pushed head. Before you push, run the local checks from the repository root.

- Run `pnpm gate` before you push. The pre-push hook runs it too.
- While you work, run single files: `pnpm --filter <package> exec vitest run <files>`. Workspace packages import each other through `dist/`, so in a new worktree, first run `pnpm install && pnpm exec turbo run build --filter='<package>^...'`. To type-check one package, run `pnpm exec turbo run check --filter=<package>`, which builds its dependencies first.
- Run `pnpm test` or a package's whole suite only to reproduce a CI failure, and then only the failing package. On a loaded machine, a full local run can time out in tests that pass alone and in CI, so the local gate runs no test.
- For desktop UI changes (`apps/rune/src/ui`) and before you push it or pass its review: render the scenes it touches with `--snap` (`rune` skill, `TESTING.md`), open the images, and compare them with the reference the spec of the issue.
- A test that waits in real time for background work bounds the wait below the package's test timeout, not at a few seconds: in `@usine/engine`, poll with `polling` or time out with `progressTimeout` from `test/support.ts`. Move a test whose subject is a duration to `TestClock`.

### Tests

Test behavior that a user or a caller can observe, not implementation details such as call order, private helpers or internal state. Each test names the bug it catches. Don't write:

- tombstone tests, which assert that removed code stays removed;
- tautological tests, which restate the implementation and pass by construction;
- tests that duplicate another test or catch no bug you can name.

When a change makes a test one of these, delete it rather than rewrite it. Section 6 of `.agents/skills/coding-guidelines/CODING_GUIDELINES.md` has the details.
