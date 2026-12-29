// @module-tag timing
import { anthropic, CredentialUpstream, openai, opencodeGo } from "@usine/core/agent/provider";
import { assert, describe, it } from "@effect/vitest";
import { CHILD_KILL_SCRIPT, HostUnreachable, RemoteShell } from "@usine/agents/child-host";
import { Agent } from "@usine/core/agent";
import { Effort, Harness, BrainSpec, ModelId } from "@usine/core/agent/brain";
import { HarnessReady } from "@usine/core/agent/capability";
import {
  AttemptId,
  MAX_KILLED_PROCESSES,
  MemoryKilledProcess,
  type ContainerOutOfMemoryKills,
} from "@usine/core/attempt";
import { type AttemptSalvage, SalvageRef } from "@usine/core/attempt/salvage";
import { ContainerImage, ContainerMemoryMib, SshDestination, WorkerName } from "@usine/core/worker";
import type { AttemptRequest } from "@usine/durable/attempt-runtime";
import {
  completes,
  type StubParent,
  StubStorage,
  stubAttemptRuntime,
} from "@usine/durable/testing";
import { ApiKey, LlmProvider, ChatGptLogin, HostFilePath } from "@usine/gateway";
import { Deferred, Effect, Fiber, Layer, Option, Redacted, References, Schema } from "effect";
// This Node boundary needs synchronous filesystem operations that FileSystem does not expose.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { readFileSync } from "node:fs";
import { CheckoutRequest, Executor } from "../../src/executor.ts";
import { SHARED_CACHES, STOP_CHILDREN_SCRIPT } from "../../src/remote/container.ts";
import { ATTEMPT_IMAGE, type SshWorkerAddress, SshWorkers } from "../../src/ssh/ssh.ts";
import { failureAtLimit, reattaching, refusingCancel } from "../checkout/support.ts";
import {
  fakeGateway,
  gatewayAddress,
  gatewayRuntime,
  openCodeGoProviders,
} from "./gateway/support.ts";
import { openCodeHarnesses } from "./harnesses.ts";
import {
  ADDRESS,
  aloneOnItem,
  capturedLogs,
  CapturedLog,
  CREDENTIALS,
  DESTINATION,
  executorLayer,
  executorOver,
  fails,
  fakeContainerId,
  fakeMachine,
  INSTANCE,
  INSTANCE_ID,
  KILL_CHILDREN,
  mintingProvider,
  noGateway,
  remoteWords,
  request,
  runtime,
  TEST_AGENT,
  TOKEN_PREFIX,
  WORKER,
  WORKER_ROOT,
  WORKTREE,
  writesCredential,
} from "./support.ts";

const CONTAINER = "usine-remote-run_execute_1";

/** A Gateway that holds an OpenCode Go key. */
const GO_PROVIDERS = openCodeGoProviders("sk-go-for-container-tests");

const openCodeRequest = CheckoutRequest.make({
  ...request,
  agent: Agent.make({
    ...TEST_AGENT,
    brain: BrainSpec.make({
      harness: Harness.make("opencode"),
      model: ModelId.make("opencode-go/glm-5.3"),
      effort: Effort.make("low"),
    }),
  }),
});
const CACHE = `${WORKER_ROOT}/repos/acme_demo.git`;
const MARKER = `${WORKER_ROOT}/container-checkouts/remote-run_execute_1`;

const sink = {
  append: () => Effect.void,
  salvage: () => Effect.void,
  comments: () => Effect.void,
  outOfMemory: () => Effect.void,
  transcript: Effect.succeed([]),
  windows: aloneOnItem(),
};

/** Returns a fake machine with Docker. */
const dockerMachine = () => {
  const machine = fakeMachine();
  machine.state.docker = "running";
  return machine;
};

/** Returns the unquoted words of a remote command line. */
const wordsOf = (line: string): Array<string> =>
  [...line.matchAll(/'((?:[^']|'"'"')*)'/gu)].map(([, word]) =>
    (word ?? "").replaceAll(`'"'"'`, "'"),
  );

/** Returns the arguments and standard input of the `docker run` that started `name`. */
const runOf = (machine: ReturnType<typeof fakeMachine>, name: string) => {
  const call = machine.state.calls.find(
    ({ line }) => line.startsWith("exec 'docker' 'run' ") && line.includes(`'--name' '${name}'`),
  );
  assert(call !== undefined, `no docker run started ${name}`);
  return { words: wordsOf(call.line), input: call.input };
};

/** Returns the arguments of the `docker run` that started the preflight's container. */
const preflightRunOf = (machine: ReturnType<typeof fakeMachine>) => {
  const call = machine.state.calls.find(
    ({ line }) => line.startsWith("exec 'docker' 'run' ") && line.includes("'usine-preflight-"),
  );
  assert(call !== undefined, "no docker run started the preflight's container");
  return wordsOf(call.line);
};

