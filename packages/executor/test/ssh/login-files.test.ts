// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { Agent } from "@usine/core/agent";
import { BrainSpec, Effort, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessReady } from "@usine/core/agent/capability";
import { anthropic, CredentialUpstream, google, openai } from "@usine/core/agent/provider";
import { completes, StubStorage } from "@usine/durable/testing";
import { ApiKey, ChatGptLogin, HostFilePath, LlmProvider } from "@usine/gateway";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { CheckoutRequest, Executor } from "../../src/executor.ts";
import { fakeGateway, gatewayAddress, gatewayRuntime } from "./gateway/support.ts";
import {
  ADDRESS,
  aloneOnItem,
  capturedLogs,
  CapturedLog,
  executorLayer,
  fakeMachine,
  mintingProvider,
  noGateway,
  remoteWords,
  request,
  TEST_AGENT,
  WORKER,
} from "./support.ts";

const loginEntry = (harness: string, model: string, mounted: string, seeded: string) => ({
  harness,
  brain: BrainSpec.make({
    harness: Harness.make(harness),
    model: ModelId.make(model),
    options: { effort: Effort.make("low") },
  }),
  mounted,
  seeded,
});

/** Each harness with a login on the machine and its login files. */
const LOGINS = [
  loginEntry("claude", TEST_AGENT.brain.model, ".claude/.credentials.json", ".claude.json"),
  loginEntry("codex", "gpt-5.6-sol", ".codex/auth.json", ".codex/config.toml"),
  loginEntry(
    "antigravity",
    "gemini-4-neon",
    ".gemini/antigravity-cli/antigravity-oauth-token",
    ".gemini/antigravity-cli/settings.json",
  ),
] as const;

/** Returns the mounts of a login's files: the token file read-write, and the seed read-only. */
const mountsFor = ({ mounted, seeded }: (typeof LOGINS)[number]) => [
  `type=bind,"source=/home/usine/${mounted}","destination=/home/usine/${mounted}"`,
  `type=bind,"source=/home/usine/${seeded}","destination=/usr/local/share/usine/seed/${seeded}",readonly`,
];

const ANTHROPIC_KEY = {
  [anthropic.slot]: LlmProvider.make({
    upstream: Option.some(CredentialUpstream.make("https://api.anthropic.com")),
    credential: ApiKey.make({ key: Redacted.make("sk-ant-api03-for-executor-tests") }),
  }),
};

/** A Gateway that holds an Anthropic API key and a ChatGPT login. */
const ANTHROPIC_AND_OPENAI = {
  ...ANTHROPIC_KEY,
  [openai.slot]: LlmProvider.make({
    upstream: Option.some(CredentialUpstream.make("https://chatgpt.com/backend-api/codex")),
    credential: ChatGptLogin.make({
      authFile: HostFilePath.make("/var/lib/usine-gateway/codex-auth.json"),
      tokenUrl: CredentialUpstream.make("https://auth.openai.com/oauth/token"),
    }),
  }),
};

/** A Gateway that holds an Anthropic API key and a Google API key. */
const ANTHROPIC_AND_GOOGLE = {
  ...ANTHROPIC_KEY,
  [google.slot]: LlmProvider.make({
    upstream: Option.some(CredentialUpstream.make("https://generativelanguage.googleapis.com")),
    credential: ApiKey.make({ key: Redacted.make("google-key-for-executor-tests") }),
  }),
};

/** Returns a fake machine with Docker and the login files of every harness. */
const signedInMachine = () => {
  const machine = fakeMachine();
  machine.state.docker = "running";
  for (const login of LOGINS) machine.state.homeFiles.add(login.mounted).add(login.seeded);
  return machine;
};

/** Returns the mounts of the `docker run` that started the container whose name starts with `name`. */
const mountsIn = (machine: ReturnType<typeof fakeMachine>, name: string) => {
  const call = machine.state.calls.find(
    ({ line }) => line.startsWith("exec 'docker' 'run' ") && line.includes(`'--name' '${name}`),
  );
  assert(call !== undefined, `no docker run started ${name}`);
  const words = remoteWords(call.line);
  return words.filter((_, index) => words[index - 1] === "--mount");
};

const sink = {
  append: () => Effect.void,
  salvage: () => Effect.void,
  comments: () => Effect.void,
  outOfMemory: () => Effect.void,
  transcript: Effect.succeed([]),
  windows: aloneOnItem(),
};

