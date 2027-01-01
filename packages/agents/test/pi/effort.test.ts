// @module-tag timing
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Effort, effortOptions, Harness, ModelId } from "@usine/core/agent/brain";
import { AgentSessionId, ChildSession } from "@usine/core/agent/session";
import { WorkerName } from "@usine/core/worker";
import { Effect, FileSystem, Layer, Option, Result } from "effect";
import { LocalProcess } from "../../src/child-host/child-host.ts";
import { piChildLayer, piRuntime } from "../../src/harness/pi/pi.ts";
import { piSdkLayer } from "../../src/harness/pi/sdk.ts";
import {
  ChildBackend,
  ChildRequest,
  ChildSessionJournal,
  WorkingDirectory,
} from "../../src/runtime.ts";
import { runCompletion } from "../replay/completion.ts";

// Catches an unset effort that Pi gets as a level, which replaces the one of its settings.
it.live.each([Effort.make("persistent"), undefined])(
  "gives Pi the effort %s as it is for a session and a completion",
  (effort) =>
    Effect.gen(function* () {
      const directory = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped()),
      );
      const faux = fauxProvider();
      const modelRuntime = yield* Effect.promise(() =>
        ModelRuntime.create({
          authPath: `${directory}/auth.json`,
          modelsPath: null,
          refreshOnCreate: false,
        }),
      );
      modelRuntime.registerNativeProvider(faux.provider);
      modelRuntime.checkAuth = () => Promise.resolve({ type: "api_key", source: "test" });
      // Pi replaces an unknown level before it uses it, so the test reads what Pi was given.
      const given: Array<string | undefined> = [];
      modelRuntime.streamSimple = (_model, _context, options) => {
        given.push(options?.reasoning);
        throw new Error("The test sends no model request");
      };
      const sdk = piSdkLayer({
        agentDir: () => directory,
        modelRuntime: () => Promise.resolve(modelRuntime),
        createSession: (options) => {
          given.push(options?.thinkingLevel);
          return Promise.reject(new Error("The test opens no session"));
        },
      });
      const request = ChildRequest.make({
        worker: WorkerName.make("worker-1"),
        machine: Option.none(),
        environment: { HOME: directory, PATH: "/usr/bin:/bin" },
        host: LocalProcess.make(),
        session: ChildSession.make({
          id: AgentSessionId.make("pi-child-1"),
          parentId: AgentSessionId.make("parent-1"),
          agent: AgentName.make("developer"),
          brain: BrainSpec.make({
            harness: Harness.make("pi"),
            model: ModelId.make(`${faux.provider.id}/${faux.getModel().id}`),
            options: effortOptions(effort),
          }),
        }),
        cwd: WorkingDirectory.make(directory),
        prompt: "Implement the focused task.",
      });
      yield* Effect.gen(function* () {
        yield* Effect.flip((yield* ChildBackend).launch(request));
        const runtime = yield* piRuntime;
        const completion = yield* runCompletion("pi", "structured-result", runtime, request, {
          placement: "local",
          credential: "host-login",
        });
        assert.isTrue(Result.isFailure(completion));
      }).pipe(
        Effect.provide(
          piChildLayer.pipe(
            Layer.provideMerge(ChildSessionJournal.layerNoop),
            Layer.provideMerge(sdk),
          ),
        ),
      );
      assert.deepStrictEqual(given, [effort, effort]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
