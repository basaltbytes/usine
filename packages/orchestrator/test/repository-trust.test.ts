// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { Agent } from "@usine/core/agent";
import { BrainSpec, Harness } from "@usine/core/agent/brain";
import { AttemptId } from "@usine/core/attempt";
import type { RepositoryTrustMode } from "@usine/core/attempt/trust";
import { jsonKey } from "@usine/core/json-key";
import { RepositoryRevision } from "@usine/core/repository";
import { RunId } from "@usine/core/run";
import { WorkerName } from "@usine/core/worker";
import { EnginePersistenceError, Submission } from "@usine/engine/engine";
import {
  ItemContentHash,
  ItemProjection,
  ItemProjectionReader,
} from "@usine/engine/item-projection";
import { StepExecutor } from "@usine/engine/step-executor";
import {
  type CheckoutRequest,
  Executor,
  ExecutorOperationError,
  fullPreflight,
} from "@usine/executor";
import { gitHubItemKey } from "@usine/github/item";
import { gitHubPluginName, type GitHubItemKind, kindStream } from "@usine/github/items";
import { Effect, Layer, Logger, Option, Predicate, Schema } from "effect";
import { stepExecutorLayer } from "../src/scheduler/scheduler.ts";
import { DEFAULT_BRANCH_REVISION } from "../src/trigger-submission.ts";
import { submission, testAgent } from "./local-worker/support.ts";
import { fixedConfigLayer } from "./support/current-instance.ts";
import { testExecution } from "./support/execution.ts";
import { testAppLayer } from "./support/github-app.ts";
import { payload, repository } from "./support/reconcile.ts";
import { celWithSources } from "./support/sources.ts";

const itemKey = gitHubItemKey(repository, 815);
const head = RepositoryRevision.make("a".repeat(40));
const attemptId = AttemptId.make("run-1/execute/1");
const fork = { isCrossRepository: true };
const ownBranch = { isCrossRepository: false };
const unused = () => Effect.die("unused");

interface Checkout {
  /** `settings.repository_trust`, or the default when omitted. */
  readonly mode?: RepositoryTrustMode;
  readonly revision: RepositoryRevision;
  /** What the event's payload says about the origin of the pull request. */
  readonly event?: { readonly isCrossRepository?: boolean };
  /** What the stored item is, or `unreadable` for a failed read. */
  readonly stored?:
    | { readonly kind: GitHubItemKind; readonly origin: { readonly isCrossRepository?: boolean } }
    | "unreadable";
  readonly reattach?: boolean;
  /** The harness of the attempt's agent, or the one of `testAgent` when omitted. */
  readonly harness?: string;
}

/** The stored item 815 of `stored`, as the scheduler reads it. */
const projectionLayer = (stored: Checkout["stored"]) =>
  Layer.succeed(ItemProjectionReader)({
    list: unused,
    unsettled: unused,
    target: (id) => Effect.succeed({ kind: "item", id }),
    get: () =>
      stored === undefined
        ? Effect.succeedNone
        : stored === "unreadable"
          ? Effect.fail(
              EnginePersistenceError.make({ operation: "read item projection", cause: "locked" }),
            )
          : Effect.orDie(payload).pipe(
              Effect.map((open) =>
                ItemProjection.make({
                  itemKey,
                  repository: Option.some(repository),
                  source: gitHubPluginName,
                  stream: kindStream(stored.kind),
                  ordinal: 815,
                  contentHash: ItemContentHash.make("hash"),
                  payload: { ...open, ...stored.origin },
                }),
              ),
              Effect.asSome,
            ),
  });

/**
 * Starts an attempt on item 815 with the scheduler, and returns the decision in its checkout
 * request with the log lines that name the decision.
 */
