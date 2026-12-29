// @module-tag timing
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Harness } from "@usine/core/agent/brain";
import { RoleName } from "@usine/core/agent/session";
import { Effect, Fiber, FileSystem, Option, Schema, Stream } from "effect";
import { RolePlacements, RoleSpec } from "../../src/harness/role.ts";
import { assertProvenCapabilities } from "../contract/capabilities.ts";
import { contractToolHandlers, contractTools, NOTE } from "../contract/host-tools.ts";
import {
  antigravitySessionScenarios,
  openAntigravityFixture,
  structuredProbeRole,
} from "./antigravity.ts";
import { runScenario } from "./scenarios.ts";

describe("recorded Antigravity ACP traffic", () => {
  for (const scenario of antigravitySessionScenarios)
    it.live(
      `antigravity: ${scenario}`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const fixture = yield* openAntigravityFixture(scenario, "replay");
            const events = yield* runScenario(scenario, fixture.request, {
              drop: Effect.void,
              boundary: Effect.void,
              toolReady: Effect.void,
              releaseCommand: fs
                .writeFileString(`${fixture.cwd}/release`, "ready")
                .pipe(Effect.orDie),
              sessionReleased: Effect.void,
            }).pipe(Effect.provide(fixture.backend), fixture.tape.guard);
            assertProvenCapabilities(Harness.make("antigravity"), scenario, events);
          }),
        ).pipe(Effect.provide(NodeServices.layer), Effect.timeout("15 seconds")),
      20_000,
    );

  it.live(
    "antigravity: host-tool",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* openAntigravityFixture("host-tool", "replay");
          const role = RoleSpec.make({
            name: RoleName.make("antigravity-tool-probe"),
            placement: RolePlacements.make({ placements: ["local"], reason: "local" }),
            credential: Option.none(),
            nativeTools: "all",
            hostTools: true,
            persistence: "saved",
            interventions: false,
            output: "text",
          });
          const { runtime, spec, policy, start } = yield* fixture.openRole(
            role,
            'Call read_note with name "greeting" and reply with its text.',
          );
          const opened = yield* runtime
            .open(spec, start, policy, contractTools)
            .pipe(Effect.provide(contractToolHandlers));
          const collected = yield* opened.running.events.pipe(Stream.runCollect, Effect.forkScoped);
          const result = yield* opened.running.result.pipe(fixture.tape.guard);
          const events = [...(yield* Fiber.join(collected))];
          assert.include(result.message, NOTE);
          assert(
            events.some((event) => event._tag === "ToolStarted" && event.tool === "read_note"),
          );
          assertProvenCapabilities(Harness.make("antigravity"), "host-tool", events);
        }),
      ).pipe(Effect.provide(NodeServices.layer), Effect.timeout("15 seconds")),
    20_000,
  );

  for (const scenario of ["structured-result", "ephemeral"] as const)
    it.live(
      `antigravity: ${scenario}`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* openAntigravityFixture(scenario, "replay");
            const role = structuredProbeRole(scenario === "ephemeral" ? "ephemeral" : "saved");
            const { runtime, spec } = yield* fixture.openRole(role, "Return the verdict as JSON.");
            const Output = Schema.Struct({ status: Schema.String, count: Schema.Int });
            const completion = yield* runtime
              .complete(spec, "Return the verdict as JSON.", Output)
              .pipe(fixture.tape.guard);
            assert.deepStrictEqual(completion.value, { status: "ok", count: 42 });
            assert(completion.usage.totalTokens > 0);
          }),
        ).pipe(Effect.provide(NodeServices.layer), Effect.timeout("15 seconds")),
      20_000,
    );
});
