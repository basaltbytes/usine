import { Effort } from "../src/agent/brain.ts";
import { describe, expect, it } from "@effect/vitest";
import { Effect, DateTime, Duration, Option, Result, Schema } from "effect";
import { AgentName } from "../src/agent/agent.ts";
import { BrainSpec, Harness, ModelId } from "../src/agent/brain.ts";
import { ChildSessionBudget, ChildSessionCount } from "../src/agent/session.ts";
import {
  type Attempt,
  AttemptId,
  ContainerOutOfMemoryKills,
  MAX_KILLED_PROCESSES,
  MemoryKilledProcess,
  OutOfMemoryKills,
  AttemptNumber,
  AttemptWindow,
  attemptWindowsOf,
  capacityBackoff,
  type CapacityRefusals,
  capacityRefusals,
  pendingProviderRetry,
  describeOutOfMemoryKills,
  shouldAutoRetry,
  totalOutOfMemoryKills,
  windowsOverlap,
} from "../src/attempt/attempt.ts";
import {
  GitHubPushFailure,
  AgentFailure,
  ChildSessionBudgetFailure,
  DefectFailure,
  InfraFailure,
  ProviderCapacityFailure,
  failureAfterIssues,
  isAutoRetryableFailure,
  messageAfterIssues,
  RunawayFailure,
} from "../src/attempt/failure.ts";
import { AttemptAwaitingCi, AttemptFailed } from "../src/attempt/outcome.ts";
import { SalvageRetained } from "../src/attempt/salvage.ts";
import { RunId } from "../src/run/run.ts";
import { Running } from "../src/run/state.ts";
import {
  ContainerId,
  ContainerMemoryMib,
  type CredentialHolderOf,
  GatewayCredentialHolder,
  SshDestination,
  WorkerCredentialHolder,
  WorkerName,
} from "../src/worker.ts";
import { IssueNumber } from "../src/issue.ts";
import { RepositoryName } from "../src/repository.ts";

const infra = InfraFailure.make({
  message: "worker unreachable",
  cause: new Error("ECONNREFUSED"),
});
const defect = DefectFailure.make({ message: "executor crashed", cause: new Error("bug") });
const agent = AgentFailure.make({ message: "agent reported failure" });
const runaway = RunawayFailure.make({ ceiling: "tokens" });
const childBudget = ChildSessionBudgetFailure.make({
  maxChildren: ChildSessionBudget.make(4),
  attemptedChildren: ChildSessionCount.make(5),
});
const n = AttemptNumber.make;

