import { assert, it } from "@effect/vitest";
import * as RunState from "@usine/core/run/state";
import type { AttemptPhase } from "@usine/engine/engine";
import { RunSnapshot } from "@usine/engine/run-reader";
import { DateTime, Option } from "effect";
import {
  declaredWorkers,
  type EngineWaits,
  noWorkerWaits,
  runView,
} from "../src/operator/projection.ts";
import { now, runId, snapshot } from "./support/operator.ts";

const [attempt] = snapshot.attempts;
const restarted = DateTime.add(now, { minutes: 5 });

const view = (
  engine: EngineWaits["engine"],
  {
    state = RunState.Running.make(),
    reattached = false,
  }: { readonly state?: RunState.Open; readonly reattached?: boolean } = {},
) =>
  runView(
    RunSnapshot.make({
      ...snapshot,
      run: { ...snapshot.run, state },
      attempts:
        attempt === undefined
          ? []
          : [{ ...attempt, reattachedAt: reattached ? Option.some(restarted) : Option.none() }],
    }),
    new Set(),
    declaredWorkers([]),
    noWorkerWaits,
    { upgrade: null, capacity: [], engine },
  );

const phases = (phase?: AttemptPhase): ReadonlyMap<typeof runId, AttemptPhase> =>
  new Map(phase === undefined ? [] : [[runId, phase]]);

it("shows a run as reconnecting from the restart until its attempt resumed", () => {
  const during = view({ startedAt: restarted, phases: phases() });
  assert.strictEqual(during.state._tag, "Running");
  assert.deepStrictEqual({ ...during.reconnection }, { line: "Reconnecting", active: true });
  assert.isTrue(view({ startedAt: restarted, phases: phases("reattaching") }).reconnection?.active);

  const again = view({ startedAt: restarted, phases: phases("reattaching") }, { reattached: true });
  assert.isNull(again.attempts[0]?.reattachedLine, "a second restart hasn't resumed it yet");

  const after = view({ startedAt: restarted, phases: phases("running") }, { reattached: true });
  assert.isFalse(after.reconnection?.active);
  assert.strictEqual(
    after.attempts[0]?.reattachedLine,
    "Resumed; the command in progress was stopped",
  );
});

it("carries the line for a lost connection, and none for a run that isn't running", () => {
  const own = view({ startedAt: now, phases: phases("preparing") });
  assert.deepStrictEqual({ ...own.reconnection }, { line: "Reconnecting", active: false });
  assert.isNull(own.attempts[0]?.reattachedLine);
  // Between its admission's end and its stored outcome, an attempt of this process has no phase.
  assert.isFalse(view({ startedAt: now, phases: phases() }).reconnection?.active);
  const waiting = view(
    { startedAt: restarted, phases: phases() },
    { state: RunState.Waiting.make() },
  );
  assert.isNull(waiting.reconnection);
});