const decide = Effect.fn("test.decide")(function* (checkout: Checkout) {
  const { mode, revision, event = {}, stored, reattach = false } = checkout;
  const harness = Harness.make(checkout.harness ?? testAgent.brain.harness);
  const config = yield* Schema.decodeEffect(UsineConfig)({
    version: 1,
    repos: [{ name: "acme/demo" }],
    settings: mode === undefined ? {} : { repository_trust: mode },
  });
  const requests: Array<CheckoutRequest> = [];
  const executor = Layer.succeed(Executor)({
    kind: "local",
    recover: unused,
    isLive: unused,
    outcome: unused,
    cancel: unused,
    intervene: unused,
    maxReattachMinutes: () => Effect.succeedNone,
    sweep: Effect.void,
    preflight: () => Effect.succeed(fullPreflight),
    prepare: (request) =>
      Effect.sync(() => requests.push(request)).pipe(
        Effect.andThen(
          Effect.fail(
            ExecutorOperationError.make({
              operation: "prepare",
              message: "The test stops at preparation",
              cause: new Error("stop"),
            }),
          ),
        ),
      ),
  });
  const open = yield* payload;
  const started = submission(1);
  const execution = testExecution({
    runId: RunId.make("run-1"),
    attemptId,
    worker: WorkerName.make("local"),
    reattach,
    selected: Submission.make({
      ...started,
      event: { ...started.event, payload: { ...open, ...event } },
      itemKey,
      revision,
      agent: Agent.make({
        ...testAgent,
        brain: BrainSpec.make({ ...testAgent.brain, harness }),
      }),
    }),
  });
  const lines: Array<unknown> = [];
  const recorder = Logger.make(({ message }) => {
    if (Array.isArray(message) && Predicate.hasProperty(message[1], "repositoryTrust"))
      lines.push(message);
  });
  const sink = {
    append: () => Effect.void,
    salvage: () => Effect.void,
    comments: () => Effect.void,
    outOfMemory: () => Effect.void,
    transcript: Effect.succeed([]),
    windows: Effect.die("no windows"),
    checkoutAcquired: Effect.void,
  };
  yield* StepExecutor.use(({ execute }) => execute(execution, sink)).pipe(
    Effect.flip,
    Effect.provide(
      stepExecutorLayer(config, []).pipe(
        Layer.provide([
          celWithSources,
          projectionLayer(stored),
          executor,
          fixedConfigLayer(config),
          testAppLayer,
        ]),
        Layer.merge(Logger.layer([recorder])),
      ),
    ),
  );
  const [request] = requests;
  assert(request !== undefined, "the scheduler prepares the checkout");
  return { trust: request.repositoryTrust, lines };
});