describe("auto-retry law", () => {
  it("infrastructure and capacity failures permit automatic retries", () => {
    expect(isAutoRetryableFailure(infra)).toBe(true);
    expect(isAutoRetryableFailure(ProviderCapacityFailure.make({ message: "At capacity" }))).toBe(
      true,
    );
    expect(isAutoRetryableFailure(agent)).toBe(false);
    expect(isAutoRetryableFailure(defect)).toBe(false);
    expect(isAutoRetryableFailure(runaway)).toBe(false);
    expect(isAutoRetryableFailure(childBudget)).toBe(false);
  });

  const failed = (failure: InfraFailure | ProviderCapacityFailure) => ({
    outcome: Option.some(AttemptFailed.make({ failure })),
  });
  const capacity = ProviderCapacityFailure.make({ message: "At capacity" });
  const unpushed = InfraFailure.make({ message: "unpushed", cause: "", branchUnpushed: true });
  const cut = InfraFailure.make({ message: "cut", cause: "", cutBeforeAgentStarted: true });

  it.effect("keeps older infrastructure failures retryable when no issues were recorded", () =>
    Effect.gen(function* () {
      const encoded = {
        _tag: "InfraFailure",
        message: "worker unreachable",
        cause: "ECONNREFUSED",
      } as const;
      const legacy = yield* Schema.decodeEffect(InfraFailure)(encoded);
      expect(isAutoRetryableFailure(legacy)).toBe(true);
      const reencoded = yield* Schema.encodeEffect(InfraFailure)(legacy);
      expect(reencoded).toStrictEqual(encoded);
      // Only an absent key means that the agent hadn't finished.
      const refused = yield* Effect.result(
        Schema.decodeUnknownEffect(InfraFailure)({ ...encoded, agentFinished: false }),
      );
      expect(Result.isFailure(refused)).toBe(true);
      // A failure with both keys would forbid a retry and ask for one.
      const both = yield* Effect.flip(
        Schema.decodeEffect(InfraFailure)({
          ...encoded,
          agentFinished: true,
          branchUnpushed: true,
        }),
      );
      expect(both.message).toBe("Expected agentFinished or branchUnpushed, not both");
      expect(() =>
        InfraFailure.make({ message: "", cause: "", agentFinished: true, branchUnpushed: true }),
      ).toThrow();
      // Each would let a restart override a rule that stops or limits the retry.
      const cutEncoded = { ...encoded, cutBeforeAgentStarted: true } as const;
      for (const contradictory of [
        { ...cutEncoded, agentFinished: true },
        { ...cutEncoded, branchUnpushed: true },
        { ...cutEncoded, reportedIssues: [7] },
      ] as const) {
        const rejected = yield* Effect.flip(Schema.decodeEffect(InfraFailure)(contradictory));
        expect(rejected.message).toContain("Expected cutBeforeAgentStarted without");
      }
      const notCut = yield* Effect.result(
        Schema.decodeUnknownEffect(InfraFailure)({ ...encoded, cutBeforeAgentStarted: false }),
      );
      expect(Result.isFailure(notCut)).toBe(true);
      expect(() =>
        InfraFailure.make({
          message: "",
          cause: "",
          cutBeforeAgentStarted: true,
          reportedIssues: Option.some([IssueNumber.make(7)]),
        }),
      ).toThrow();
    }),
  );

  // Without the stored reason, statistics count a canceled CI run as the agent's failure.
  it.effect("a stored failure keeps that GitHub canceled CI", () =>
    Effect.gen(function* () {
      const encoded = {
        _tag: "InfraFailure",
        message: "CI was canceled",
        cause: "canceled",
        ciCanceled: true,
      } as const;
      const failure = yield* Schema.decodeEffect(InfraFailure)(encoded);
      expect(failure.ciCanceled).toBe(true);
      const reencoded = yield* Schema.encodeEffect(InfraFailure)(failure);
      expect(reencoded).toStrictEqual(encoded);
      // Each says that the attempt never reached a CI wait.
      for (const contradictory of [
        { ...encoded, agentFinished: true },
        { ...encoded, branchUnpushed: true },
        { ...encoded, cutBeforeAgentStarted: true },
      ] as const) {
        const rejected = yield* Effect.flip(Schema.decodeEffect(InfraFailure)(contradictory));
        expect(rejected.message).toBe(
          "Expected ciCanceled without agentFinished, branchUnpushed, or cutBeforeAgentStarted",
        );
      }
    }),
  );

  it("preserves the public schema identifier of an infrastructure failure", () => {
    expect(InfraFailure.identifier).toBe("AttemptFailure/InfraFailure");
  });

  it.effect(
    "names reported issues, prevents automatic retries after them, and leaves defects intact",
    () =>
      Effect.gen(function* () {
        const id = AttemptId.make("attempt-1");
        const issues = [IssueNumber.make(7), IssueNumber.make(9)];
        const refused = yield* failureAfterIssues(id, capacity, issues);
        expect(isAutoRetryableFailure(refused)).toBe(false);
        expect(refused.message).toContain("#7, #9");
        const reported = yield* failureAfterIssues(id, agent, issues);
        expect(reported._tag).toBe("AgentFailure");
        expect(reported.message).toContain("#7, #9");
        // A message such as an HTTP status has no final period, which ran the two sentences
        // together. A period inside the message, as in a host name, doesn't end it.
        const unpunctuated = AgentFailure.make({
          message: "api.github.com returned HTTP status 422",
        });
        expect((yield* failureAfterIssues(id, unpunctuated, issues)).message).toContain(
          "status 422. The attempt reported",
        );
        for (const message of ["Failed?", "Failed!"])
          expect(
            (yield* failureAfterIssues(id, AgentFailure.make({ message }), issues)).message,
          ).toContain(`${message} The attempt reported`);
        // An outcome's refusal goes through the same sentence when the run opened no issue.
        expect(messageAfterIssues("Label refused", [])).toBe("Label refused");
        const unreachable = yield* failureAfterIssues(id, infra, issues);
        expect(isAutoRetryableFailure(unreachable)).toBe(false);
        expect(unreachable).not.toHaveProperty("agentFinished");
        expect(unreachable).not.toHaveProperty("branchUnpushed");
        // The engine adds the memory kills to the message of a failure that keeps the key.
        const unpushedAfterIssues = yield* failureAfterIssues(id, unpushed, issues);
        expect(unpushedAfterIssues).toMatchObject({ branchUnpushed: true });
        expect(
          shouldAutoRetry({ failure: unpushedAfterIssues, earlier: [], maxAutoAttempts: n(3) }),
        ).toBe(false);
        const crashed = yield* failureAfterIssues(id, defect, issues);
        expect(crashed).toBe(defect);
      }),
  );

  it.effect("keeps a finished agent's failure for the operator when it also reported issues", () =>
    Effect.gen(function* () {
      const id = AttemptId.make("attempt-1");
      const unverified = InfraFailure.make({
        message: "GitHub couldn't be read.",
        cause: "HTTP 502",
        agentFinished: true,
      });
      expect(isAutoRetryableFailure(unverified)).toBe(false);
      const issues = [IssueNumber.make(7)] as const;
      const reported = yield* failureAfterIssues(id, unverified, issues);
      expect(reported).toMatchObject({
        _tag: "InfraFailure",
        cause: "HTTP 502",
        reportedIssues: Option.some(issues),
        agentFinished: true,
      });
      // The message already ends in a period, so it doesn't get a second one.
      expect(reported.message).toContain("GitHub couldn't be read. The attempt reported #7.");
      // A second pass, as after an executor's own check, doesn't repeat the issues in the message.
      const again = yield* failureAfterIssues(id, reported, issues);
      expect(again).toBe(reported);
    }),
  );

  it("automatic retries stop at the cap and never start for a non-retryable failure", () => {
    expect(shouldAutoRetry({ failure: infra, earlier: [], maxAutoAttempts: n(3) })).toBe(true);
    expect(
      shouldAutoRetry({
        failure: infra,
        earlier: [failed(infra), failed(infra)],
        maxAutoAttempts: n(3),
      }),
    ).toBe(false);
    expect(shouldAutoRetry({ failure: agent, earlier: [], maxAutoAttempts: n(3) })).toBe(false);
  });

  it("retries a session that left its branch unpushed once in a run", () => {
    const retries = (earlier: ReadonlyArray<Pick<Attempt, "outcome">>) =>
      shouldAutoRetry({ failure: unpushed, earlier, maxAutoAttempts: n(3) });
    const awaitedCi = { outcome: Option.some(AttemptAwaitingCi.make()) };
    expect(retries([awaitedCi])).toBe(true);
    expect(retries([failed(infra)])).toBe(true);
    expect(retries([failed(unpushed)])).toBe(false);
    // The refusal doesn't count toward the cap, so only the earlier unpushed branch stops this one.
    expect(retries([failed(unpushed), failed(capacity)])).toBe(false);
  });

  it("counts unpushed branches and other infrastructure failures toward one cap", () => {
    const retries = (
      failure: InfraFailure,
      earlier: ReadonlyArray<InfraFailure | ProviderCapacityFailure>,
    ) => shouldAutoRetry({ failure, earlier: earlier.map(failed), maxAutoAttempts: n(3) });
    // An earlier unpushed branch doesn't use up the retries of another failure.
    expect(retries(infra, [unpushed])).toBe(true);
    expect(retries(infra, [unpushed, infra])).toBe(false);
    expect(retries(infra, [infra, unpushed])).toBe(false);
    expect(retries(unpushed, [infra, infra])).toBe(false);
  });

  it("always retries after a restart cut the preparation, and doesn't count the cut Attempts", () => {
    const retries = (failure: InfraFailure, earlier: ReadonlyArray<InfraFailure>) =>
      shouldAutoRetry({ failure, earlier: earlier.map(failed), maxAutoAttempts: n(3) });
    expect(retries(cut, [cut, cut, cut])).toBe(true);
    // Earlier failures that used up the cap don't make a restart fail the Run.
    expect(retries(cut, [infra, infra])).toBe(true);
    expect(retries(infra, [cut, cut, infra])).toBe(true);
    expect(retries(infra, [cut, infra, infra])).toBe(false);
  });

  it("always retries a capacity refusal, and doesn't count refusals toward the cap", () => {
    const refusals = Array.from({ length: 10 }, () => failed(capacity));
    expect(shouldAutoRetry({ failure: capacity, earlier: refusals, maxAutoAttempts: n(3) })).toBe(
      true,
    );
    // Earlier infrastructure failures that used up the cap don't fail a usage limit.
    expect(
      shouldAutoRetry({
        failure: capacity,
        earlier: [failed(infra), failed(infra)],
        maxAutoAttempts: n(3),
      }),
    ).toBe(true);
    expect(
      shouldAutoRetry({
        failure: infra,
        earlier: [...refusals, failed(infra)],
        maxAutoAttempts: n(3),
      }),
    ).toBe(true);
  });
});

