import { Effort } from "../../src/agent/brain.ts";
import { reportedIssues } from "../../src/loop.ts";
import { jsonKey } from "../../src/json-key.ts";
import { DateTime, Effect, Logger, Option, Schema } from "effect";
import { Agent, AgentName, AgentPersona } from "../../src/agent/agent.ts";
import { Harness, BrainSpec, ModelId } from "../../src/agent/brain.ts";
import { AttemptId, AttemptWindow, AttemptWindows } from "../../src/attempt/attempt.ts";
import { CommitSha, RepositoryName, RepositoryRevision } from "../../src/repository.ts";
import { type AttemptWindowsRead, type HarvestSpec, harvestFacts } from "../../src/step/harvest.ts";
import { BotLogin } from "../../src/worker.ts";

export const BASE = CommitSha.make("a".repeat(40));
export const HEAD = CommitSha.make("b".repeat(40));

export const spec: HarvestSpec = {
  attemptId: AttemptId.make("run_execute_1"),
  repository: RepositoryName.make("acme/demo"),
  revision: RepositoryRevision.make("main"),
  baseCommit: BASE,
  payload: { tick: { scheduledAt: "2026-10-19T12:00:00Z" } },
  preparedAt: Option.some(DateTime.makeUnsafe("2026-10-19T12:00:00.250Z")),
  botLogin: Option.some(BotLogin.make("usine-test[bot]")),
  agent: Agent.make({
    name: AgentName.make("developer"),
    brain: BrainSpec.make({
      harness: Harness.make("claude"),
      model: ModelId.make("claude-sonnet-4-6"),
      options: { effort: Effort.make("high") },
    }),
    persona: AgentPersona.make("Implement the issue."),
  }),
  requiresCi: false,
};

export class CommandFailed extends Schema.TaggedError<
  CommandFailed,
  { readonly Brand: unique symbol }
>()("CommandFailed", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

/** Returns an Attempt window that is open if `endedAt` is `null`. */
export const window = (attemptId: AttemptId, startedAt: string, endedAt: string | null = null) =>
  AttemptWindow.make({
    attemptId,
    startedAt: DateTime.makeUnsafe(startedAt),
    endedAt: Option.fromNullOr(endedAt).pipe(Option.map(DateTime.makeUnsafe)),
  });

export const singleAttemptRun = (own: AttemptWindow, overlapping: ReadonlyArray<AttemptWindow>) =>
  AttemptWindows.make({
    own: Option.some(own),
    overlapping,
    run: { attempts: [own], overlapping },
  });

export const ownWindow = window(spec.attemptId, "2026-10-19T12:00:00.100Z");
export const ALONE = singleAttemptRun(ownWindow, []);

export type Answer = Effect.Effect<ReadonlyArray<string>, CommandFailed>;

export const PULL_REQUESTS = `gh api repos/acme/demo/commits/${HEAD}/pulls?per_page=100 --paginate --slurp`;

/**
 * Runs `harvestFacts` against scripted `git` and `gh` output. Returns the facts, the commands
 * run, the warning-or-higher log lines, and the info log messages.
 */
export const harvest = (
  remoteRefs: ReadonlyArray<string>,
  pullRequests: Answer,
  github: ReadonlyArray<readonly [string, Answer]> = [],
  harvested: HarvestSpec = spec,
  windows: AttemptWindowsRead<CommandFailed> = Effect.succeed(ALONE),
  report = "",
) => {
  const commands: Array<string> = [];
  const warnings: Array<string> = [];
  const infos: Array<unknown> = [];
  const answers = new Map<string, Answer>([
    [`git log --reverse --format=%H %s ${BASE}..HEAD`, Effect.succeed([`${HEAD} Fix the issue`])],
    ["git rev-parse HEAD", Effect.succeed([HEAD])],
    ["git branch --show-current", Effect.succeed([])],
    ["git ls-remote origin refs/heads/* refs/pull/*/head", Effect.succeed(remoteRefs)],
    [PULL_REQUESTS, pullRequests],
    ...github,
  ]);
  return harvestFacts(
    harvested,
    (command, args) =>
      Effect.suspend(() => {
        const line = [command, ...args].join(" ");
        commands.push(line);
        return answers.get(line) ?? Effect.die(`unexpected command ${line}`);
      }),
    windows,
    reportedIssues(report),
  ).pipe(
    Effect.map(({ facts, unverifiedHandoff, unverifiedIssues }) => ({
      unverifiedIssues,
      facts,
      unverifiedHandoff,
      commands,
      warnings,
      infos,
    })),
    Effect.provide(
      Logger.layer([
        Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn" || logLevel === "Error") warnings.push(jsonKey(message));
          if (logLevel === "Info") infos.push(message);
        }),
      ]),
    ),
  );
};

export const NEVER_ASKED: Answer = Effect.die("the final commit was never pushed");
export const BOT = "usine-test[bot]";
export const VIEWER = "gh api graphql -f query=query { viewer { login } }";