describe("the trust of an attempt's checkout", () => {
  it.effect.each<readonly [string, Checkout, readonly [string, string]]>([
    // Catches instructions that don't load for an issue that somebody outside the repository opened.
    [
      "an issue on the default branch",
      { revision: DEFAULT_BRANCH_REVISION, stored: { kind: "issue", origin: {} } },
      ["Trusted", "repository-branch"],
    ],
    // Catches a run about a fork's pull request that is trusted because it starts on the default
    // branch: its agent can fetch the fork's commit, and the harness then reads its configuration.
    [
      "the default branch in a run about a fork's pull request",
      { revision: DEFAULT_BRANCH_REVISION, event: fork, stored: { kind: "pr", origin: fork } },
      ["Locked", "fork"],
    ],
    // Catches a run about the repository's own pull request that is locked on the default branch.
    [
      "the default branch in a run about a pull request from the repository",
      {
        revision: DEFAULT_BRANCH_REVISION,
        event: ownBranch,
        stored: { kind: "pr", origin: ownBranch },
      },
      ["Trusted", "repository-branch"],
    ],
    // Catches a fork that one of the two payloads reports and the other one hides.
    [
      "a pull request that only the stored item reports as a fork's",
      { revision: head, event: ownBranch, stored: { kind: "pr", origin: fork } },
      ["Locked", "fork"],
    ],
    [
      "a pull request from a branch of the repository",
      { revision: head, event: ownBranch, stored: { kind: "pr", origin: ownBranch } },
      ["Trusted", "repository-branch"],
    ],
    // Catches the default that lets anyone run a hook with the attempt's credential.
    [
      "a pull request from a fork",
      { revision: head, event: fork, stored: { kind: "pr", origin: fork } },
      ["Locked", "fork"],
    ],
    // Catches a payload stored before the upgrade that passes for the repository's own branch.
    [
      "a pull request whose origin nothing records",
      { revision: head, stored: { kind: "pr", origin: {} } },
      ["Locked", "unknown"],
    ],
    // Catches a retry of a run from before the upgrade that stays locked after a poll read the flag.
    [
      "a pull request whose origin only the stored item has",
      { revision: head, stored: { kind: "pr", origin: ownBranch } },
      ["Trusted", "repository-branch"],
    ],
    // Catches a source that reads nothing, such as one whose plugin isn't running, taken for "not a
    // pull request": a fork's hooks would then run.
    [
      "a commit whose source reads no pull request",
      { revision: head, event: ownBranch, stored: { kind: "issue", origin: ownBranch } },
      ["Locked", "unknown"],
    ],
    [
      "a commit whose item isn't stored",
      { revision: head, event: ownBranch },
      ["Locked", "unknown"],
    ],
    [
      "a commit whose item can't be read",
      { revision: head, event: ownBranch, stored: "unreadable" },
      ["Locked", "unknown"],
    ],
    // Catches a fork's pull request that is trusted on the default branch because its item can't
    // be read at that moment.
    [
      "the default branch in a run whose item can't be read",
      { revision: DEFAULT_BRANCH_REVISION, event: fork, stored: "unreadable" },
      ["Locked", "unknown"],
    ],
    // Catches a pull request without a reading, such as one stored before the upgrade, that passes
    // for an issue on the default branch.
    [
      "the default branch in a run about a pull request whose origin nothing records",
      { revision: DEFAULT_BRANCH_REVISION, stored: { kind: "pr", origin: {} } },
      ["Locked", "unknown"],
    ],
    [
      "a fork with the mode all",
      { mode: "all", revision: head, event: fork, stored: { kind: "pr", origin: fork } },
      ["Trusted", "setting"],
    ],
    [
      "the default branch with the mode none",
      { mode: "none", revision: DEFAULT_BRANCH_REVISION },
      ["Locked", "setting"],
    ],
  ])("decides for %s", ([, checkout, expected]) =>
    Effect.gen(function* () {
      const { trust } = yield* decide(checkout);
      assert(Option.isSome(trust));
      assert.deepStrictEqual([trust.value._tag, trust.value.reason], [...expected]);
    }),
  );

  // Catches a transcript that says the opposite of what happened: that an agent works without the
  // configuration that its harness loaded, or that Claude Code loaded a fork's.
  it.effect.each<readonly [string, Checkout, Option.Option<string>]>([
    ["antigravity", { revision: head, event: fork }, Option.some("antigravity")],
    [
      "antigravity",
      { mode: "none", revision: DEFAULT_BRANCH_REVISION },
      Option.some("antigravity"),
    ],
    ["claude", { revision: head, event: fork }, Option.none()],
  ])("tells whether %s loads the configuration without trust", ([harness, checkout, loadedBy]) =>
    Effect.gen(function* () {
      const { trust, lines } = yield* decide({
        stored: { kind: "pr", origin: fork },
        ...checkout,
        harness,
      });
      assert(Option.isSome(trust) && trust.value._tag === "Locked");
      assert.deepStrictEqual(trust.value.loadedBy, loadedBy);
      assert.include(
        jsonKey(lines),
        Option.isSome(loadedBy)
          ? "The harness loads the repository's configuration"
          : "The repository's configuration isn't loaded",
      );
    }),
  );

  // Catches a reattached attempt that gets another decision than the one that it started with.
  it.effect("decides nothing for an attempt that reattaches", () =>
    Effect.gen(function* () {
      const { trust, lines } = yield* decide({ revision: DEFAULT_BRANCH_REVISION, reattach: true });
      assert.deepStrictEqual(trust, Option.none());
      assert.deepStrictEqual(lines, []);
    }),
  );

  // Catches a silent lock: nobody could tell why an agent ignored the repository's instructions.
  it.effect("logs the decision, the mode, and the reason with the attempt", () =>
    Effect.gen(function* () {
      const { lines } = yield* decide({
        revision: head,
        event: fork,
        stored: { kind: "pr", origin: fork },
      });
      assert.deepStrictEqual(lines, [
        [
          "The repository's configuration isn't loaded",
          {
            attemptId,
            runId: "run-1",
            repository: "acme/demo",
            revision: head,
            repositoryTrust: "Locked",
            mode: "members",
            reason: "fork",
          },
        ],
      ]);
    }),
  );
});
