import { assert, describe, it } from "@effect/vitest";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import { HarnessModels, HarnessUnavailableError } from "@usine/core/agent/capability";
import { ModelProviderId } from "@usine/core/agent/provider";
import {
  ContainerCpus,
  ContainerImage,
  ContainerLimits,
  ContainerMemoryMib,
  ContainerPids,
  WorkerName,
} from "@usine/core/worker";
import {
  ExecutorOperationError,
  fullPreflight,
  HarnessProgress,
  WorkerCapabilityError,
} from "@usine/executor";
import { DateTime, Option, Result } from "effect";
import { recordPreflight, unchecked, type WorkerPreflight } from "../src/worker-status.ts";

const worker = WorkerName.make("local");
const brain = (harness: Harness, model: string) =>
  BrainSpec.make({ harness, model: ModelId.make(model), options: { effort: Effort.make("high") } });
const codex = brain(Harness.make("codex"), "gpt-5.6-sol");
const claude = brain(Harness.make("claude"), "claude-opus-4-1");
const pi = brain(Harness.make("pi"), "gpt-5.6-sol");
const at = (hour: number) =>
  DateTime.makeUnsafe(`2026-10-20T${String(hour).padStart(2, "0")}:00:00Z`);

const summary = (preflight: WorkerPreflight) => ({
  prerequisites: Option.match(preflight.prerequisites, {
    onNone: () => "unchecked",
    onSome: (check) => `${check._tag} ${DateTime.formatIso(check.checkedAt)}`,
  }),
  harnesses: preflight.harnesses.map(
    ({ harness, check }) => `${harness} ${check._tag} ${DateTime.formatIso(check.checkedAt)}`,
  ),
});

const list = (harness: Harness, provider: string, model: string) =>
  HarnessModels.make({
    harness,
    provider: ModelProviderId.make(provider),
    models: [ModelId.make(model)],
  });

/** Returns each list that `preflight` has, as `<harness> <provider>: <models>`. */
const lists = (preflight: WorkerPreflight) =>
  preflight.harnesses.flatMap(({ models }) =>
    models.map((each) => `${each.harness} ${each.provider}: ${each.models.join(", ")}`),
  );

const notLoggedIn = (harness: Harness, progress = Option.none<HarnessProgress>()) =>
  WorkerCapabilityError.make({
    worker,
    capability: "harness-login",
    message: `${harness} is not logged in`,
    progress,
    cause: HarnessUnavailableError.make({ harness, capability: "login", message: "not logged in" }),
  });

