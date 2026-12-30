import { assert, describe, it } from "@effect/vitest";
import { Harness, ModelId } from "@usine/core/agent/brain";
import { AttemptId, CapacityGroup } from "@usine/core/attempt";
import { LoopName } from "@usine/core/loop";
import { RunId } from "@usine/core/run";
import {
  GatewayCredentialHolder,
  SshDestination,
  WorkerCredentialHolder,
  WorkerName,
} from "@usine/core/worker";
import { DateTime, Duration, Option } from "effect";
import {
  answered,
  type CapacityRefusal,
  type CapacityState,
  claim,
  emptyCapacity,
  force,
  nominate,
  refused,
  settled,
  turn,
  waitsOf,
} from "../src/engine/capacity/state.ts";

const loop = LoopName.make("review");
const claude = CapacityGroup.make({
  harness: Harness.make("claude"),
  model: ModelId.make("opus"),
  holder: WorkerCredentialHolder.make({ worker: WorkerName.make("local") }),
});
const elsewhere = CapacityGroup.make({
  ...claude,
  holder: WorkerCredentialHolder.make({ worker: WorkerName.make("remote") }),
});
const sonnet = CapacityGroup.make({ ...claude, model: ModelId.make("sonnet") });
const at = (minutes: number) =>
  Duration.minutes(minutes).pipe(Duration.toMillis, DateTime.makeUnsafe);
const run = (name: string) => RunId.make(name);

/** A refusal of an Attempt of `runId` in `group` that ran from `startedAt` to `endedAt`. */
const refusal = (
  runId: RunId,
  startedAt: number,
  endedAt: number,
  group: CapacityGroup = claude,
): CapacityRefusal => ({
  runId,
  loop,
  group,
  attemptId: AttemptId.make(`${runId}/${endedAt}`),
  startedAt: at(startedAt),
  endedAt: at(endedAt),
  message: "You've hit your limit",
  resetsAt: Option.none(),
});

/** Applies `refusals` in order to an empty state. */
const refusedAll = (...refusals: ReadonlyArray<CapacityRefusal>): CapacityState =>
  refusals.reduce((state, next) => refused(state, next)[1], emptyCapacity);

const claimAt = (
  state: CapacityState,
  runId: RunId,
  now: number,
  group: CapacityGroup = claude,
  capacityTurn: "Due" | "Forced" = "Due",
) => claim(state, { runId, loop, group, turn: capacityTurn, now: at(now) });

