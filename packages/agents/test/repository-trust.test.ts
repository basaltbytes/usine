import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { AgentName } from "@usine/core/agent";
import { BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import {
  AgentSessionId,
  ChildSession,
  HarnessSession,
  HarnessSessionId,
} from "@usine/core/agent/session";
import { WorkerName } from "@usine/core/worker";
import { Effect, Option } from "effect";
import { LocalProcess } from "../src/child-host/child-host.ts";
import { AdmissionContext, AdmittedBrain } from "../src/harness/admission.ts";
import { catalog } from "../src/harness/catalog.ts";
import { launchOptions } from "../src/harness/claude/options.ts";
import { type CodexClient, codexAppServerCommand } from "../src/harness/codex/app-server.ts";
import { codexRuntime } from "../src/harness/codex/codex.ts";
import { continuationPolicy } from "../src/harness/continuation.ts";
import { SessionSpec, StartPrompt, StartResume } from "../src/harness/contract.ts";
import { childRoute, childSpec } from "../src/harness/launch.ts";
import {
  ChildRequest,
  ChildSessionJournal,
  RestartState,
  WorkingDirectory,
} from "../src/runtime.ts";
import { connectionLayer } from "./pi/codex/fixture.ts";

/** The session of a child of `harness` in `/checkout`; `computer` moves it to a member's computer. */
const sessionOf = (
  harness: string,
  { trustsRepository, computer = false }: { trustsRepository: boolean; computer?: boolean },
) => {
  const request = ChildRequest.make({
    session: ChildSession.make({
      id: AgentSessionId.make("child"),
      parentId: AgentSessionId.make("parent"),
      agent: AgentName.make("developer"),
      brain: BrainSpec.make({
        harness: Harness.make(harness),
        model: ModelId.make("model"),
        options: {},
      }),
    }),
    cwd: WorkingDirectory.make("/checkout"),
    prompt: "Task",
    host: LocalProcess.make(),
    worker: WorkerName.make("local"),
    machine: Option.none(),
    environment: {},
    trustsRepository,
  });
  const spec = childSpec(request, childRoute(catalog, request));
  return computer
    ? SessionSpec.make({
        ...spec,
        admitted: AdmittedBrain.make({
          ...spec.admitted,
          context: AdmissionContext.make({ placement: "computer", credential: "host-login" }),
        }),
      })
    : spec;
};

const resume = StartResume.make({
  reference: HarnessSession.make({
    id: HarnessSessionId.make("conversation"),
    cwd: "/checkout",
  }),
});

describe("the checkout's own configuration", () => {
  // Catches an agent that ignores the repository's instructions and skills, a fork's hook that runs
  // with the attempt's credential, and a member's computer that runs either.
  it.each([
    { trustsRepository: true, computer: false, sources: ["user", "project", "local"] },
    { trustsRepository: false, computer: false, sources: ["user"] },
    { trustsRepository: true, computer: true, sources: [] },
    { trustsRepository: false, computer: true, sources: [] },
  ])(
    "Claude Code loads $sources with trust $trustsRepository on a computer $computer",
    ({ sources, ...session }) => {
      const spec = sessionOf("claude", session);
      for (const start of [StartPrompt.make({ text: "Task" }), resume]) {
        const { settingSources } = launchOptions(spec, start, "conversation", [], { hooks: [] });
        assert.deepStrictEqual(settingSources, sources, start._tag);
      }
    },
  );

  it.effect.each([
    { trustsRepository: true, computer: false, level: "trusted" },
    { trustsRepository: false, computer: false, level: "untrusted" },
    { trustsRepository: true, computer: true, level: "untrusted" },
  ])(
    "Codex starts with the checkout $level with trust $trustsRepository on a computer $computer",
    ({ level, ...session }) => {
      const clients: Array<CodexClient> = [];
      return Effect.gen(function* () {
        const spec = sessionOf("codex", session);
        const { open } = yield* codexRuntime;
        const policy = yield* continuationPolicy(spec, "Task", RestartState.make({}));
        yield* open(spec, StartPrompt.make({ text: "Task" }), policy).pipe(Effect.exit);
        const [client] = clients;
        assert(client !== undefined, "the session starts an app server");
        const command = codexAppServerCommand(client);
        assert(command._tag === "StandardCommand");
        assert.include(command.args, `projects={"/checkout"={trust_level="${level}"}}`);
      }).pipe(
        Effect.scoped,
        Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop),
        // The app server answers nothing: the session ends after the start of its process.
        Effect.provide([connectionLayer({}, [], [], Effect.void, clients), NodeServices.layer]),
      );
    },
  );
});