it("describes one or several memory kills, also when the kernel log named no process", () => {
  const describeKills = (kills: number, commands: ReadonlyArray<string>) =>
    describeOutOfMemoryKills(
      OutOfMemoryKills.make({
        kills,
        memoryMib: ContainerMemoryMib.make(512),
        processes: commands.map((command, pid) =>
          MemoryKilledProcess.make({ command, pid: pid + 1 }),
        ),
      }),
    );
  expect(describeKills(3, ["node", "chromium", "node"])).toBe(
    "3 processes were killed for memory (node, chromium, limit 512 MiB).",
  );
  expect(describeKills(3, [])).toBe("3 processes were killed for memory (limit 512 MiB).");
  expect(describeKills(1, ["node"])).toBe("A process was killed for memory (node, limit 512 MiB).");
});

describe("provider retry deadline", () => {
  const endedAt = DateTime.makeUnsafe("2026-11-11T03:00:00Z");
  const opus = BrainSpec.make({
    harness: Harness.make("claude"),
    model: ModelId.make("opus"),
    options: { effort: Effort.make("high") },
  });
  /** Attempt `number`, which the provider refused on `worker` with `brain`. */
  const refused = (
    number: number,
    resetsAt: Option.Option<DateTime.Utc>,
    worker: string = "local",
    brain: BrainSpec = opus,
  ) => ({
    number: n(number),
    outcome: Option.some(
      AttemptFailed.make({
        failure: ProviderCapacityFailure.make({ message: "Usage limit reached", resetsAt }),
      }),
    ),
    endedAt: Option.some(endedAt),
    worker: WorkerName.make(worker),
    brain,
  });
  const ownLogins: CredentialHolderOf = (worker) => WorkerCredentialHolder.make({ worker });
  const numbers = ({
    streak,
    elsewhere,
  }: CapacityRefusals<{ readonly number: AttemptNumber }>) => ({
    streak: streak.map(({ number }) => number),
    elsewhere: elsewhere.map(({ number }) => number),
  });
  const retryAt = (refusals: number, resetsAt: Option.Option<DateTime.Utc>) =>
    pendingProviderRetry(
      Running.make(),
      Array.from({ length: refusals }, (_, index) =>
        refused(index + 1, index === refusals - 1 ? resetsAt : Option.none()),
      ),
      ownLogins,
    ).pipe(Option.map(({ retryAt }) => DateTime.formatIso(retryAt)));

  it.each([
    [1, Option.none(), "2026-11-11T03:05:00.000Z"],
    [2, Option.none(), "2026-11-11T03:15:00.000Z"],
    [3, Option.none(), "2026-11-11T03:30:00.000Z"],
    [4, Option.none(), "2026-11-11T04:00:00.000Z"],
    [9, Option.none(), "2026-11-11T04:00:00.000Z"],
    [1, Option.some(DateTime.makeUnsafe("2026-11-11T05:00:00Z")), "2026-11-11T05:00:00.000Z"],
    [2, Option.some(DateTime.makeUnsafe("2026-11-11T03:01:00Z")), "2026-11-11T03:15:00.000Z"],
  ] as const)(
    "retries after %i consecutive refusals no earlier than the backoff or the reported reset time",
    (refusals, resetsAt, expected) => {
      expect(retryAt(refusals, resetsAt)).toStrictEqual(Option.some(expected));
    },
  );

  it("grows the backoff to a 60-minute ceiling", () => {
    expect(
      [1, 2, 3, 4, 5, 50].map((refusals) => Duration.toMinutes(capacityBackoff(refusals))),
    ).toStrictEqual([5, 15, 30, 60, 60, 60]);
  });

  it.each([
    ["doesn't report one", Option.none()],
    ["reports an earlier one", Option.some(DateTime.makeUnsafe("2026-11-11T05:00:00Z"))],
  ] as const)(
    "keeps the wait for an earlier refusal's reset when a later refusal %s",
    (_, later) => {
      const reset = DateTime.makeUnsafe("2026-11-11T08:00:00Z");
      const retry = pendingProviderRetry(
        Running.make(),
        [refused(1, Option.some(reset)), refused(2, later)],
        ownLogins,
      );
      expect(Option.map(retry, ({ retryAt }) => DateTime.formatIso(retryAt))).toStrictEqual(
        Option.some("2026-11-11T08:00:00.000Z"),
      );
    },
  );

  it("counts only the refusals in the capacity group of the latest one", () => {
    const sonnet = BrainSpec.make({ ...opus, model: ModelId.make("sonnet") });
    const retry = pendingProviderRetry(
      Running.make(),
      [
        refused(1, Option.none()),
        refused(2, Option.none(), "remote"),
        refused(3, Option.none(), "local", sonnet),
        refused(4, Option.none()),
        refused(5, Option.none()),
      ],
      ownLogins,
    );
    expect(Option.map(retry, ({ retryAt }) => DateTime.formatIso(retryAt))).toStrictEqual(
      Option.some("2026-11-11T03:30:00.000Z"),
    );
  });

  it("counts the refusals on Workers behind one Gateway that holds the credential in one group", () => {
    const gateway = GatewayCredentialHolder.make({ destination: SshDestination.make("gateway") });
    const behindGateway: CredentialHolderOf = () => gateway;
    const alternating = [
      refused(1, Option.none()),
      refused(2, Option.none(), "remote"),
      refused(3, Option.none()),
      refused(4, Option.none(), "remote"),
    ];
    const retry = (holderOf: CredentialHolderOf) =>
      pendingProviderRetry(Running.make(), alternating, holderOf).pipe(
        Option.map(({ retryAt }) => DateTime.formatIso(retryAt)),
      );
    expect(retry(behindGateway)).toStrictEqual(Option.some("2026-11-11T04:00:00.000Z"));
    expect(retry(ownLogins)).toStrictEqual(Option.some("2026-11-11T03:15:00.000Z"));
  });

  it("returns the refusals since the last Attempt that the provider didn't refuse, in the group of the latest one, newest first", () => {
    const attempts = [
      refused(1, Option.none()),
      {
        ...refused(2, Option.none()),
        outcome: Option.some(AttemptFailed.make({ failure: infra })),
      },
      refused(3, Option.none()),
      refused(4, Option.none(), "remote"),
      refused(5, Option.none()),
      refused(6, Option.none()),
    ];
    expect(numbers(capacityRefusals(attempts, ownLogins))).toStrictEqual({
      streak: [6, 5, 3],
      elsewhere: [4],
    });
    expect(numbers(capacityRefusals(attempts.slice(0, 4), ownLogins))).toStrictEqual({
      streak: [4],
      elsewhere: [3],
    });
    expect(numbers(capacityRefusals(attempts.slice(0, 2), ownLogins))).toStrictEqual({
      streak: [],
      elsewhere: [],
    });
    expect(numbers(capacityRefusals([], ownLogins))).toStrictEqual({ streak: [], elsewhere: [] });
  });

  it("keeps the refusals of another harness out of the streak when an edit and retry keeps the model", () => {
    const codex = BrainSpec.make({ ...opus, harness: Harness.make("codex") });
    const attempts = [
      refused(1, Option.none()),
      refused(2, Option.none()),
      refused(3, Option.none(), "local", codex),
    ];
    expect(numbers(capacityRefusals(attempts, ownLogins))).toStrictEqual({
      streak: [3],
      elsewhere: [2, 1],
    });
  });

  it("counts only the refusals since the last Attempt that the provider didn't refuse", () => {
    const retry = pendingProviderRetry(
      Running.make(),
      [
        refused(1, Option.none()),
        {
          ...refused(2, Option.none()),
          outcome: Option.some(AttemptFailed.make({ failure: infra })),
        },
        refused(3, Option.none()),
        refused(4, Option.none()),
      ],
      ownLogins,
    );
    expect(Option.map(retry, ({ retryAt }) => DateTime.formatIso(retryAt))).toStrictEqual(
      Option.some("2026-11-11T03:15:00.000Z"),
    );
  });

  it.effect("decodes a stored capacity failure without a reset time", () =>
    Effect.gen(function* () {
      const failure = yield* Schema.decodeEffect(ProviderCapacityFailure)({
        _tag: "ProviderCapacityFailure",
        message: "At capacity",
      });
      expect(Option.isNone(failure.resetsAt)).toBe(true);
    }),
  );
});