describe("capacity state", () => {
  it("ignores a refusal that ended before the provider last answered in its group", () => {
    const marked = refusedAll(refusal(run("a"), 0, 1));
    const [, released] = answered(marked, {
      runId: run("b"),
      group: claude,
      startedAt: at(2),
      now: at(3),
    });
    // An Attempt that was already running when the provider recovered reports its refusal late.
    const [outcome, after] = refused(released, refusal(run("c"), 0, 2));
    assert.strictEqual(outcome, "Stale");
    assert.deepStrictEqual(waitsOf(after), []);
  });

  it("keeps the group at capacity when an Attempt that started before its latest refusal answers", () => {
    const marked = refusedAll(refusal(run("a"), 0, 5));
    const [outcome, after] = answered(marked, {
      runId: run("b"),
      group: claude,
      startedAt: at(1),
      now: at(6),
    });
    assert.strictEqual(outcome._tag, "Earlier");
    assert.deepStrictEqual(
      waitsOf(after).map(({ runIds }) => runIds),
      [[run("a")]],
    );
  });

  it("makes a new Run wait while another Attempt tests the group, even after its next try", () => {
    const marked = refusedAll(refusal(run("a"), 0, 0));
    const [tested, probing] = claimAt(marked, run("a"), 5);
    assert.strictEqual(tested.claim, "Probe");
    const [late, after] = claimAt(probing, run("b"), 6);
    assert.strictEqual(late.claim, "Wait");
    assert.deepStrictEqual(waitsOf(after)[0]?.runIds, [run("b")]);
  });

  it("lets Runs on another model or Worker start while a group is at capacity", () => {
    const marked = refusedAll(refusal(run("a"), 0, 0));
    const claims = [sonnet, elsewhere, claude].map(
      (group, index) => claimAt(marked, run(`new-${index}`), 1, group)[0].claim,
    );
    assert.deepStrictEqual(claims, ["Free", "Free", "Wait"]);
  });

  it("keeps a Worker and a Gateway with the same name in separate groups", () => {
    const worker = CapacityGroup.make({
      ...claude,
      holder: WorkerCredentialHolder.make({ worker: WorkerName.make("usine-gateway") }),
    });
    const gateway = CapacityGroup.make({
      ...claude,
      holder: GatewayCredentialHolder.make({ destination: SshDestination.make("usine-gateway") }),
    });
    const marked = refusedAll(refusal(run("a"), 0, 0, worker));
    assert.strictEqual(claimAt(marked, run("b"), 1, gateway)[0].claim, "Free");
    assert.strictEqual(claimAt(marked, run("c"), 1, worker)[0].claim, "Wait");
  });

  // Catches a Run that keeps the others from testing the group while it waits for its Worker, and
  // two Runs that test it at once.
  it("lets every waiting Run look for a slot at the next try, and the first with one test the group", () => {
    const marked = refusedAll(refusal(run("a"), 0, 0), refusal(run("b"), 0, 0));
    const [first, afterFirst] = turn(marked, run("a"), at(5));
    const [second, afterSecond] = turn(afterFirst, run("b"), at(5));
    assert.deepStrictEqual([first._tag, second._tag], ["Due", "Due"]);
    const [tested, probing] = claimAt(afterSecond, run("b"), 5);
    const [late, waiting] = claimAt(probing, run("a"), 5);
    assert.deepStrictEqual([tested.claim, late.claim], ["Probe", "Wait"]);
    // The Run that lost gives its slot back and looks for none while the other tests the group.
    assert.strictEqual(turn(waiting, run("a"), at(5))[0]._tag, "AwaitProbe");
  });

  // Catches a Run that calls the provider on another Worker's login at the try that another Run made.
  it("keeps a Run waiting for its group when it gets a slot for another after a Run that tests its group", () => {
    const marked = refusedAll(refusal(run("a"), 0, 0), refusal(run("b"), 0, 0));
    const [, probing] = claimAt(marked, run("a"), 5);
    const [, refusedAgain] = refused(probing, refusal(run("a"), 5, 5));
    for (const state of [probing, refusedAgain]) {
      const [claimed, after] = claimAt(state, run("b"), 5, elsewhere);
      assert.strictEqual(claimed.claim, "Stay");
      assert.isTrue(waitsOf(after)[0]?.runIds.includes(run("b")));
      assert.strictEqual(claimAt(state, run("b"), 5, elsewhere, "Forced")[0].claim, "Free");
    }
    // Before another Run tests the group, a slot for a free group starts the Run there.
    assert.strictEqual(claimAt(marked, run("b"), 5, elsewhere)[0].claim, "Free");
  });

  // Catches a second Attempt that tests the group while one that an operator retry started does.
  it("makes the first Run with a slot wait when an operator retry tests the group before its claim", () => {
    const marked = refusedAll(refusal(run("a"), 0, 0), refusal(run("b"), 0, 0));
    const [, nominated] = nominate(marked, run("a"), "Due", at(5));
    const [retried, probing] = claimAt(nominated, run("b"), 5, claude, "Forced");
    const [late, after] = claimAt(probing, run("a"), 5);
    assert.deepStrictEqual([retried.claim, late.claim], ["Probe", "Wait"]);
    // Once that Attempt is refused too, both Runs wait for the next try.
    const [, refusedAgain] = refused(after, refusal(run("b"), 5, 5));
    assert.strictEqual(turn(refusedAgain, run("a"), at(6))[0]._tag, "Sleep");
  });

  // Catches a Run that goes on with a slot it got too late: once the test ends, it could start beside
  // the next Run that tests the group.
  it("makes a Run whose slot comes after another Run's claim wait for that Run's test", () => {
    const marked = refusedAll(refusal(run("a"), 0, 0), refusal(run("b"), 0, 0));
    const [, probing] = claimAt(marked, run("a"), 5);
    const [nomination, after] = nominate(probing, run("b"), "Due", at(6));
    assert.strictEqual(nomination._tag, "Later");
    assert.strictEqual(turn(after, run("b"), at(6))[0]._tag, "AwaitProbe");
  });

  // Catches a Run that tests the group before its next try, with a slot from the try before it.
  it("makes a Run whose slot comes after a new refusal wait for the next try", () => {
    const marked = refusedAll(refusal(run("a"), 0, 0), refusal(run("b"), 0, 0));
    const [, probing] = claimAt(marked, run("a"), 5);
    const [, refusedAgain] = refused(probing, refusal(run("a"), 5, 5));
    const [nomination, after] = nominate(refusedAgain, run("b"), "Due", at(6));
    assert.strictEqual(nomination._tag, "Later");
    assert.deepStrictEqual(turn(after, run("b"), at(6))[0], {
      _tag: "Sleep",
      until: at(20),
      group: claude,
    });
  });

  it("lets an operator retry that arrived before the claim test the group before its next try", () => {
    const marked = refusedAll(refusal(run("a"), 0, 0));
    // The retry arrived after the Run's wait ended and before it claimed the group.
    const [claimed, after] = claimAt(force(marked, run("a")), run("a"), 1);
    assert.deepStrictEqual([claimed.claim, claimed.forced], ["Probe", true]);
    assert.isFalse(after.forced.has(run("a")));
  });

  it("drops the group that a Run stops waiting for when it waits for another group", () => {
    const marked = refusedAll(refusal(run("a"), 0, 0), refusal(run("b"), 0, 3, elsewhere));
    const [claimed, after] = claimAt(marked, run("a"), 5, elsewhere);
    assert.strictEqual(claimed.claim, "Wait");
    const [wait, ...others] = waitsOf(after);
    assert.deepStrictEqual(others, []);
    assert.deepStrictEqual(wait?.group.holder, elsewhere.holder);
    assert.deepStrictEqual(wait?.runIds, [run("a"), run("b")]);
  });

  it("keeps a Run waiting for the group of its claim when it registers a refusal in another group again", () => {
    const marked = refusedAll(
      refusal(run("b"), 0, 1),
      refusal(run("b"), 6, 7),
      refusal(run("a"), 2, 3, elsewhere),
    );
    assert.strictEqual(turn(marked, run("a"), at(8))[0]._tag, "Due");
    // The Run whose turn came for `remote` got a slot on `local`, whose next try is at 22.
    const [claimed, waiting] = claimAt(marked, run("a"), 8);
    assert.strictEqual(claimed.claim, "Wait");
    const [outcome, after] = refused(waiting, refusal(run("a"), 2, 3, elsewhere));
    assert.strictEqual(outcome, "Elsewhere");
    assert.strictEqual(after, waiting);
    const [step] = turn(after, run("a"), at(8));
    assert.deepStrictEqual(step, { _tag: "Sleep", until: at(22), group: claude });
  });

  // A failure of the agent's work comes after the provider answered its requests.
  it.each(["Succeeded", "AgentFailure"] as const)(
    "releases the waiting Runs when the Attempt that tests the group ends with %s",
    (end) => {
      const marked = refusedAll(refusal(run("a"), 0, 0), refusal(run("b"), 0, 0));
      const [, probing] = claimAt(marked, run("a"), 5);
      const [outcome, after] = settled(probing, {
        runId: run("a"),
        group: claude,
        startedAt: at(5),
        end,
        now: at(6),
      });
      assert.deepStrictEqual(outcome, { _tag: "Released", runs: [[run("b"), loop]] });
      assert.deepStrictEqual(waitsOf(after), []);
    },
  );

  it.each(["InfraFailure", "ConfigurationFailure"] as const)(
    "lets another waiting Run test the group after the testing Attempt ends with %s",
    (end) => {
      const marked = refusedAll(refusal(run("a"), 0, 0), refusal(run("b"), 0, 0));
      const [, probing] = claimAt(marked, run("a"), 5);
      const [outcome, after] = settled(probing, {
        runId: run("a"),
        group: claude,
        startedAt: at(5),
        end,
        now: at(6),
      });
      assert.strictEqual(outcome._tag, "Left");
      const [next] = turn(after, run("b"), at(6));
      assert.deepStrictEqual(next, { _tag: "Due", group: claude });
    },
  );

  it("keeps the group at capacity when the testing Attempt is refused", () => {
    const marked = refusedAll(refusal(run("a"), 0, 0), refusal(run("b"), 0, 0));
    const [, probing] = claimAt(marked, run("a"), 5);
    const [outcome, after] = settled(probing, {
      runId: run("a"),
      group: claude,
      startedAt: at(5),
      end: "ProviderCapacityFailure",
      now: at(5),
    });
    assert.strictEqual(outcome._tag, "Refused");
    const [, waiting] = refused(after, refusal(run("a"), 5, 5));
    assert.deepStrictEqual(
      waitsOf(waiting).map(({ refusals, nextTryAt }) => [refusals, nextTryAt]),
      [[2, at(20)]],
    );
  });
});