describe("Login files in SSH Worker containers", () => {
  it.effect("mounts each harness's login files by its own route", () => {
    const [claude, codex, antigravity] = LOGINS;
    const machine = signedInMachine();
    const gateway = fakeGateway(machine, ANTHROPIC_AND_OPENAI);
    const logs = capturedLogs();
    const ready = () => (spec: BrainSpec) =>
      Effect.succeed(HarnessReady.make({ harness: spec.harness }));
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const brains = [claude.brain, codex.brain, antigravity.brain];
      yield* executor.preflight(WORKER, brains, 1);
      const mounts = mountsIn(machine, "usine-preflight-");
      for (const mount of mountsFor(claude)) assert.notInclude(mounts, mount);
      assert.includeMembers(mounts, [...mountsFor(codex), ...mountsFor(antigravity)]);
      for (const [harness, route, mounted] of [
        ["claude", "gateway", ""],
        ["codex", "host-login", codex.mounted],
        ["antigravity", "host-login", antigravity.mounted],
      ] as const) {
        const line = logs.infos.find(
          (line) =>
            line.includes(
              "Chose the login files that the Worker's containers mount if the machine has them",
            ) && line.includes(`"harness":"${harness}"`),
        );
        assert(line !== undefined, `preflight logs ${harness}`);
        const fields = (yield* Schema.decodeEffect(CapturedLog)(line).pipe(Effect.orDie))[1];
        assert.strictEqual(fields.credentialRoute, route);
        assert.strictEqual(fields.mounted, mounted);
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        gatewayRuntime(machine, mintingProvider(), gateway, {
          address: gatewayAddress({ llmProviders: ["anthropic-messages"] }),
          probes: { harnessReadiness: ready },
        }).pipe(Layer.provideMerge(logs.layer)),
      ),
    );
  });

  for (const { harness, brain, mounted, seeded } of LOGINS)
    it.effect(`mounts only ${harness}'s login files in the container of its Attempt`, () => {
      const machine = signedInMachine();
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const prepared = yield* executor.prepare(
          CheckoutRequest.make({ ...request, agent: Agent.make({ ...TEST_AGENT, brain }) }),
        );
        yield* prepared.launch(sink);

        const mounts = mountsIn(machine, "usine-remote-run_execute_1");
        const visible = LOGINS.flatMap((login) => [login.mounted, login.seeded]).filter((file) =>
          mounts.some((mount) => mount.includes(`"source=/home/usine/${file}"`)),
        );
        assert.deepStrictEqual(visible, [mounted, seeded]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          executorLayer(machine, mintingProvider(), ADDRESS, completes, new StubStorage(), {
            harnessReadiness: () => (spec) =>
              Effect.succeed(HarnessReady.make({ harness: spec.harness })),
          }).pipe(Layer.provide(noGateway)),
        ),
      );
    });

  for (const { slot, providers, mounts } of [
    { slot: "a", providers: ANTHROPIC_AND_GOOGLE, mounts: [] },
    {
      slot: "no",
      providers: ANTHROPIC_AND_OPENAI,
      mounts: mountsFor(LOGINS[2]),
    },
  ])
    it.effect(
      `mounts ${mounts.length === 0 ? "no login file" : "only its own login files"} in an Antigravity Attempt's container behind a Gateway with ${slot} Google slot`,
      () => {
        const machine = signedInMachine();
        return Effect.gen(function* () {
          const executor = yield* Executor;
          const prepared = yield* executor.prepare(
            CheckoutRequest.make({
              ...request,
              agent: Agent.make({ ...TEST_AGENT, brain: LOGINS[2].brain }),
            }),
          );
          yield* prepared.launch(sink);

          const files = LOGINS.flatMap((login) => [login.mounted, login.seeded]);
          assert.deepStrictEqual(
            mountsIn(machine, "usine-remote-run_execute_1").filter((mount) =>
              files.some((file) => mount.includes(`"source=/home/usine/${file}"`)),
            ),
            mounts,
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            gatewayRuntime(machine, mintingProvider(), fakeGateway(machine, providers), {
              address: gatewayAddress({ llmProviders: Object.keys(providers) }),
              probes: {
                harnessReadiness: () => (spec) =>
                  Effect.succeed(HarnessReady.make({ harness: spec.harness })),
              },
            }),
          ),
        );
      },
    );
});
