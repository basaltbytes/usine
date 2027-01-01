import { assert, describe, it } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { type BrainOptions, BrainSpec, Effort, ModelId } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  HarnessSession,
  HarnessSessionId,
  RoleName,
  RoleSession,
} from "@usine/core/agent/session";
import { WorkerName } from "@usine/core/worker";
import { Effect, Option, Result, Schema } from "effect";
import { LocalProcess } from "../src/child-host/child-host.ts";
import { admitBrain, AdmissionContext } from "../src/harness/admission.ts";
import { catalog } from "../src/harness/catalog.ts";
import { claude } from "../src/harness/claude/descriptor.ts";
import { continuationPolicy } from "../src/harness/continuation.ts";
import { SessionSpec, StartPrompt, StartResume } from "../src/harness/contract.ts";
import { Harnesses, type HarnessRuntime } from "../src/harness/node.ts";
import { RolePlacements, RoleSpec } from "../src/harness/role.ts";
import { checkedPreflight } from "../src/harness/runtime.ts";
import { ChildSessionJournal, RestartState, WorkingDirectory } from "../src/runtime.ts";
import { collectLogs, fieldsOf } from "./logs.ts";

const IGNORED = "Ignored brain options that the harness has no use for";

const Verdict = Schema.Struct({ approved: Schema.Boolean });

const sessionSpec = (output: RoleSpec["output"], options: BrainOptions) => {
  const role = RoleSpec.make({
    name: RoleName.make("reviewer"),
    placement: RolePlacements.make({ placements: ["local"], reason: "The test runs here" }),
    credential: Option.none(),
    nativeTools: "all",
    hostTools: false,
    persistence: output === "text" ? "saved" : "ephemeral",
    interventions: false,
    output,
  });
  const brain = BrainSpec.make({
    harness: claude.id,
    model: ModelId.make("claude-opus-5-6"),
    options,
  });
  return SessionSpec.make({
    session: RoleSession.make({
      id: AgentSessionId.make("reviewer-1"),
      role: role.name,
      agent: AgentName.make("reviewer"),
      brain,
    }),
    admitted: Result.getOrThrow(
      admitBrain(
        catalog,
        role,
        brain,
        AdmissionContext.make({ placement: "local", credential: "host-login" }),
      ),
    ),
    host: LocalProcess.make(),
    worker: WorkerName.make("worker-1"),
    machine: Option.none(),
    cwd: WorkingDirectory.make("/workspace/repo"),
    environment: {},
  });
};

const policyFor = (spec: SessionSpec) =>
  continuationPolicy(spec, "Review", RestartState.make({})).pipe(
    Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop),
  );

/** Runtimes that record the brain options of each session and completion that they get. */
const recording = () => {
  const got: Array<BrainOptions> = [];
  const record = (spec: SessionSpec) =>
    Effect.sync(() => got.push(spec.session.brain.options)).pipe(
      Effect.andThen(Effect.die(new Error("The test's harness runs nothing"))),
    );
  const runtimes = catalog.ids.map((id): HarnessRuntime => ({
    id,
    preflight: checkedPreflight(() => Effect.succeedNone),
    stop: () => Effect.void,
    open: record,
    complete: record,
  }));
  return { got, runtimes };
};

describe("brain options that a harness has no use for", () => {
  const effort = Effort.make("high");
  const others = { effort, fast: true, tier: "flex" };

  // Catches a refusal of an option that usine doesn't know, and a log line for each turn: every
  // later turn of a conversation resumes its session.
  it.effect("ignores them, with one log line when the session starts", () => {
    const { got, runtimes } = recording();
    const { records, layer } = collectLogs(["Info"]);
    return Effect.gen(function* () {
      const harnesses = yield* Harnesses;
      const runtime = yield* harnesses.runtime(claude.id);
      const spec = sessionSpec("text", others);
      const resume = StartResume.make({
        reference: HarnessSession.make({
          id: HarnessSessionId.make("conversation-1"),
          cwd: "/workspace/repo",
        }),
      });
      const policy = yield* policyFor(spec);
      for (const start of [StartPrompt.make({ text: "Review" }), resume, resume])
        yield* runtime.open(spec, start, policy).pipe(Effect.exit);
      assert.deepStrictEqual(got, [others, others, others]);
      assert.deepStrictEqual(fieldsOf(records, IGNORED), [
        { sessionId: "reviewer-1", harness: "claude", options: ["fast", "tier"] },
      ]);
    }).pipe(Effect.scoped, Effect.provide([Harnesses.layerFrom(catalog, runtimes), layer]));
  });

  it.effect("names them for a completion, and logs nothing for a brain with only an effort", () => {
    const { got, runtimes } = recording();
    const { records, layer } = collectLogs(["Info"]);
    return Effect.gen(function* () {
      const harnesses = yield* Harnesses;
      const runtime = yield* harnesses.runtime(claude.id);
      const spec = sessionSpec("text", { effort });
      const policy = yield* policyFor(spec);
      yield* runtime.open(spec, StartPrompt.make({ text: "Review" }), policy).pipe(Effect.exit);
      yield* runtime
        .complete(sessionSpec("structured", { effort }), "Decide", Verdict)
        .pipe(Effect.exit);
      assert.deepStrictEqual(fieldsOf(records, IGNORED), []);
      yield* runtime
        .complete(sessionSpec("structured", others), "Decide", Verdict)
        .pipe(Effect.exit);
      assert.strictEqual(got.length, 3);
      assert.deepStrictEqual(fieldsOf(records, IGNORED), [
        { sessionId: "reviewer-1", harness: "claude", options: ["fast", "tier"] },
      ]);
    }).pipe(Effect.scoped, Effect.provide([Harnesses.layerFrom(catalog, runtimes), layer]));
  });
});