describe("Attempt windows", () => {
  const window = (id: string, startedAt: string, endedAt: string | null) =>
    AttemptWindow.make({
      attemptId: AttemptId.make(id),
      startedAt: DateTime.makeUnsafe(startedAt),
      endedAt: endedAt === null ? Option.none() : Option.some(DateTime.makeUnsafe(endedAt)),
    });

  it("counts a same-second retry as a comment overlap but excludes only other runs for issues", () => {
    const runId = RunId.make("fix");
    const agent = AgentName.make("developer");
    const first = window("fix/1", "2026-10-21T11:00:00Z", "2026-10-21T12:00:00.400Z");
    const retry = window("fix/2", "2026-10-21T12:00:00.700Z", null);
    const other = window("triage/1", "2026-10-21T11:05:00Z", "2026-10-21T11:10:00Z");
    const windows = attemptWindowsOf({ runId, agent, window: retry }, [
      { runId, agent, window: first },
      { runId: RunId.make("triage"), agent, window: other },
    ]);
    expect(windows.overlapping).toStrictEqual([first]);
    expect(windows.run).toStrictEqual({ attempts: [first, retry], overlapping: [other] });
  });

  // GitHub timestamps a comment posted at 12:00:00.600 as 12:00:00, which is inside both windows.
  it("overlap when one ends in the second the other starts, and never once it ended a second before", () => {
    const ended = window("review/1", "2026-10-21T11:00:00.000Z", "2026-10-21T12:00:00.400Z");
    expect(windowsOverlap(ended, window("fix/1", "2026-10-21T12:00:00.700Z", null))).toBe(true);
    expect(windowsOverlap(window("fix/1", "2026-10-21T12:00:00.700Z", null), ended)).toBe(true);
    expect(windowsOverlap(ended, window("fix/1", "2026-10-21T12:00:01.000Z", null))).toBe(false);
  });
});