describe("Worker preflight record", () => {
  it("keeps the findings of the last machine check through a preflight without a machine or a failed one", () => {
    const finding = "The SSH user can't read the kernel journal";
    const checked = recordPreflight(
      unchecked(worker),
      [codex],
      at(8),
      Result.succeed({ ...fullPreflight, findings: [finding] }),
    );
    assert.deepStrictEqual(checked.findings, [finding]);
    const deferred = recordPreflight(
      checked,
      [codex],
      at(9),
      Result.succeed({
        ...fullPreflight,
        deferred: Option.some("Checked on the worker's first machine each day."),
      }),
    );
    assert.deepStrictEqual(deferred.findings, [finding]);
    const failed = recordPreflight(
      deferred,
      [codex],
      at(10),
      Result.fail(
        WorkerCapabilityError.make({
          worker,
          capability: "machine",
          message: "Can't connect",
          cause: new Error("refused"),
        }),
      ),
    );
    assert.deepStrictEqual(failed.findings, [finding]);
    const fixed = recordPreflight(failed, [codex], at(11), Result.succeed(fullPreflight));
    assert.deepStrictEqual(fixed.findings, []);
  });

  it("records the limits and findings of a machine check that deferred a missing image", () => {
    const limits = ContainerLimits.make({
      cpus: ContainerCpus.make(2),
      memoryMib: ContainerMemoryMib.make(4096),
      pids: ContainerPids.make(4096),
    });
    const finding = "The SSH user can't read the kernel journal";
    const record = recordPreflight(
      unchecked(worker),
      [codex],
      at(9),
      Result.succeed({
        ...fullPreflight,
        deferred: Option.some("Checked by the preflight that pulls the attempt image."),
        missingImage: Option.some(ContainerImage.make("ghcr.io/basaltbytes/usine-worker:next")),
        containerLimits: Option.some(limits),
        findings: [finding],
      }),
    );
    assert.deepStrictEqual(summary(record), {
      prerequisites: "Passed 2026-10-20T09:00:00.000Z",
      harnesses: ["codex Deferred 2026-10-20T09:00:00.000Z"],
    });
    assert.deepStrictEqual(record.containerLimits, Option.some(limits));
    assert.deepStrictEqual(record.findings, [finding]);
  });

  it("takes the gateway upgrade from every passed preflight and keeps it through a failed one", () => {
    const upgrade = "Gateway usine-gateway is older than this orchestrator";
    const checked = recordPreflight(
      unchecked(worker),
      [codex],
      at(8),
      Result.succeed({
        ...fullPreflight,
        deferred: Option.some("Checked on the worker's first machine each day."),
        gatewayUpgrade: Option.some(upgrade),
      }),
    );
    assert.deepStrictEqual(checked.gatewayUpgrade, Option.some(upgrade));
    const failed = recordPreflight(
      checked,
      [codex],
      at(9),
      Result.fail(notLoggedIn(codex.harness)),
    );
    assert.deepStrictEqual(failed.gatewayUpgrade, Option.some(upgrade));
    const upgraded = recordPreflight(failed, [codex], at(10), Result.succeed(fullPreflight));
    assert.deepStrictEqual(upgraded.gatewayUpgrade, Option.none());
  });

  it("fails an unavailable harness, passes the ones checked before it, and keeps the rest", () => {
    const finding = "The SSH user can't read the kernel journal";
    const started = recordPreflight(
      unchecked(worker),
      [pi],
      at(8),
      Result.succeed({ ...fullPreflight, findings: [finding] }),
    );
    const record = recordPreflight(
      started,
      [codex, claude, pi],
      at(9),
      Result.fail(notLoggedIn(Harness.make("claude"))),
    );
    assert.deepStrictEqual(summary(record), {
      prerequisites: "Passed 2026-10-20T08:00:00.000Z",
      harnesses: [
        "claude Failed 2026-10-20T09:00:00.000Z",
        "codex Passed 2026-10-20T09:00:00.000Z",
        "pi Passed 2026-10-20T08:00:00.000Z",
      ],
    });
    const failed = record.harnesses[0]?.check;
    assert(failed?._tag === "Failed", "claude failed");
    assert.deepStrictEqual(failed.capability, Option.some("harness-login"));
    assert.strictEqual(failed.message, "claude is not logged in");
    assert.deepStrictEqual(record.findings, [finding]);
  });

  it("keeps each harness's models until a check of the harness replaces or drops them", () => {
    const opencode = brain(Harness.make("opencode"), "opencode-go/glm-5.3");
    const openCodeGpt = brain(opencode.harness, "gpt-5.6-sol");
    const models = (preflight: WorkerPreflight) =>
      preflight.harnesses.flatMap((harness) => harness.models.flatMap((each) => each.models));
    const first = recordPreflight(
      unchecked(worker),
      [claude, openCodeGpt],
      at(8),
      Result.succeed({
        ...fullPreflight,
        models: [
          list(claude.harness, "anthropic", "opus"),
          list(opencode.harness, "openai", "gpt-5.6-sol"),
        ],
      }),
    );
    assert.deepStrictEqual(models(first), ["opus", "gpt-5.6-sol"]);

    // A save checks only its new brain, here of another provider.
    const saved = recordPreflight(
      first,
      [opencode],
      at(9),
      Result.succeed({
        ...fullPreflight,
        models: [list(opencode.harness, "opencode-go", "opencode-go/glm-5.3")],
      }),
    );
    assert.deepStrictEqual(models(saved), ["opus", "gpt-5.6-sol", "opencode-go/glm-5.3"]);

    const deferred = recordPreflight(
      saved,
      [claude, opencode],
      at(10),
      Result.succeed({ ...fullPreflight, deferred: Option.some("Checked on the first machine.") }),
    );
    assert.deepStrictEqual(models(deferred), models(saved));

    const unread = recordPreflight(deferred, [claude], at(11), Result.succeed(fullPreflight));
    assert.deepStrictEqual(models(unread), ["gpt-5.6-sol", "opencode-go/glm-5.3"]);

    const loggedOut = recordPreflight(
      saved,
      [opencode, claude],
      at(11),
      Result.fail(notLoggedIn(claude.harness)),
    );
    assert.deepStrictEqual(models(loggedOut), ["gpt-5.6-sol", "opencode-go/glm-5.3"]);

    // The failed check read new lists before it failed, and none for OpenCode Go.
    const relisted = recordPreflight(
      saved,
      [openCodeGpt, opencode, claude],
      at(11),
      Result.fail(
        notLoggedIn(
          claude.harness,
          Option.some(
            HarnessProgress.make({
              passed: [openCodeGpt, opencode],
              decisions: [],
              failed: Option.some(claude),
              models: [list(opencode.harness, "openai", "gpt-next")],
            }),
          ),
        ),
      ),
    );
    assert.deepStrictEqual(models(relisted), ["gpt-next"]);

    // A decision brain's provider loses a list that the check didn't get again.
    const decided = recordPreflight(
      saved,
      [claude],
      at(11),
      Result.succeed({ ...fullPreflight, models: [list(claude.harness, "anthropic", "sonnet")] }),
      [opencode],
    );
    assert.deepStrictEqual(models(decided), ["sonnet", "gpt-5.6-sol"]);
  });

  const opencode = Harness.make("opencode");
  const openCodeGpt = brain(opencode, "gpt-new");
  const go = brain(opencode, "opencode-go/glm-off");
  const progress = HarnessProgress.make({
    passed: [openCodeGpt, claude],
    decisions: [],
    failed: Option.some(go),
    models: [list(opencode, "openai", "gpt-test"), list(claude.harness, "anthropic", "sonnet")],
  });

  it("keeps the lists of a harness that fails for a later brain, except the failed provider's", () => {
    const failed = Result.fail(notLoggedIn(opencode, Option.some(progress)));
    const first = recordPreflight(unchecked(worker), [openCodeGpt, claude, go], at(9), failed);
    assert.deepStrictEqual(summary(first), {
      prerequisites: "unchecked",
      harnesses: [
        "claude Passed 2026-10-20T09:00:00.000Z",
        "opencode Failed 2026-10-20T09:00:00.000Z",
      ],
    });
    const read = ["claude anthropic: sonnet", "opencode openai: gpt-test"];
    assert.deepStrictEqual(lists(first), read);

    const before = recordPreflight(
      unchecked(worker),
      [go, codex],
      at(8),
      Result.succeed({
        ...fullPreflight,
        models: [
          list(opencode, "opencode-go", "opencode-go/glm-5.3"),
          list(codex.harness, "openai", "gpt-codex"),
        ],
      }),
    );
    const later = recordPreflight(before, [openCodeGpt, claude, go, codex], at(9), failed);
    assert.deepStrictEqual(lists(later), [read[0], "codex openai: gpt-codex", read[1]]);
  });

  it("updates the lists of decision brains when a check after every harness fails", () => {
    const before = recordPreflight(
      unchecked(worker),
      [claude, go],
      at(8),
      Result.succeed({
        ...fullPreflight,
        models: [
          list(claude.harness, "anthropic", "opus"),
          list(opencode, "openai", "gpt-old"),
          list(opencode, "opencode-go", "opencode-go/glm-5.3"),
        ],
      }),
      [openCodeGpt],
    );
    assert.deepStrictEqual(lists(before), [
      "claude anthropic: opus",
      "opencode openai: gpt-old",
      "opencode opencode-go: opencode-go/glm-5.3",
    ]);
    const failed = WorkerCapabilityError.make({
      worker,
      capability: "credentials",
      message: "The integration isn't ready",
      progress: Option.some(
        HarnessProgress.make({
          passed: [claude, go],
          // Its harness gave no list.
          decisions: [openCodeGpt],
          failed: Option.none(),
          models: [
            list(claude.harness, "anthropic", "sonnet"),
            list(opencode, "opencode-go", "opencode-go/glm-next"),
          ],
        }),
      ),
      cause: new Error("exit code 1"),
    });
    const record = recordPreflight(before, [claude, go], at(9), Result.fail(failed), [openCodeGpt]);
    assert.deepStrictEqual(lists(record), [
      "claude anthropic: sonnet",
      "opencode opencode-go: opencode-go/glm-next",
    ]);
  });

  it("records what passed before the Gateway or the connection failed a check", () => {
    const before = recordPreflight(
      unchecked(worker),
      [go, claude],
      at(8),
      Result.succeed({
        ...fullPreflight,
        models: [
          list(opencode, "opencode-go", "opencode-go/glm-5.3"),
          list(claude.harness, "anthropic", "opus"),
        ],
      }),
    );
    for (const error of [
      WorkerCapabilityError.make({
        worker,
        capability: "gateway",
        message: "The forward proxy blocks a host",
        progress: Option.some(progress),
        cause: new Error("403"),
      }),
      ExecutorOperationError.make({
        operation: "preflight",
        message: "The connection closed",
        progress: Option.some(progress),
        cause: new Error("closed"),
      }),
    ]) {
      const record = recordPreflight(before, [openCodeGpt, claude, go], at(9), Result.fail(error));
      assert.deepStrictEqual(summary(record), {
        prerequisites: "Failed 2026-10-20T09:00:00.000Z",
        harnesses: [
          "claude Passed 2026-10-20T09:00:00.000Z",
          "opencode Passed 2026-10-20T09:00:00.000Z",
        ],
      });
      assert.sameMembers(
        [...lists(record)],
        [
          "claude anthropic: sonnet",
          "opencode openai: gpt-test",
          "opencode opencode-go: opencode-go/glm-5.3",
        ],
      );
    }
  });
});