const loginEntry = (harness: string, model: string, mounted: string, seeded: string) => ({
  harness,
  brain: BrainSpec.make({
    harness: Harness.make(harness),
    model: ModelId.make(model),
    effort: Effort.make("low"),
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

/** A Gateway that holds an Anthropic API key and a ChatGPT login. */
const BOTH_PROVIDERS = {
  [anthropic.slot]: LlmProvider.make({
    upstream: Option.some(CredentialUpstream.make("https://api.anthropic.com")),
    credential: ApiKey.make({ key: Redacted.make("sk-ant-api03-for-executor-tests") }),
  }),
  [openai.slot]: LlmProvider.make({
    upstream: Option.some(CredentialUpstream.make("https://chatgpt.com/backend-api/codex")),
    credential: ChatGptLogin.make({
      authFile: HostFilePath.make("/var/lib/usine-gateway/codex-auth.json"),
      tokenUrl: CredentialUpstream.make("https://auth.openai.com/oauth/token"),
    }),
  }),
};

const optionOf = (words: ReadonlyArray<string>, option: string) => words[words.indexOf(option) + 1];

const mountsOf = (words: ReadonlyArray<string>) =>
  words.flatMap((word, index) => (words[index - 1] === "--mount" ? [word] : []));

const linesOf = (machine: ReturnType<typeof fakeMachine>) =>
  machine.state.calls.map(({ line }) => line);

/** Returns the index of each step that releases the Attempt's resources, or -1 if it didn't run. */
const releaseSteps = (machine: ReturnType<typeof fakeMachine>) => {
  const lines = linesOf(machine);
  return {
    childrenStopped: lines.findIndex((line) => wordsOf(line).includes(CHILD_KILL_SCRIPT)),
    checkoutGone: lines.findIndex(
      (line) => line.includes('rm -f "$2"') && line.includes(`'${WORKTREE}' '${MARKER}'`),
    ),
    containerGone: lines.indexOf(`exec 'docker' 'rm' '--force' '--volumes' '${CONTAINER}'`),
    credentialGone: lines.indexOf(`exec 'rm' '-rf' '${CREDENTIALS}'`),
  };
};

/** Returns the index of the call that read the container's out-of-memory kills, or -1. */
const killsRead = (machine: ReturnType<typeof fakeMachine>) =>
  linesOf(machine).findIndex((line) => line.includes("memory.events"));

/**
 * Makes the kernel kill `kills` processes for memory in the Attempt's running container, and
 * returns the container's ID.
 */
const killsInContainer = (machine: ReturnType<typeof fakeMachine>, kills: number) =>
  Effect.sync(() => {
    const container = machine.state.containers.get(CONTAINER);
    assert(container !== undefined, "the Attempt's container runs");
    container.oomKills = kills;
    return container.id;
  });

/** Asserts that each named call index exists and comes after the one before it. */
const assertInOrder = (steps: ReadonlyArray<readonly [string, number]>) =>
  steps.forEach(([name, index], position) => {
    assert(index >= 0, `${name} didn't run`);
    const previous = steps[position - 1];
    if (previous !== undefined) assert(index > previous[1], `${name} ran before ${previous[0]}`);
  });

describe("SSH Worker with Docker", () => {
  it("defaults to the generated image tag that CI publishes", () => {
    const tag = readFileSync(
      new URL("../../../../infra/worker-image/tag.txt", import.meta.url),
      "utf8",
    ).trim();
    assert.strictEqual(ATTEMPT_IMAGE, `ghcr.io/basaltbytes/usine-worker:${tag}`);
  });

  it("gives the usine user the parents of the shared cache mounts and the XDG directories", () => {
    const dockerfile = readFileSync(
      new URL("../../../../infra/worker-image/Dockerfile", import.meta.url),
      "utf8",
    );
    const install = /^ && install -d -o usine -g usine -m 0700 \\\n((?:.*\\\n)*.*)$/mu.exec(
      dockerfile,
    );
    assert(install?.[1] !== undefined, "the image creates the usine user's directories");
    const created = new Set(install[1].split(/\s+/u).filter((word) => word.startsWith("/")));
    const home = "/home/usine";
    const folders = [
      ...SHARED_CACHES.map(({ path }) => path),
      `${home}/.config`,
      `${home}/.local/share`,
      `${home}/.local/state`,
    ];
    // The runtime creates each missing parent of a mount point as root.
    const expected = folders.flatMap((folder) =>
      folder
        .slice(home.length + 1)
        .split("/")
        .map((_, index, names) => `${home}/${names.slice(0, index + 1).join("/")}`),
    );
    for (const folder of expected) assert(created.has(folder), `the image creates ${folder}`);
  });

  it.effect("reports an absent image and that preflight downloaded it", () => {
    const machine = dockerMachine();
    machine.state.imageOnMachine = false;
    const logs = capturedLogs();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      yield* executor.preflight(WORKER, [], 1);
      const inspections = logs.lines.filter((line) => line.includes("Inspected the attempt image"));
      assert.include(inspections[0] ?? "", '"status":"absent"');
      assert.include(inspections[0] ?? "", '"durationMillis":');
      const pulls = logs.lines.filter((line) => line.includes("Pulled the attempt image"));
      assert.lengthOf(pulls, 1);
      const json1 = yield* Schema.decodeEffect(CapturedLog)(pulls[0] ?? "").pipe(Effect.orDie);
      assert.deepInclude(json1[1], {
        image: ATTEMPT_IMAGE,
        downloaded: true,
        durationMillis: 0,
      });
      assert.lengthOf(
        linesOf(machine).filter((line) => line.startsWith("exec 'docker' 'pull' ")),
        1,
      );
      assert.lengthOf(
        logs.warnings.filter((line) => line.includes("image is absent")),
        1,
      );
      const cache = logs.lines.find((line) => line.includes("Prepared shared cache volume"));
      const json2 = yield* Schema.decodeEffect(CapturedLog)(cache ?? "").pipe(Effect.orDie);
      assert.deepInclude(json2[1], {
        runDurationMillis: 17,
        durationMillis: 0,
      });
      assert.include(logs.lines.join("\n"), "Ran the attempt image user probe");
    }).pipe(
      Effect.scoped,
      Effect.provide(runtime(machine, mintingProvider()).pipe(Layer.provideMerge(logs.layer))),
    );
  });

  it.effect(
    "defers the pull of an absent image, and an Attempt that starts first pulls it and checks the harness",
    () => {
      const machine = dockerMachine();
      const logs = capturedLogs();
      const pulls = () =>
        linesOf(machine).filter((line) => line.startsWith("exec 'docker' 'pull' ")).length;
      return Effect.gen(function* () {
        const executor = yield* Executor;
        yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
        assert.strictEqual(pulls(), 1);
        machine.state.imageOnMachine = false;
        const before = machine.state.calls.length;

        const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1, "defer");

        const deferred = machine.state.calls.slice(before).map(({ line }) => line);
        assert.include(deferred, `exec 'docker' 'manifest' 'inspect' '${ATTEMPT_IMAGE}'`);
        assert.strictEqual(pulls(), 1, "the deferred preflight pulls nothing");
        assert.isFalse(
          deferred.some((line) => line.includes("'usine-preflight-")),
          "no container runs the absent image",
        );
        assert.deepStrictEqual(report.missingImage, Option.some(ATTEMPT_IMAGE));
        assert.isTrue(Option.isSome(report.deferred));
        assert.isTrue(Option.isSome(report.containerLimits));
        assert.include(
          logs.lines.join("\n"),
          "The worker doesn't have the attempt image, and the registry has it; a pull preflight downloads it",
        );

        const prepared = yield* executor.prepare(request);
        yield* prepared.launch(sink);

        assert.strictEqual(pulls(), 2, "the next Attempt pulls the image");
        assert.isTrue(machine.state.imageOnMachine);
        assert(
          machine.state.calls.some(
            ({ container, line }) =>
              container === CONTAINER && line.includes("'claude' 'auth' 'status'"),
          ),
          "the Attempt checks the harness in its container",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(runtime(machine, mintingProvider()).pipe(Layer.provideMerge(logs.layer))),
      );
    },
  );

  it.effect("checks the image that the machine has without pulling it when deferred", () => {
    const machine = dockerMachine();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1, "defer");

      const lines = linesOf(machine);
      assert.isFalse(lines.some((line) => line.startsWith("exec 'docker' 'pull' ")));
      assert.isFalse(lines.some((line) => line.startsWith("exec 'docker' 'manifest' ")));
      assert.isTrue(Option.isNone(report.deferred));
      assert.isTrue(Option.isNone(report.missingImage));
      assert.include(preflightRunOf(machine), ATTEMPT_IMAGE);
      assert(machine.state.calls.some(({ line }) => line.includes("'claude' 'auth' 'status'")));
    }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider())));
  });

  it.effect(
    "fails a deferred preflight when neither the machine nor the registry has the image",
    () => {
      const machine = dockerMachine();
      machine.state.imageOnMachine = false;
      machine.state.imageInRegistry = false;
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const error = yield* executor
          .preflight(WORKER, [TEST_AGENT.brain], 1, "defer")
          .pipe(Effect.flip);

        assert(error._tag === "WorkerCapabilityError");
        assert.strictEqual(error.capability, "container");
        assert.include(error.message, "can't find it in the registry");
        assert.isFalse(linesOf(machine).some((line) => line.startsWith("exec 'docker' 'pull' ")));
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider())));
    },
  );

  it.effect(
    "fails the pull preflight after a deferred one when the image's user differs from the SSH user",
    () => {
      const machine = dockerMachine();
      machine.state.imageOnMachine = false;
      machine.state.hostUserId = "2345";
      const userProbes = () =>
        linesOf(machine).filter((line) => line.includes("image_ids=")).length;
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1, "defer");
        assert.deepStrictEqual(report.missingImage, Option.some(ATTEMPT_IMAGE));
        assert.strictEqual(userProbes(), 0, "the deferred preflight runs nothing from the image");

        const error = yield* executor
          .preflight(WORKER, [TEST_AGENT.brain], 1, "pull")
          .pipe(Effect.flip);

        assert(error._tag === "WorkerCapabilityError", error._tag);
        assert.strictEqual(error.capability, "container");
        assert.include(error.message, "Build the image with --build-arg USINE_UID=2345.");
        assert.strictEqual(userProbes(), 1);
        assert.isTrue(machine.state.imageOnMachine, "the pull preflight downloads the image");
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider())));
    },
  );

  it.effect(
    "checks the kernel log, memory, and image storage of a machine without the image when deferred",
    () => {
      const machine = dockerMachine();
      machine.state.imageOnMachine = false;
      machine.state.kernelMemory = "unreadable";
      const logs = capturedLogs();
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1, "defer");

        assert.isTrue(Option.isSome(report.missingImage));
        assert.strictEqual(report.findings.length, 1);
        assert.include(report.findings[0], "can't read the kernel journal or ring buffer");
        assert.isTrue(
          logs.infos.some((line) => line.includes("Concurrent container memory fits the host")),
          "the deferred preflight checks the memory of the concurrent containers",
        );

        machine.state.storageFreeDiskGib = 1;
        const error = yield* executor
          .preflight(WORKER, [TEST_AGENT.brain], 1, "defer")
          .pipe(Effect.flip);
        assert(error._tag === "WorkerCapabilityError", error._tag);
        assert.strictEqual(error.capability, "disk");
        assert.include(error.message, "free on /var/lib/docker");
      }).pipe(
        Effect.scoped,
        Effect.provide(runtime(machine, mintingProvider()).pipe(Layer.provideMerge(logs.layer))),
      );
    },
  );

  // BusyBox date prints %N literally.
  it.effect(
    "prepares shared caches without a run duration when the shell prints no nanoseconds",
    () => {
      const stdout = "1793637391N\n";
      const machine = dockerMachine();
      machine.state.cachePreparationDuration = stdout;
      const logs = capturedLogs();
      return Effect.gen(function* () {
        const executor = yield* Executor;
        yield* executor.preflight(WORKER, [], 1);
        const prepared = logs.lines.filter((line) => line.includes("Prepared shared cache volume"));
        assert.lengthOf(prepared, 2);
        for (const line of prepared) {
          const json3 = yield* Schema.decodeEffect(CapturedLog)(line).pipe(Effect.orDie);
          const fields = json3[1];
          assert.notProperty(fields, "runDurationMillis");
          assert.property(fields, "durationMillis");
        }
        const unreadable = logs.lines.filter((line) =>
          line.includes("Could not read the shared cache container run duration"),
        );
        assert.lengthOf(unreadable, 2);
        for (const line of unreadable) {
          const json4 = yield* Schema.decodeEffect(CapturedLog)(line).pipe(Effect.orDie);
          assert.strictEqual(json4[1].stdout, stdout);
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(runtime(machine, mintingProvider()).pipe(Layer.provideMerge(logs.layer))),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      );
    },
  );

  it.effect(
    "runs the Attempt's commands in its own container with its paths and shared cache volumes",
    () => {
      const machine = dockerMachine();
      machine.state.hostUserId = "2345";
      machine.state.imageUserId = "2345";
      const logs = capturedLogs();
      let given: AttemptRequest | undefined;
      let running: ReadonlyArray<string> = [];
      const parent: StubParent = (context) => {
        given = context.request;
        running = [...machine.state.containers.keys()];
        return completes(context);
      };
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
        assert.isTrue(Option.isNone(report.degraded));
        assert.include(logs.lines.join("\n"), '"sizeKiB":4096');
        assert.include(linesOf(machine), `exec 'docker' 'pull' '${ATTEMPT_IMAGE}'`);
        const probes = machine.state.calls.filter(({ line }) => line.includes("'claude'"));
        assert.isNotEmpty(probes);
        for (const { container } of probes)
          assert.match(container ?? "", /^usine-preflight-eu-one-\d+$/u);
        assert.strictEqual(machine.state.containers.size, 0, "the preflight's container is gone");

        const prepared = yield* executor.prepare(request);
        yield* prepared.launch(sink);

        assert(given !== undefined && Schema.is(RemoteShell)(given.host));
        assert.deepStrictEqual(given.host.container, { runtime: "docker", name: CONTAINER });
        assert.deepStrictEqual(running, [CONTAINER]);
        const { words, input } = runOf(machine, CONTAINER);
        assert.strictEqual(optionOf(words, "--network"), "host");
        assert.strictEqual(optionOf(words, "--memory-swap"), optionOf(words, "--memory"));
        assert.deepStrictEqual(
          [optionOf(words, "--cpus"), optionOf(words, "--memory"), optionOf(words, "--pids-limit")],
          ["2", "4096m", "4096"],
        );
        assert.includeMembers(words, [
          `dev.usine.instance=${INSTANCE}`,
          `dev.usine.instance-id=${INSTANCE_ID}`,
          `dev.usine.worker=${WORKER}`,
          `dev.usine.attempt=${request.attemptId}`,
        ]);
        assert.strictEqual(words.at(-1), ATTEMPT_IMAGE);
        assert.deepStrictEqual(
          words.flatMap((word, index) => (words[index - 1] === "--volume" ? [word] : [])),
          [
            "usine-pnpm-store:/home/usine/.local/share/pnpm/store:nocopy",
            "usine-turbo-cache:/home/usine/.cache/turbo:nocopy",
          ],
        );
        const besidesTmp = mountsOf(words).filter((mount) => !mount.includes('"destination=/tmp"'));
        assert.deepStrictEqual(besidesTmp, [
          `type=tmpfs,"destination=${WORKER_ROOT}/attempts",tmpfs-mode=1777`,
          `type=bind,"source=${WORKTREE}","destination=${WORKTREE}"`,
          `type=bind,"source=${CACHE}","destination=${CACHE}",readonly`,
          `type=bind,"source=${CREDENTIALS}","destination=${CREDENTIALS}",readonly`,
          `type=bind,"source=${WORKER_ROOT}/claude/remote-run_execute_1","destination=/home/usine/.claude/projects"`,
          `type=bind,"source=/home/usine/.claude/.credentials.json","destination=/home/usine/.claude/.credentials.json"`,
          `type=bind,"source=/home/usine/.claude.json","destination=/usr/local/share/usine/seed/.claude.json",readonly`,
        ]);
        assert.include(input, `GH_CONFIG_DIR=${CREDENTIALS}\n`);
        assert.notInclude(input, TOKEN_PREFIX, "the token stays in its file");
        const inContainer = machine.state.calls.filter(({ container }) => container === CONTAINER);
        const created = inContainer.find(({ line }) => line.includes("partialClone"));
        assert(created !== undefined, "the checkout is created in the container");
        assert.include(
          created.line,
          `'${WORKTREE}' '${CACHE}' 'https://code.example/acme/demo.git'`,
        );
        assert(inContainer.some(({ line }) => line.includes("'claude' 'auth' 'status'")));
        assert(
          inContainer.some(({ line }) => line.includes("'git' 'log'")),
          "the harvest",
        );
        const onMachine = machine.state.calls.filter(({ container }) => container === undefined);
        assert(onMachine.some(({ line }) => line.includes(`'--git-dir' '${CACHE}' 'fetch'`)));
        assert(!onMachine.some(({ line }) => line.includes("'worktree' 'add'")));
        assert(!onMachine.some(({ line }) => line.includes(`'-C' '${WORKTREE}'`)));

        const lines = linesOf(machine);
        const marked = lines.findIndex((line) => line.includes(`'${MARKER}'`));
        const started = lines.findIndex(
          (line) => line.startsWith("exec 'docker' 'run' ") && line.includes(`'${CONTAINER}'`),
        );
        assert(marked >= 0 && marked < started, "the marker exists before the container");
        assert.deepStrictEqual([...machine.state.markers], [], "the marker goes with the checkout");
        const { checkoutGone, containerGone, credentialGone } = releaseSteps(machine);
        assert(
          checkoutGone >= 0 && containerGone > checkoutGone,
          "the container outlives the checkout",
        );
        assert(credentialGone > containerGone, "the credential outlives the container");
        assert.strictEqual(machine.state.containers.size, 0);
        assert.lengthOf(
          linesOf(machine).filter((line) => line.includes("volume create")),
          2,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          runtime(machine, mintingProvider(), parent).pipe(Layer.provideMerge(logs.layer)),
        ),
      );
    },
  );

  it.effect(
    "derives the limits that usine.yaml leaves unset from a 4 CPU, 8 GiB machine with three slots and memory_mib in usine.yaml",
    () => {
      const slots = 3;
      const memoryMib = Option.some(ContainerMemoryMib.make(3072));
      const limits = ["1.33", "3072m", "20325"];
      const derived = "cpus,pids";
      const machine = dockerMachine();
      const logs = capturedLogs();
      machine.state.memoryGib = 8;
      const address: SshWorkerAddress = {
        ...ADDRESS,
        container: {
          ...ADDRESS.container,
          image: Option.none(),
          cpus: Option.none(),
          memoryMib,
          pids: Option.none(),
        },
      };
      const limitsIn = (words: ReadonlyArray<string>) => [
        optionOf(words, "--cpus"),
        optionOf(words, "--memory"),
        optionOf(words, "--pids-limit"),
      ];
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], slots);
        assert(Option.isSome(report.containerLimits));
        const { cpus, memoryMib, pids } = report.containerLimits.value;
        assert.deepStrictEqual([String(cpus), `${memoryMib}m`, String(pids)], limits);
        const verified = logs.lines.find((line) => line.includes("SSH Worker preflight verified"));
        assert(verified !== undefined, "the preflight logged its outcome");
        const json6 = yield* Schema.decodeEffect(CapturedLog)(verified).pipe(Effect.orDie);
        assert.deepInclude(json6[1], {
          cpus,
          memoryMib,
          pids,
          derivedLimits: derived,
          slots,
          machineCpus: 4,
          machineMemoryMib: 8192,
          machineTasks: 62_000,
        });
        const probe = machine.state.calls.find(
          ({ line }) =>
            line.startsWith("exec 'docker' 'run' ") && line.includes("'usine-preflight-"),
        );
        assert(probe !== undefined, "the preflight's container started");
        assert.deepStrictEqual(limitsIn(wordsOf(probe.line)), limits);

        const prepared = yield* executor.prepare(request);
        yield* prepared.launch(sink);
        assert.deepStrictEqual(limitsIn(runOf(machine, CONTAINER).words), limits);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          executorLayer(machine, mintingProvider(), address).pipe(
            Layer.provide(noGateway),
            Layer.provideMerge(logs.layer),
          ),
        ),
      );
    },
  );

  it.effect("reports a kernel log that the SSH user can't read as a preflight finding", () => {
    const machine = dockerMachine();
    machine.state.kernelMemory = "unreadable";
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
      assert.isTrue(Option.isNone(report.degraded));
      assert.strictEqual(report.findings.length, 1);
      assert.include(report.findings[0], "can't read the kernel journal or ring buffer");
      assert.include(report.findings[0], "systemd-journal");
    }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider())));
  });

  it.effect("reports a machine that SSH can't reach while reading its resources", () => {
    const machine = dockerMachine();
    machine.state.resourcesDisconnect = true;
    const address: SshWorkerAddress = {
      ...ADDRESS,
      container: { ...ADDRESS.container, cpus: Option.none(), pids: Option.none() },
    };
    return Effect.gen(function* () {
      const error = yield* (yield* Executor)
        .preflight(WORKER, [TEST_AGENT.brain], 1)
        .pipe(Effect.flip);
      assert(error._tag === "WorkerCapabilityError", error._tag);
      assert.strictEqual(error.capability, "container");
      assert.strictEqual(
        error.message,
        `Can't reach SSH worker "${WORKER}" at ${DESTINATION} to read its CPUs and memory`,
      );
      assert(Schema.is(HostUnreachable)(error.cause));
      assert.strictEqual(error.cause.message, "Connection to 203.0.113.7 closed by remote host.");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        executorLayer(machine, mintingProvider(), address).pipe(Layer.provide(noGateway)),
      ),
    );
  });

  it.effect(
    "mounts the Attempt's Codex home read-write when the Gateway holds the OpenAI credential, and removes it after the container",
    () => {
      const machine = dockerMachine();
      const gateway = fakeGateway(machine, {
        [openai.slot]: LlmProvider.make({
          upstream: Option.some(CredentialUpstream.make("https://chatgpt.com/backend-api/codex")),
          credential: ChatGptLogin.make({
            authFile: HostFilePath.make("/var/lib/usine-gateway/codex-auth.json"),
            tokenUrl: CredentialUpstream.make("https://auth.openai.com/oauth/token"),
          }),
        }),
      });
      const codexRequest = CheckoutRequest.make({
        ...request,
        agent: Agent.make({
          ...TEST_AGENT,
          brain: BrainSpec.make({
            harness: Harness.make("codex"),
            model: ModelId.make("gpt-5.6-sol"),
            effort: Effort.make("low"),
          }),
        }),
      });
      const codexHome = `${WORKER_ROOT}/codex/remote-run_execute_1`;
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const prepared = yield* executor.prepare(codexRequest);
        yield* prepared.launch(sink);

        const { words, input } = runOf(machine, CONTAINER);
        assert.include(input, `CODEX_HOME=${codexHome}\n`);
        assert.match(input, /^USINE_GATEWAY_TOKEN=ugw1\./mu);
        assert.include(
          mountsOf(words),
          `type=bind,"source=${codexHome}","destination=${codexHome}"`,
        );
        assert.include(machine.state.files.get(`${codexHome}/config.toml`) ?? "", "usine-gateway");
        const lines = linesOf(machine);
        const containerGone = lines.findIndex((line) =>
          line.startsWith(`exec 'docker' 'rm' '--force' '--volumes' '${CONTAINER}'`),
        );
        const homeGone = lines.findIndex(
          (line) => line.includes('rm -rf "$1"') && line.includes(codexHome),
        );
        assert(
          homeGone > containerGone && containerGone >= 0,
          "the Codex home outlives the container",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          gatewayRuntime(machine, mintingProvider(), gateway, {
            address: gatewayAddress({ llmProviders: ["openai-responses"] }),
          }),
        ),
      );
    },
  );

  it.effect(
    "creates the Attempt's OpenCode home, which gets no file, and mounts it read-write before the container starts",
    () => {
      const machine = dockerMachine();
      const gateway = fakeGateway(machine, GO_PROVIDERS);
      const home = `${WORKER_ROOT}/opencode/remote-run_execute_1`;
      return Effect.gen(function* () {
        const executor = yield* Executor;
        yield* (yield* executor.prepare(openCodeRequest)).launch(sink);

        const { words, input } = runOf(machine, CONTAINER);
        assert.include(input, `USINE_OPENCODE_HOME=${home}\n`);
        assert.include(mountsOf(words), `type=bind,"source=${home}","destination=${home}"`);
        assert.isFalse(
          [...machine.state.files.keys()].some((path) => path.startsWith(`${home}/`)),
          "usine writes no file into the OpenCode home",
        );
        const lines = linesOf(machine);
        const created = lines.findIndex(
          (line) => line.includes('umask 077; mkdir -p "$1"') && line.includes(home),
        );
        const started = lines.findIndex((line) => line.startsWith("exec 'docker' 'run' "));
        assert(created >= 0 && created < started, "the home exists before the container starts");
        const containerGone = lines.findIndex((line) =>
          line.startsWith(`exec 'docker' 'rm' '--force' '--volumes' '${CONTAINER}'`),
        );
        const homeGone = lines.findIndex(
          (line) => line.includes('rm -rf "$1"') && line.includes(home),
        );
        assert(homeGone > containerGone && containerGone >= 0, "the home outlives the container");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          gatewayRuntime(machine, mintingProvider(), gateway, {
            address: gatewayAddress({ llmProviders: [opencodeGo.slot] }),
            harnesses: openCodeHarnesses,
          }),
        ),
      );
    },
  );

  it.effect(
    "fails the Attempt, naming the directory, when a home that the container writes is missing on the machine",
    () => {
      const machine = dockerMachine();
      machine.state.createsAttemptHomes = false;
      const gateway = fakeGateway(machine, GO_PROVIDERS);
      const home = `${WORKER_ROOT}/opencode/remote-run_execute_1`;
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const failure = yield* executor.prepare(openCodeRequest).pipe(Effect.flip);
        assert.strictEqual(failure._tag, "ExecutorOperationError");
        assert.include(failure.message, home);
        assert.isFalse(
          linesOf(machine).some((line) => line.startsWith("exec 'docker' 'run' ")),
          "the container doesn't start without the home",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          gatewayRuntime(machine, mintingProvider(), gateway, {
            address: gatewayAddress({ llmProviders: [opencodeGo.slot] }),
            harnesses: openCodeHarnesses,
          }),
        ),
      );
    },
  );

  it.effect(
    "starts the container without a read-only path or login file that is missing on the machine, and logs both",
    () => {
      const machine = dockerMachine();
      machine.state.missingPaths.add(CREDENTIALS);
      machine.state.homeFiles.delete(".claude/.credentials.json");
      const logs = capturedLogs();
      return Effect.gen(function* () {
        const executor = yield* Executor;
        yield* (yield* executor.prepare(request)).launch(sink);

        const { words } = runOf(machine, CONTAINER);
        const mounts = mountsOf(words);
        assert.isFalse(mounts.some((mount) => mount.includes(`"source=${CREDENTIALS}"`)));
        assert.isFalse(mounts.some((mount) => mount.includes(".claude/.credentials.json")));
        assert.include(
          mounts,
          `type=bind,"source=/home/usine/.claude.json","destination=/usr/local/share/usine/seed/.claude.json",readonly`,
        );
        const warning = logs.warnings.find((line) =>
          line.includes("The container doesn't mount these missing machine paths"),
        );
        assert(warning !== undefined, "the skip is logged");
        assert.include(warning, CREDENTIALS);
        assert.include(warning, "/home/usine/.claude/.credentials.json");
      }).pipe(
        Effect.scoped,
        Effect.provide(runtime(machine, mintingProvider()).pipe(Layer.provideMerge(logs.layer))),
      );
    },
  );

  it.effect(
    "gives the container the Gateway's caller token on docker run's standard input, and the SSH user's shell none",
    () => {
      const machine = dockerMachine();
      const gateway = fakeGateway(machine);
      let given: AttemptRequest | undefined;
      const parent: StubParent = (context) => {
        given = context.request;
        return completes(context);
      };
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const prepared = yield* executor.prepare(request);
        yield* prepared.launch(sink);

        const { words, input } = runOf(machine, CONTAINER);
        const tokens = /^GH_TOKEN=(.+)$/mu.exec(input);
        assert(tokens?.[1] !== undefined, "the container gets the caller token");
        const callerToken = tokens[1];
        assert.include(input, `GIT_CONFIG_VALUE_0=x-usine-gateway-token: ${callerToken}\n`);
        assert.include(input, `ANTHROPIC_AUTH_TOKEN=${callerToken}\n`);
        assert.include(input, "HTTPS_PROXY=http://gw.test:3128\n");
        assert.includeMembers(mountsOf(words), [
          `type=bind,"source=${WORKER_ROOT}/gh","destination=${WORKER_ROOT}/gh",readonly`,
          `type=bind,"source=/run/usine-gateway","destination=/run/usine-gateway",readonly`,
        ]);
        assert(given !== undefined && Schema.is(RemoteShell)(given.host));
        assert.strictEqual(given.host.sshEnvironment.GH_TOKEN, undefined);
        assert.isUndefined(given.host.stdinEnvironment);
        for (const { command, line, stdinEnvironment } of machine.state.calls) {
          assert.notInclude(command.args.join(" "), callerToken);
          assert.strictEqual(command.options.env?.GH_TOKEN, undefined);
          if (line.startsWith("exec 'docker' 'exec' ") || command.args.includes("-N")) continue;
          // Only the cached clone's fetch, as the SSH user, sends the caller token.
          if (stdinEnvironment.GH_TOKEN !== undefined)
            assert.notInclude(line, `'-C' '${WORKTREE}'`);
        }
        assert(
          machine.state.calls.some(
            ({ stdinEnvironment }) => stdinEnvironment.GH_TOKEN !== undefined,
          ),
          "the cached clone's fetch sends the caller token",
        );
        const children = machine.state.calls.filter(({ container }) => container === CONTAINER);
        for (const { stdinEnvironment } of children)
          assert.strictEqual(stdinEnvironment.GH_TOKEN, undefined);
      }).pipe(
        Effect.scoped,
        Effect.provide(gatewayRuntime(machine, mintingProvider(), gateway, { parent })),
      );
    },
  );

  it.effect(
    "reports a machine without Docker as degraded and runs its Attempts as the SSH user",
    () => {
      const machine = fakeMachine();
      const logs = capturedLogs();
      let given: AttemptRequest | undefined;
      const parent: StubParent = (context) => {
        given = context.request;
        return completes(context);
      };
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const report = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
        assert.include(
          Option.getOrElse(report.degraded, () => ""),
          "Neither Podman nor Docker is installed",
        );
        assert.include(logs.lines.join("\n"), "SSH Worker has no Docker or Podman");
        assert.deepStrictEqual(report.findings, [], "no container records OOM kills");
        const prepared = yield* executor.prepare(request);
        yield* prepared.launch(sink);
        assert(given !== undefined && Schema.is(RemoteShell)(given.host));
        assert.strictEqual(given.host.container, undefined);
        assert(linesOf(machine).some((line) => line.includes("'worktree' 'add'")));
        assert(!linesOf(machine).some((line) => line.startsWith("exec 'docker' 'run' ")));
      }).pipe(
        Effect.scoped,
        Effect.provide(
          runtime(machine, mintingProvider(), parent).pipe(Layer.provideMerge(logs.layer)),
        ),
      );
    },
  );

  it.effect(
    "refuses container startup when a shared cache's initialization fails without a preceding preflight",
    () => {
      const volume = "usine-pnpm-store";
      const machine = dockerMachine();
      machine.state.cachePreparationFailure = volume;
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const failure = yield* executor.prepare(request).pipe(Effect.flip);
        assert.strictEqual(failure._tag, "ExecutorOperationError");
        assert.include(failure.message, "permission denied");
        assert.include(failure.message, volume);
        assert.strictEqual(machine.state.containers.size, 0);
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider())));
    },
  );

  it.effect(
    "fails preflight when Docker doesn't answer, the image user ID differs, or cache preparation fails",
    () =>
      Effect.gen(function* () {
        const failureOf = (setup: (machine: ReturnType<typeof fakeMachine>) => void) => {
          const machine = dockerMachine();
          setup(machine);
          return Effect.gen(function* () {
            const executor = yield* Executor;
            return yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
          }).pipe(Effect.flip, Effect.scoped, Effect.provide(runtime(machine, mintingProvider())));
        };
        const unusable = yield* failureOf((machine) => (machine.state.docker = "unusable"));
        const otherUser = yield* failureOf((machine) => (machine.state.hostUserId = "2345"));
        const storeFailed = yield* failureOf(
          (machine) => (machine.state.cachePreparationFailure = "usine-pnpm-store"),
        );
        const turboFailed = yield* failureOf(
          (machine) => (machine.state.cachePreparationFailure = "usine-turbo-cache"),
        );
        const invalidSize = yield* failureOf((machine) => (machine.state.storeSizeKiB = "invalid"));
        for (const failure of [unusable, otherUser, storeFailed, turboFailed, invalidSize]) {
          assert.strictEqual(failure._tag, "WorkerCapabilityError");
          if (failure._tag === "WorkerCapabilityError")
            assert.strictEqual(failure.capability, "container");
        }
        assert.include(unusable.message, "add the user to the docker group");
        assert.include(otherUser.message, "--build-arg USINE_UID=2345");
        assert.include(storeFailed.message, "usine-pnpm-store");
        assert.include(turboFailed.message, "usine-turbo-cache");
        assert.include(invalidSize.message, "Can't measure the shared pnpm store");

        const cached = dockerMachine();
        cached.state.pullError = "Error response from daemon: Get https://ghcr.io/v2/: timeout";
        const report = yield* Effect.gen(function* () {
          const executor = yield* Executor;
          return yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
        }).pipe(Effect.scoped, Effect.provide(runtime(cached, mintingProvider())));
        assert.isTrue(Option.isNone(report.degraded), "the image on the machine still runs");
      }),
  );

  it.effect(
    "ends an unsuccessful Attempt by stopping its children and salvaging in its container, then removes the checkout, the container, and the credential",
    () => {
      const machine = dockerMachine();
      return Effect.gen(function* () {
        const executor = yield* Executor;
        machine.state.salvage = "dirty";
        const prepared = yield* executor.prepare(request);
        const recorded: Array<AttemptSalvage> = [];
        yield* prepared
          .launch({ ...sink, salvage: (salvage) => Effect.sync(() => void recorded.push(salvage)) })
          .pipe(Effect.flip);
        assert.strictEqual(recorded[0]?._tag, "Pushed");
        const salvage = machine.state.calls.flatMap(({ line, container }, index) =>
          line.includes(`'-C' '${WORKTREE}'`) && !line.includes("'update-ref'")
            ? [{ line, container, index }]
            : [],
        );
        for (const { line, container } of salvage)
          assert.strictEqual(container, CONTAINER, `${line} runs in the container`);
        const push = salvage.find(({ line }) => line.includes("'push' '--force'"));
        const { childrenStopped, checkoutGone, containerGone, credentialGone } =
          releaseSteps(machine);
        assertInOrder([
          ["the children's stop", childrenStopped],
          ["the salvage's first git command", salvage[0]?.index ?? -1],
          ["the salvage push", push?.index ?? -1],
          ["the checkout's removal", checkoutGone],
          ["the container's removal", containerGone],
          ["the credential's removal", credentialGone],
        ]);
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider(), fails)));
    },
  );

  it.effect(
    "removes the containers an earlier process left before a Worker's first Attempt, and keeps active resources across SSH login aliases and other workers",
    () => {
      const machine = dockerMachine();
      const leftover = (worker: string, instance = INSTANCE, instanceId: string = INSTANCE_ID) => ({
        id: fakeContainerId((machine.state.containersCreated += 1)),
        args: [],
        labels: new Map([
          ["dev.usine.instance", instance],
          ["dev.usine.instance-id", instanceId],
          ["dev.usine.worker", worker],
        ]),
        environment: "",
        running: true,
        initKilledForMemory: true,
        oomKills: 0,
      });
      machine.state.containers.set("usine-crashed", leftover(WORKER));
      machine.state.containers.set("usine-of-a-removed-worker", leftover("eu-gone"));
      machine.state.containers.set("usine-of-another-instance", leftover(WORKER, "github-app-7"));
      // Another instance folder with the same GitHub App, running on the same machine.
      machine.state.containers.set(
        "usine-of-an-instance-sharing-the-app",
        leftover(WORKER, INSTANCE, "5d0c9a1e-2f4b-4e8a-b7c6-3a9d1e0f2b8c"),
      );
      const second = WorkerName.make("eu-two");
      const secondRequest = CheckoutRequest.make({
        ...request,
        attemptId: AttemptId.make("remote-run/execute/2"),
        worker: second,
        salvageRef: SalvageRef.make("usine/salvage/remote-run/2"),
      });
      const working = Deferred.makeUnsafe<void>();
      const done = Deferred.makeUnsafe<void>();
      const parent: StubParent = (context) =>
        Deferred.succeed(working, undefined).pipe(
          Effect.andThen(Deferred.await(done)),
          Effect.andThen(completes(context)),
        );
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const workers = yield* SshWorkers;
        const first = yield* executor.prepare(request).pipe(
          Effect.flatMap((prepared) => prepared.launch(sink)),
          Effect.scoped,
          Effect.forkChild,
        );
        yield* Deferred.await(working);
        assert.deepStrictEqual([...machine.state.containers.keys()].sort(), [
          "usine-of-an-instance-sharing-the-app",
          "usine-of-another-instance",
          CONTAINER,
        ]);

        yield* workers.addWorker({
          ...ADDRESS,
          machine: {
            _tag: "Fixed",
            tailnet: Option.none(),
            destination: SshDestination.make("other@203.0.113.7"),
          },
        });
        yield* Effect.scoped(
          executor.prepare(CheckoutRequest.make({ ...secondRequest, worker: WORKER })),
        );
        assert(
          machine.state.containers.has(CONTAINER),
          "an SSH login alias keeps the active container",
        );
        assert(
          machine.state.credentials.has(CREDENTIALS),
          "an SSH login alias keeps the active credential",
        );
        yield* workers.addWorker({ ...ADDRESS, name: second });
        yield* Effect.scoped(executor.prepare(secondRequest));
        assert(machine.state.containers.has(CONTAINER), "the running Attempt keeps its container");
        yield* Deferred.succeed(done, undefined);
        yield* Fiber.join(first);
        assert.deepStrictEqual([...machine.state.containers.keys()].sort(), [
          "usine-of-an-instance-sharing-the-app",
          "usine-of-another-instance",
        ]);
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider(), parent)));
    },
  );

  /** Starts `request`'s Attempt in a process that stops while its parent runs, which keeps the checkout. */
  const stopWhileRunning = (
    machine: ReturnType<typeof fakeMachine>,
    credentials: ReturnType<typeof mintingProvider>,
    storage: StubStorage,
  ) => {
    const started = Deferred.makeUnsafe<void>();
    const working: StubParent = () =>
      Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const launch = yield* (yield* executor.prepare(request)).launch(sink).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(launch);
    }).pipe(Effect.scoped, Effect.provide(runtime(machine, credentials, working, storage)));
  };

  /** Returns the calls since `before` that ran git in the checkout as the SSH user. */
  const hostGitInCheckout = (machine: ReturnType<typeof fakeMachine>, before: number) =>
    machine.state.calls
      .slice(before)
      .filter(
        ({ line, container }) =>
          container === undefined &&
          (line.includes(`'-C' '${WORKTREE}'`) ||
            (line.startsWith(`cd '${WORKTREE}'`) && line.includes("'git'"))),
      );

  it.effect(
    "reattaches in a new container with the new credential, even if the Attempt made its .git a file",
    () => {
      const machine = dockerMachine();
      const credentials = mintingProvider();
      const storage = new StubStorage();
      let given: AttemptRequest | undefined;
      const parent: StubParent = (context) => {
        given = context.request;
        return completes(context);
      };
      return Effect.gen(function* () {
        yield* stopWhileRunning(machine, credentials, storage);
        assert.strictEqual(machine.state.containers.size, 0, "a stopping process removes it");
        assert.deepStrictEqual([...machine.state.markers], [MARKER]);
        // A linked worktree's .git is a file; the Attempt could have written one.
        machine.state.linkedCheckout = true;

        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const before = machine.state.calls.length;
          const prepared = yield* executor.prepare(
            CheckoutRequest.make({ ...request, reattach: true }),
          );
          yield* prepared.launch(sink);
          const calls = machine.state.calls.slice(before);
          assert(!calls.some(({ line }) => line.includes("partialClone")), "the checkout stays");
          assert(given !== undefined && Schema.is(RemoteShell)(given.host));
          assert.deepStrictEqual(given.host.container, { runtime: "docker", name: CONTAINER });
          const restarted = calls.findIndex(({ line }) => line.startsWith("exec 'docker' 'run' "));
          const written = calls.findIndex(({ line }) => writesCredential(line));
          assert(restarted >= 0, "a new container starts");
          assert(written >= 0 && written < restarted, "after the new credential is written");
          assert.strictEqual(credentials.minted.length, 2);
          assert.deepStrictEqual(hostGitInCheckout(machine, before), []);
        }).pipe(Effect.scoped, Effect.provide(runtime(machine, credentials, parent, storage)));
        assert.strictEqual(machine.state.containers.size, 0);
      });
    },
  );

  it.effect(
    "records the processes the kernel killed in the container of a stopping process apart from those in the container that reattaches the Attempt",
    () => {
      const machine = dockerMachine();
      machine.state.kernelMemory = "readable";
      const credentials = mintingProvider();
      const storage = new StubStorage();
      const kills: Array<ContainerOutOfMemoryKills> = [];
      const recording = {
        ...sink,
        outOfMemory: (killed: ContainerOutOfMemoryKills) =>
          Effect.sync(() => void kills.push(killed)),
      };
      const ran: Array<string> = [];
      const killed = (count: number) =>
        killsInContainer(machine, count).pipe(Effect.tap((id) => Effect.sync(() => ran.push(id))));
      const started = Deferred.makeUnsafe<void>();
      const stops: StubParent = () =>
        killed(2).pipe(
          Effect.andThen(Deferred.succeed(started, undefined)),
          Effect.andThen(Effect.never),
        );
      const reattached: StubParent = (context) =>
        killed(1).pipe(Effect.andThen(completes(context)));
      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const launch = yield* (yield* executor.prepare(request))
            .launch(recording)
            .pipe(Effect.forkChild);
          yield* Deferred.await(started);
          yield* Fiber.interrupt(launch);
        }).pipe(Effect.scoped, Effect.provide(runtime(machine, credentials, stops, storage)));
        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const prepared = yield* executor.prepare(
            CheckoutRequest.make({ ...request, reattach: true }),
          );
          yield* prepared.launch(recording);
        }).pipe(Effect.scoped, Effect.provide(runtime(machine, credentials, reattached, storage)));

        assert.strictEqual(
          new Set(ran).size,
          2,
          "reattachment runs the Attempt in a new container",
        );
        assert.deepStrictEqual(
          kills.map(({ processes }) => processes),
          [
            [MemoryKilledProcess.make({ command: "vitest worker", pid: 1234 })],
            [MemoryKilledProcess.make({ command: "vitest worker", pid: 1234 })],
          ],
        );
        assert.deepStrictEqual(
          kills.map(({ container, kills }) => ({ container, kills })),
          [
            { container: ran[0], kills: 2 },
            { container: ran[1], kills: 1 },
          ],
        );
      });
    },
  );

  it.effect(
    "salvages a crashed Attempt's checkout in a container, even if the Attempt made its .git a file",
    () => {
      const machine = dockerMachine();
      const credentials = mintingProvider();
      return Effect.gen(function* () {
        yield* stopWhileRunning(machine, credentials, new StubStorage());
        machine.state.linkedCheckout = true;
        machine.state.salvage = "dirty";
        const before = machine.state.calls.length;
        const recorded: Array<AttemptSalvage> = [];
        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          yield* executor.recover(
            {
              attemptId: request.attemptId,
              repository: request.repository,
              worker: WORKER,
              ref: request.salvageRef,
              permissions: "write",
              succeeded: false,
              open: false,
              rejected: Option.none(),
            },
            {
              salvage: (salvage) => Effect.sync(() => void recorded.push(salvage)),
              comments: () => Effect.void,
              windows: aloneOnItem(),
            },
            Effect.succeed(request.commitAuthor),
          );
        }).pipe(Effect.scoped, Effect.provide(runtime(machine, credentials)));
        assert.strictEqual(recorded[0]?._tag, "Pushed");
        const push = machine.state.calls.find(({ line }) => line.includes("'push' '--force'"));
        assert.strictEqual(push?.container, CONTAINER);
        assert.deepStrictEqual(hostGitInCheckout(machine, before), []);
        assert.deepStrictEqual([...machine.state.markers], []);
      });
    },
  );

  it.effect(
    "finds nothing left of an ended Attempt whose checkout is gone at each later start, and finds a kept checkout",
    () => {
      const machine = dockerMachine();
      const credentials = mintingProvider();
      const storage = new StubStorage();
      const recovery = {
        attemptId: request.attemptId,
        repository: request.repository,
        worker: WORKER,
        ref: request.salvageRef,
        permissions: "write",
        succeeded: true,
        open: false,
        rejected: Option.none(),
      } as const;
      // Each start builds a new executor on the same storage.
      const recoverAtStart = Effect.gen(function* () {
        const executor = yield* Executor;
        return yield* executor.recover(
          recovery,
          { salvage: () => Effect.void, comments: () => Effect.void, windows: aloneOnItem() },
          Effect.succeed(request.commitAuthor),
        );
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, credentials, completes, storage)));
      return Effect.gen(function* () {
        yield* stopWhileRunning(machine, credentials, storage);
        machine.state.salvage = "clean";
        const kept = yield* recoverAtStart;
        assert.strictEqual(kept, "found", "a start that finds the checkout reconciles it");
        // The fake machine doesn't model the checkout's removal.
        machine.state.cacheExists = false;
        const first = yield* recoverAtStart;
        const second = yield* recoverAtStart;
        assert.deepStrictEqual([first, second], ["gone", "gone"]);
        assert.strictEqual(machine.state.containers.size, 0);
      });
    },
  );

  it.effect(
    "removes the connection record of an ended Attempt whose checkout is gone, and keeps the record of a found one, after a failed cleanup on the machine",
    () => {
      const machine = dockerMachine();
      const credentials = mintingProvider();
      const storage = new StubStorage();
      const logs = capturedLogs();
      const settled = AttemptId.make("settled/run/1");
      const records = new Map<AttemptId, SshWorkerAddress>([
        [request.attemptId, ADDRESS],
        [settled, ADDRESS],
      ]);
      const recovery = (attemptId: AttemptId) =>
        ({
          attemptId,
          repository: request.repository,
          worker: WORKER,
          ref: request.salvageRef,
          permissions: "write",
          succeeded: false,
          open: false,
          rejected: Option.none(),
        }) as const;
      const recordSink = {
        salvage: () => Effect.void,
        comments: () => Effect.void,
        windows: aloneOnItem(),
      };
      return Effect.gen(function* () {
        yield* stopWhileRunning(machine, credentials, storage);
        machine.state.salvage = "dirty";
        machine.state.containerRemovalFails = true;
        const results = yield* Effect.gen(function* () {
          const executor = yield* Executor;
          const recover = (attemptId: AttemptId) =>
            executor
              .recover(recovery(attemptId), recordSink, Effect.succeed(request.commitAuthor))
              .pipe(Effect.result);
          const kept = yield* recover(request.attemptId);
          const gone = yield* recover(settled);
          return { kept, gone };
        }).pipe(
          Effect.scoped,
          Effect.provide(
            executorLayer(machine, credentials, ADDRESS, completes, storage, {
              attemptConnections: {
                read: (id) => Effect.sync(() => Option.fromNullishOr(records.get(id))),
                write: (id, connection) => Effect.sync(() => void records.set(id, connection)),
                remove: (id) => Effect.sync(() => void records.delete(id)),
              },
            }).pipe(Layer.provide(noGateway), Layer.provideMerge(logs.layer)),
          ),
        );
        assert(results.kept._tag === "Success");
        assert.strictEqual(results.kept.success, "found");
        assert.strictEqual(machine.state.containers.size, 1, "the container removal failed");
        assert(results.gone._tag === "Success");
        assert.strictEqual(results.gone.success, "gone");
        assert.isFalse(records.has(settled), "no later recovery would remove the record");
        assert.isTrue(
          records.has(request.attemptId),
          "a later recovery reaches the leftover container through the record",
        );
        const kept = logs.infos.filter((line) =>
          line.includes("Kept the attempt connection after incomplete resource cleanup"),
        );
        assert.lengthOf(kept, 1);
        assert.include(kept[0], request.attemptId);
        const removed = logs.infos.filter((line) =>
          line.includes("Removed the attempt connection after incomplete resource cleanup"),
        );
        assert.lengthOf(removed, 1);
        assert.include(removed[0], settled);
      });
    },
  );

  it.effect(
    "derives the limits for one Attempt, and logs them, when a container starts before any preflight on the Worker",
    () => {
      const machine = dockerMachine();
      const credentials = mintingProvider();
      const logs = capturedLogs();
      machine.state.memoryGib = 8;
      const address: SshWorkerAddress = {
        ...ADDRESS,
        container: {
          image: Option.some(ContainerImage.make("ghcr.io/example/attempt:desktop")),
          cpus: Option.none(),
          memoryMib: Option.none(),
          pids: Option.none(),
          shmSizeMib: Option.none(),
          tmpfsSizeMib: Option.none(),
        },
      };
      return Effect.gen(function* () {
        yield* stopWhileRunning(machine, credentials, new StubStorage());
        const before = machine.state.calls.length;
        yield* Effect.gen(function* () {
          const executor = yield* Executor;
          yield* executor.recover(
            {
              attemptId: request.attemptId,
              repository: request.repository,
              worker: WORKER,
              ref: request.salvageRef,
              permissions: "write",
              succeeded: false,
              open: false,
              rejected: Option.none(),
            },
            { salvage: () => Effect.void, comments: () => Effect.void, windows: aloneOnItem() },
            Effect.succeed(request.commitAuthor),
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            executorLayer(machine, credentials, address).pipe(
              Layer.provide(noGateway),
              Layer.provideMerge(logs.layer),
            ),
          ),
        );
        assert.lengthOf(
          linesOf(machine)
            .slice(before)
            .filter((line) => line.includes("nproc")),
          1,
          "the recovery read the machine once",
        );
        const pulls = linesOf(machine).filter((line) => line.startsWith("exec 'docker' 'pull' "));
        assert.lengthOf(pulls, 0, "a recovery pulls no moving tag that the machine has");
        const contained = logs.lines.find((line) =>
          line.includes("SSH Worker runs each Attempt in its own container"),
        );
        assert(contained !== undefined, "the recovery logged the limits it applied");
        const json7 = yield* Schema.decodeEffect(CapturedLog)(contained).pipe(Effect.orDie);
        assert.deepInclude(json7[1], {
          worker: WORKER,
          cpus: 4,
          memoryMib: 7168,
          pids: 60_976,
          derivedLimits: "cpus,memoryMib,pids",
          slots: 1,
          machineCpus: 4,
          machineMemoryMib: 8192,
          machineTasks: 62_000,
        });
        assert.notInclude(logs.lines.join("\n"), "SSH Worker preflight verified");
      });
    },
  );

  it.effect(
    "records the processes the kernel killed in the Attempt's container for memory before it removes the container",
    () => {
      const machine = dockerMachine();
      let ran: string | undefined;
      // The kernel kills the largest processes, such as a test runner, and the container runs on.
      const exceedsMemory: StubParent = (context) =>
        killsInContainer(machine, 2).pipe(
          Effect.tap((id) => Effect.sync(() => void (ran = id))),
          Effect.andThen(completes(context)),
        );
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const prepared = yield* executor.prepare(request);
        const kills: Array<ContainerOutOfMemoryKills> = [];
        yield* prepared.launch({
          ...sink,
          outOfMemory: (killed) => Effect.sync(() => void kills.push(killed)),
        });
        assert.deepStrictEqual(
          kills.map(({ container, kills, memoryMib }) => ({ container, kills, memoryMib })),
          [{ container: ran, kills: 2, memoryMib: 4096 }],
        );
        assert.deepStrictEqual(
          kills[0]?.processes,
          [],
          "unreadable host logs preserve the counter",
        );
        const { childrenStopped, containerGone } = releaseSteps(machine);
        assertInOrder([
          ["the children's stop", childrenStopped],
          ["the kills' read", killsRead(machine)],
          ["the container's removal", containerGone],
        ]);
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider(), exceedsMemory)));
    },
  );

  it.effect(
    "salvages an Attempt whose container stopped, such as after an out-of-memory kill, in the container started again",
    () => {
      const machine = dockerMachine();
      const logs = capturedLogs();
      // The children die with the container: the kernel killed it for memory, or a test signaled
      // its init (#575).
      const stopsItsContainer: StubParent = (context) =>
        Effect.sync(() => {
          const container = machine.state.containers.get(CONTAINER);
          if (container !== undefined) container.running = false;
        }).pipe(Effect.andThen(fails(context)));
      return Effect.gen(function* () {
        const executor = yield* Executor;
        machine.state.salvage = "dirty";
        const prepared = yield* executor.prepare(request);
        const recorded: Array<AttemptSalvage> = [];
        const kills: Array<ContainerOutOfMemoryKills> = [];
        yield* prepared
          .launch({
            ...sink,
            salvage: (salvage) => Effect.sync(() => void recorded.push(salvage)),
            outOfMemory: (killed) => Effect.sync(() => void kills.push(killed)),
          })
          .pipe(Effect.flip);
        assert.strictEqual(recorded[0]?._tag, "Pushed");
        assert.deepStrictEqual(
          kills.map(({ kills, memoryMib }) => ({ kills, memoryMib })),
          [{ kills: 1, memoryMib: 4096 }],
          "the start for the salvage doesn't lose the killed init",
        );
        const lines = linesOf(machine);
        const push = lines.findIndex((line) => line.includes("'push' '--force'"));
        assert.strictEqual(machine.state.calls[push]?.container, CONTAINER);
        const { childrenStopped, containerGone } = releaseSteps(machine);
        assertInOrder([
          ["the children's stop", childrenStopped],
          ["the container's start", lines.indexOf(`exec 'docker' 'start' '${CONTAINER}'`)],
          ["the salvage push", push],
          ["the container's removal", containerGone],
        ]);
        assert.deepStrictEqual(hostGitInCheckout(machine, 0), []);
        assert(
          logs.lines.some(
            (line) => line.includes("starting it again") && line.includes('"oomKilled":"true"'),
          ),
          "the log says why the container stopped",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          runtime(machine, mintingProvider(), stopsItsContainer).pipe(
            Layer.provideMerge(logs.layer),
          ),
        ),
      );
    },
  );

  it.effect(
    "records a process the kernel killed for memory before a start for another reason reset the container's counter",
    () => {
      const machine = dockerMachine();
      machine.state.kernelMemory = "readable";
      // The kernel kills a test runner, then a test signals the container's init.
      const killsThenStops: StubParent = (context) =>
        killsInContainer(machine, 1).pipe(
          Effect.andThen(
            Effect.sync(() => {
              const container = machine.state.containers.get(CONTAINER);
              assert(container !== undefined, "the Attempt's container runs");
              container.running = false;
              container.initKilledForMemory = false;
            }),
          ),
          Effect.andThen(fails(context)),
        );
      return Effect.gen(function* () {
        const executor = yield* Executor;
        machine.state.salvage = "dirty";
        const prepared = yield* executor.prepare(request);
        const kills: Array<ContainerOutOfMemoryKills> = [];
        yield* prepared
          .launch({
            ...sink,
            outOfMemory: (killed) => Effect.sync(() => void kills.push(killed)),
          })
          .pipe(Effect.flip);
        assert.deepStrictEqual(
          kills.map(({ kills, processes }) => ({ kills, processes })),
          [
            {
              kills: 1,
              processes: [MemoryKilledProcess.make({ command: "vitest worker", pid: 1234 })],
            },
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider(), killsThenStops)));
    },
  );

  it.effect(
    "records at most the cap of killed processes and the whole count when the kernel logs name more than the counter",
    () => {
      // The kernel logs name kills written after the counter's read, past the cap.
      const counted = 2;
      const victims = MAX_KILLED_PROCESSES + 1;
      const machine = dockerMachine();
      machine.state.kernelMemory = "readable";
      machine.state.kernelVictims = victims;
      const exceedsMemory: StubParent = (context) =>
        killsInContainer(machine, counted).pipe(Effect.andThen(completes(context)));
      const logs = capturedLogs();
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const prepared = yield* executor.prepare(request);
        const kills: Array<ContainerOutOfMemoryKills> = [];
        yield* prepared.launch({
          ...sink,
          outOfMemory: (killed) => Effect.sync(() => void kills.push(killed)),
        });
        assert.strictEqual(kills.length, 1);
        assert.strictEqual(kills[0]?.kills, Math.max(counted, victims));
        assert.deepStrictEqual(
          kills[0]?.processes,
          Array.from({ length: Math.min(victims, MAX_KILLED_PROCESSES) }, (_, index) =>
            MemoryKilledProcess.make({ command: "vitest worker", pid: 1234 + index }),
          ),
        );
        const capped = logs.warnings.filter((line) =>
          line.includes("Recording only the first killed processes"),
        );
        assert.lengthOf(capped, 1);
        const [, fields] = yield* Schema.decodeEffect(CapturedLog)(capped[0] ?? "").pipe(
          Effect.orDie,
        );
        assert.deepInclude(fields, { identified: victims, kept: MAX_KILLED_PROCESSES });
        const read = logs.infos.filter((line) =>
          line.includes("Read the kernel OOM process details on the worker"),
        );
        assert.lengthOf(read, 1);
        const [, readFields] = yield* Schema.decodeEffect(CapturedLog)(read[0] ?? "").pipe(
          Effect.orDie,
        );
        assert.deepInclude(readFields, { source: "journal", identified: victims });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          runtime(machine, mintingProvider(), exceedsMemory).pipe(Layer.provideMerge(logs.layer)),
        ),
      );
    },
  );

  it.effect("records nothing and says why when the kernel logs name no kill before a start", () => {
    const machine = dockerMachine();
    machine.state.kernelMemory = "no-kills";
    // A test signals the container's init; the kernel killed nothing.
    const stops: StubParent = (context) =>
      Effect.sync(() => {
        const container = machine.state.containers.get(CONTAINER);
        assert(container !== undefined, "the Attempt's container runs");
        container.running = false;
        container.initKilledForMemory = false;
      }).pipe(Effect.andThen(fails(context)));
    const logs = capturedLogs();
    return Effect.gen(function* () {
      const executor = yield* Executor;
      machine.state.salvage = "dirty";
      const prepared = yield* executor.prepare(request);
      const kills: Array<ContainerOutOfMemoryKills> = [];
      yield* prepared
        .launch({
          ...sink,
          outOfMemory: (killed) => Effect.sync(() => void kills.push(killed)),
        })
        .pipe(Effect.flip);
      assert.deepStrictEqual(kills, []);
      assert(linesOf(machine).some((line) => line.includes("journalctl -k")));
      assert.lengthOf(
        logs.infos.filter((line) =>
          line.includes(
            "The kernel logs name no process killed in the container before its starts",
          ),
        ),
        1,
      );
      const read = logs.infos.filter((line) =>
        line.includes("Read the kernel OOM process details on the worker"),
      );
      assert.lengthOf(read, 1);
      const [, fields] = yield* Schema.decodeEffect(CapturedLog)(read[0] ?? "").pipe(Effect.orDie);
      assert.deepInclude(fields, { source: "dmesg", identified: 0 });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        runtime(machine, mintingProvider(), stops).pipe(Layer.provideMerge(logs.layer)),
      ),
    );
  });

  // The release of a failed Attempt starts the container again only if it stopped.
  it.effect(
    "reads no kernel log when a failed Attempt's container ran on and the kernel killed nothing",
    () => {
      const machine = dockerMachine();
      machine.state.kernelMemory = "readable";
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const prepared = yield* executor.prepare(request);
        const kills: Array<ContainerOutOfMemoryKills> = [];
        yield* prepared
          .launch({
            ...sink,
            outOfMemory: (killed) => Effect.sync(() => void kills.push(killed)),
          })
          .pipe(Effect.exit);
        assert.deepStrictEqual(kills, []);
        assert(killsRead(machine) >= 0, "the counter was read");
        assert(!linesOf(machine).some((line) => line.includes("journalctl -k")));
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider(), fails)));
    },
  );

  for (const change of ["docker-installed", "docker-removed"] as const)
    it.effect(
      change === "docker-installed"
        ? "refuses to reattach a checkout from before Docker, since the SSH user can now use Docker"
        : "refuses to reattach a container's checkout as the SSH user once the machine has no Docker",
      () => {
        const machine = change === "docker-installed" ? fakeMachine() : dockerMachine();
        const credentials = mintingProvider();
        const storage = new StubStorage();
        return Effect.gen(function* () {
          yield* stopWhileRunning(machine, credentials, storage);
          machine.state.docker = change === "docker-installed" ? "running" : "absent";
          const before = machine.state.calls.length;
          const failure = yield* Effect.flatMap(Executor, (executor) =>
            failureAtLimit((retry) => executor.prepare(reattaching(request), retry)),
          ).pipe(Effect.scoped, Effect.provide(runtime(machine, credentials, completes, storage)));
          assert.include(
            failure.message,
            change === "docker-installed"
              ? "is from before the machine used containers"
              : "no longer has a container runtime",
          );
          const calls = machine.state.calls.slice(before);
          assert(!calls.some(({ line }) => line.startsWith("exec 'docker' 'run' ")));
          assert.deepStrictEqual(hostGitInCheckout(machine, before), []);
        });
      },
    );

  /** The recovery of `request`'s Attempt after a restart. */
  const recoveryOf = (succeeded: boolean) =>
    ({
      attemptId: request.attemptId,
      repository: request.repository,
      worker: WORKER,
      ref: request.salvageRef,
      permissions: "write",
      succeeded,
      open: false,
      rejected: Option.none(),
    }) as const;

  const recoverySink = {
    salvage: () => Effect.void,
    comments: () => Effect.void,
    windows: aloneOnItem(),
  };

  for (const change of ["docker-installed", "docker-removed"] as const)
    for (const succeeded of [true, false])
      it.effect(
        `refuses to recover ${succeeded ? "a succeeded" : "a failed"} Attempt's checkout ${
          change === "docker-installed"
            ? "from before Docker, since the SSH user can now use Docker"
            : "of a container as the SSH user once the machine has no Docker"
        }`,
        () => {
          const machine = change === "docker-installed" ? fakeMachine() : dockerMachine();
          const credentials = mintingProvider();
          const storage = new StubStorage();
          return Effect.gen(function* () {
            yield* stopWhileRunning(machine, credentials, storage);
            machine.state.docker = change === "docker-installed" ? "running" : "absent";
            machine.state.salvage = "dirty";
            const before = machine.state.calls.length;
            const failure = yield* Effect.gen(function* () {
              const executor = yield* Executor;
              return yield* executor.recover(
                recoveryOf(succeeded),
                recoverySink,
                Effect.succeed(request.commitAuthor),
              );
            }).pipe(
              Effect.flip,
              Effect.scoped,
              Effect.provide(runtime(machine, credentials, completes, storage)),
            );
            assert.include(
              failure.message,
              change === "docker-installed"
                ? "is from before the machine used containers"
                : "no longer has a container runtime",
            );
            assert.deepStrictEqual(hostGitInCheckout(machine, before), []);
          });
        },
      );

  for (const change of ["docker-installed", "docker-removed"] as const)
    it.effect(
      change === "docker-installed"
        ? "salvages a kept checkout from before Docker as the SSH user once Docker is installed"
        : "salvages a kept container checkout in a container once the machine has no Docker",
      () => {
        const machine = change === "docker-installed" ? fakeMachine() : dockerMachine();
        const refusing = { value: true };
        const attemptRuntime = refusingCancel(refusing)(
          stubAttemptRuntime(new StubStorage(), fails),
        );
        return Effect.gen(function* () {
          const executor = yield* Executor;
          const failure = yield* (yield* executor.prepare(request)).launch(sink).pipe(Effect.flip);
          assert.strictEqual(failure.message, "The parent stopped");
          machine.state.docker = change === "docker-installed" ? "running" : "absent";
          machine.state.salvage = "dirty";
          yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1);
          const before = machine.state.calls.length;
          refusing.value = false;
          yield* executor.cancel(request.attemptId, "cancel");
          const calls = machine.state.calls.slice(before);
          const hostGit = hostGitInCheckout(machine, before);
          const containerGit = calls.filter(
            ({ line, container }) => container !== undefined && line.includes("'git'"),
          );
          const hostStop = calls.findIndex(({ line }) => line === KILL_CHILDREN);
          const containerStop = calls.findIndex(({ line, container }) => {
            const words = remoteWords(line);
            return (
              container === undefined &&
              words[2] === STOP_CHILDREN_SCRIPT &&
              words[5] === CONTAINER &&
              words.at(-1) === WORKTREE
            );
          });
          const stop = change === "docker-installed" ? hostStop : containerStop;
          assert(stop >= 0, "the cancel stops the Attempt's children where they ran");
          assert.strictEqual(
            change === "docker-installed" ? containerStop : hostStop,
            -1,
            "the cancel doesn't stop the children where they didn't run",
          );
          const firstGit = calls.findIndex(
            (call) => hostGit.includes(call) || containerGit.includes(call),
          );
          assert(stop < firstGit, "the cancel stops the children before the salvage's first git");
          if (change === "docker-installed") {
            assert(
              hostGit.length > 0,
              "the salvage's git runs as the SSH user, as the Attempt did",
            );
            assert.deepStrictEqual(containerGit, []);
            assert(
              !calls.some(({ line }) => line.startsWith("exec 'docker' 'run' ")),
              "the salvage starts no container for a checkout from before Docker",
            );
          } else {
            assert.deepStrictEqual(
              hostGit,
              [],
              "the SSH user runs no git in a container's checkout",
            );
            assert(containerGit.length > 0, "the salvage's git runs in the Attempt's container");
          }
        }).pipe(
          Effect.scoped,
          Effect.provide(
            executorOver(machine, mintingProvider(), ADDRESS, attemptRuntime).pipe(
              Layer.provide(noGateway),
            ),
          ),
        );
      },
    );

  it.effect("removes a succeeded Attempt's container checkout and its marker in a recovery", () => {
    const machine = dockerMachine();
    const credentials = mintingProvider();
    const storage = new StubStorage();
    return Effect.gen(function* () {
      yield* stopWhileRunning(machine, credentials, storage);
      assert.deepStrictEqual([...machine.state.markers], [MARKER]);
      const before = machine.state.calls.length;
      const recovered = yield* Effect.gen(function* () {
        const executor = yield* Executor;
        return yield* executor.recover(
          recoveryOf(true),
          recoverySink,
          Effect.succeed(request.commitAuthor),
        );
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, credentials, completes, storage)));
      assert.strictEqual(recovered, "found");
      const calls = machine.state.calls.slice(before);
      assert(
        calls.some(
          ({ line, container }) =>
            container === undefined && line.includes('rm -rf "$1"') && line.includes(WORKTREE),
        ),
        "the standalone checkout is removed",
      );
      assert.deepStrictEqual([...machine.state.markers], [], "the marker goes with the checkout");
      assert.deepStrictEqual(hostGitInCheckout(machine, before), []);
    });
  });

  it.effect(
    "fails preflight when the SSH user is in the docker group but has no docker CLI",
    () => {
      const machine = dockerMachine();
      machine.state.docker = "socket-only";
      return Effect.gen(function* () {
        const executor = yield* Executor;
        const failure = yield* executor.preflight(WORKER, [TEST_AGENT.brain], 1).pipe(Effect.flip);
        assert(failure._tag === "WorkerCapabilityError");
        assert.strictEqual(failure.capability, "container");
        assert.include(failure.message, "can use Docker's socket");
      }).pipe(Effect.scoped, Effect.provide(runtime(machine, mintingProvider())));
    },
  );

  it.effect("mounts each harness's login files by its own route", () => {
    const [claude, codex, antigravity] = LOGINS;
    const machine = dockerMachine();
    for (const login of LOGINS) machine.state.homeFiles.add(login.mounted).add(login.seeded);
    const gateway = fakeGateway(machine, BOTH_PROVIDERS);
    const logs = capturedLogs();
    const mountsFor = ({ mounted, seeded }: (typeof LOGINS)[number]) => [
      `type=bind,"source=/home/usine/${mounted}","destination=/home/usine/${mounted}"`,
      `type=bind,"source=/home/usine/${seeded}","destination=/usr/local/share/usine/seed/${seeded}",readonly`,
    ];
    const ready = () => (spec: BrainSpec) =>
      Effect.succeed(HarnessReady.make({ harness: spec.harness }));
    return Effect.gen(function* () {
      const executor = yield* Executor;
      const brains = [claude.brain, codex.brain, antigravity.brain];
      yield* executor.preflight(WORKER, brains, 1);
      const mounts = mountsOf(preflightRunOf(machine));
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
});