describe("retained push refusal", () => {
  it.effect(
    "reads older retained salvage and preserves a non-retryable push failure through JSON",
    () =>
      Effect.gen(function* () {
        const legacy = {
          _tag: "Retained",
          path: "/checkout",
          commit: null,
          message: "push failed",
        } as const;
        expect(
          Option.isNone((yield* Schema.decodeEffect(SalvageRetained)(legacy)).pushFailure),
        ).toBe(true);
        const failure = GitHubPushFailure.make({
          repository: RepositoryName.make("acme/demo"),
          ref: "refs/heads/usine/salvage/run/1",
          message: "GitHub refused the push (HTTP 403)",
        });
        expect(isAutoRetryableFailure(failure)).toBe(false);
        const retained = SalvageRetained.make({
          ...legacy,
          commit: Option.none(),
          pushFailure: Option.some(failure),
        });
        const json = Schema.fromJsonString(SalvageRetained);
        const decodedValue1 = yield* Schema.encodeEffect(json)(retained);
        const decodedValue2 = yield* Schema.decodeEffect(json)(decodedValue1);
        expect(decodedValue2).toEqual(retained);
      }),
  );
});

describe("older OOM records", () => {
  it.effect("decodes records from before process details were collected", () =>
    Effect.gen(function* () {
      const fields = { kills: 2, memoryMib: 6656 };
      const total = yield* Schema.decodeEffect(OutOfMemoryKills)(fields);
      const container = yield* Schema.decodeEffect(ContainerOutOfMemoryKills)({
        ...fields,
        container: "a".repeat(64),
      });
      expect(total.processes).toEqual([]);
      expect(container.processes).toEqual([]);
    }),
  );
});

describe("killed process lists", () => {
  const processes = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      MemoryKilledProcess.make({ command: "node", pid: index + 1 }),
    );
  const container = "a".repeat(64);

  it.effect("keeps the first processes of a record written before the cap", () =>
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeEffect(ContainerOutOfMemoryKills)({
        container,
        kills: MAX_KILLED_PROCESSES + 5,
        memoryMib: 6656,
        processes: processes(MAX_KILLED_PROCESSES + 5),
      });
      expect(decoded.kills).toBe(MAX_KILLED_PROCESSES + 5);
      expect(decoded.processes).toEqual(processes(MAX_KILLED_PROCESSES));
    }),
  );

  it("caps the processes of the containers together and counts every kill", () => {
    const record = (count: number) =>
      ContainerOutOfMemoryKills.make({
        container: ContainerId.make(container),
        kills: count,
        memoryMib: ContainerMemoryMib.make(6656),
        processes: processes(count),
      });
    const total = totalOutOfMemoryKills([record(MAX_KILLED_PROCESSES), record(3)]);
    expect(total.kills).toBe(MAX_KILLED_PROCESSES + 3);
    expect(total.processes).toHaveLength(MAX_KILLED_PROCESSES);
  });
});
