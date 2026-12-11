import { assert, describe, it } from "@effect/vitest";
import { UsineConfig } from "@usine/config/factory";
import { LoadedInstance } from "@usine/config/instance";
import {
  AccessDenied,
  InstanceScope,
  PermissionGrant,
  ProjectScope,
  RequestPermissions,
} from "@usine/core/access";
import { MessageCode, MessageTemplate } from "@usine/core/message";
import { OperatorLogin } from "@usine/core/operator";
import { OperationName, PluginName } from "@usine/core/plugin";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { PluginFailures, SourceFailureReport } from "@usine/plugin/host";
import {
  type OperationCall,
  type OperationDescriptor,
  OperationRefusal,
  Operations,
} from "@usine/plugin/operation";
import { Sources } from "@usine/plugin/source";
import { Deferred, Effect, Fiber, Layer, Logger, Option, Ref, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { sourceFailureNeeds } from "../../src/operator/source-failures.ts";
import {
  loadedOperations,
  type OperationCallRefused,
  PluginOperations,
} from "../../src/plugins/operations/operations.ts";
import { partitionNeeds } from "../../src/operator/attention.ts";
import { personalOverview } from "../../src/operator/can.ts";
import { ReadyOverview } from "@usine/api/overview";
import { allowed } from "@usine/core/can";
import { SourceFailures } from "../../src/plugins/source/failures.ts";
import { PluginSupervisor, TriggerSources } from "../../src/plugins/supervisor.ts";
import { repository, supervisedRuntime, testPlugin, unreachableMessage } from "./support.ts";

const project = ProjectId.make("demo");
const otherProject = ProjectId.make("other");
const otherRepository = RepositoryName.make("acme/other");
const recheck = OperationName.make("tool.recheck");
const hang = OperationName.make("tool.hang");
const refuse = OperationName.make("tool.refuse");
const stray = OperationName.make("tool.stray");
const coreRecheck = OperationName.make("usine.check_github_access");

/** A catalog entry without data: an object without keys. */
const NoData = Schema.Record(Schema.String, Schema.Never);

const entry = <Data>(
  code: string,
  template: string,
  data: Schema.Codec<Data, Schema.JsonObject>,
) => ({
  code: MessageCode.make(code),
  data,
  title: Option.none(),
  template: MessageTemplate.make(template),
});

const RecheckParameters = Schema.Struct({ scope: Schema.Literals(["token", "app"]) });

const descriptor = (name: OperationName): OperationDescriptor => ({
  name,
  label: MessageCode.make("tool.recheck_label"),
  parameters: RecheckParameters,
  permission: "operate",
  scope: "repository",
  confirm: true,
});

/** An instance whose `acme/demo` belongs to the project `demo`, and `acme/other` to `other`. */
const projectInstance = Effect.map(
  Schema.decodeEffect(UsineConfig)({
    version: 2,
    repos: [{ name: repository }, { name: otherRepository }],
    projects: [
      { id: project, name: "Demo", repositories: [repository] },
      { id: otherProject, name: "Other", repositories: [otherRepository] },
    ],
  }),
  (config) =>
    LoadedInstance.make({
      config,
      agents: [],
      invalidAgents: [],
      loops: [],
      quarantinedLoops: [],
      warnings: [],
    }),
);

const grants = (permission: "read" | "operate") =>
  [PermissionGrant.make({ permission, scope: ProjectScope.make({ project }) })] as const;

const caller = { login: OperatorLogin.make("octocat"), token: Option.some("laptop") };

/**
 * A plugin with `tool.recheck`, which records each call and answers `tool.rechecked`,
 * `tool.hang`, which records each call and never answers, `tool.refuse`, which refuses with `tool.refused`, and
 * `tool.stray`, which answers a code outside its catalog. Its source reports a failure whose
 * repairs open the token's page and then offer `tool.recheck`.
 */
const toolPlugin = (
  calls: Ref.Ref<ReadonlyArray<OperationCall>>,
  reported: Deferred.Deferred<void>,
) =>
  testPlugin("tool", {
    messages: [
      unreachableMessage("tool.unreachable"),
      entry("tool.recheck_label", "Check again now", NoData),
      entry(
        "tool.rechecked",
        "Checked the {scope} again.",
        Schema.Struct({ scope: Schema.String }),
      ),
      entry("tool.refused", "The tool is {state}.", Schema.Struct({ state: Schema.String })),
    ],
    operations: [descriptor(recheck), descriptor(hang), descriptor(refuse), descriptor(stray)],
    layer: Layer.effect(
      Sources,
      Effect.gen(function* () {
        const failures = yield* PluginFailures;
        yield* failures.replace([
          SourceFailureReport.make({
            key: "token",
            code: "tool.unreachable",
            data: { host: "tool.example", attempts: 1 },
            severity: "error",
            repository: Option.some(repository),
            loop: Option.none(),
            repairs: [
              {
                _tag: "Open",
                label: "Open the token page",
                url: new URL("https://tool.example/token"),
              },
              { _tag: "Operation", operation: recheck, parameters: { scope: "token" } },
            ],
            cause: Option.none(),
          }),
        ]);
        yield* Deferred.succeed(reported, undefined);
        return { source: Option.none() };
      }),
    ).pipe(
      Layer.merge(
        Layer.succeed(Operations, {
          handlers: new Map([
            [
              recheck,
              {
                run: (call: OperationCall) =>
                  Ref.update(calls, (previous) => [...previous, call]).pipe(
                    Effect.as({
                      code: MessageCode.make("tool.rechecked"),
                      data: { scope: "token" },
                    }),
                  ),
              },
            ],
            [
              hang,
              {
                run: (call: OperationCall) =>
                  Ref.update(calls, (previous) => [...previous, call]).pipe(
                    Effect.andThen(Effect.never),
                  ),
              },
            ],
            [
              refuse,
              {
                run: () =>
                  Effect.fail(
                    OperationRefusal.make({
                      code: MessageCode.make("tool.refused"),
                      data: { state: "busy" },
                    }),
                  ),
              },
            ],
            [
              stray,
              {
                run: () => Effect.succeed({ code: MessageCode.make("tool.unknown"), data: {} }),
              },
            ],
          ]),
        }),
      ),
    ),
    streams: [],
  });

/** Runs `body` with the tool plugin started and its failure reported. */
const withTool = <A, E, R>(
  body: (calls: Ref.Ref<ReadonlyArray<OperationCall>>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<OperationCall>>([]);
    const reported = yield* Deferred.make<void>();
    const instance = yield* projectInstance;
    const { layer } = supervisedRuntime([toolPlugin(calls, reported)], instance);
    return yield* Effect.gen(function* () {
      yield* Effect.forkScoped((yield* PluginSupervisor).run);
      yield* Deferred.await(reported);
      const sources = yield* TriggerSources;
      yield* sources.attachedChanges.pipe(
        Stream.filter((attached) => attached.has(PluginName.make("tool"))),
        Stream.runHead,
      );
      return yield* body(calls);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped);

const call = (
  name: OperationName,
  permission: "read" | "operate" = "operate",
  on: RepositoryName = repository,
) =>
  PluginOperations.use((operations) =>
    operations.call(name, { scope: "token" }, Option.some(on), caller),
  ).pipe(Effect.provideService(RequestPermissions, grants(permission)));

const codeOf = (error: OperationCallRefused | AccessDenied) =>
  error._tag === "OperationCallRefused" ? error.code : error._tag;

/** The failures of the tool plugin, as key and code. */
const toolFailures = SourceFailures.use(({ current }) => current).pipe(
  Effect.map((failures) => failures.map(({ failure }) => [failure.key, failure.code])),
);

describe("PluginOperations", () => {
  it.effect("shows a failure's repairs in order, an address and then an operation", () =>
    withTool(() =>
      Effect.gen(function* () {
        const failures = yield* SourceFailures.use(({ current }) => current);
        const [need, ...others] = sourceFailureNeeds(failures);
        assert.deepStrictEqual(others, []);
        assert.deepStrictEqual(
          need?.failure.repairs.map((repair) =>
            repair._tag === "Open" ? ["Open", repair.url.href] : ["Operation", repair.operation],
          ),
          [
            ["Open", "https://tool.example/token"],
            ["Operation", "tool.recheck"],
          ],
        );
      }),
    ),
  );

  it.effect(
    "draws an operation repair as the operation's button, with its can for each reader",
    () =>
      withTool(() =>
        Effect.gen(function* () {
          const operations = yield* PluginOperations;
          const failures = yield* SourceFailures.use(({ current }) => current);
          const { needsYou } = partitionNeeds(
            sourceFailureNeeds(failures),
            [],
            [],
            loadedOperations(Option.some(operations)),
          );
          const overview = ReadyOverview.make({
            projects: [],
            loops: [],
            needsYou,
            dismissedNeeds: [],
            webPages: "all",
          });
          const instance = yield* projectInstance;
          const actionsFor = (
            granted: ReadonlyArray<PermissionGrant>,
            lists: (operation: OperationName) => boolean = () => true,
          ) => {
            const personal = personalOverview(
              {
                grants: granted,
                admits: () => true,
                lists,
                member: true,
                instance,
                pluginOperations: loadedOperations(Option.some(operations)),
              },
              overview,
            );
            return personal.needsYou.flatMap(({ notice }) => notice.actions);
          };
          const [open, operation, ...others] = actionsFor(grants("operate"));
          assert.deepStrictEqual(others, []);
          assert.strictEqual(open?._tag, "Open");
          assert(operation?._tag === "Operation");
          assert.deepStrictEqual(
            [
              operation.label,
              operation.operation,
              operation.parameters,
              operation.repository,
              operation.confirm,
              operation.can,
            ],
            [
              "Check again now",
              recheck,
              { scope: "token" },
              Option.some(repository),
              true,
              allowed,
            ],
          );
          const [, readOnly] = actionsFor(grants("read"));
          assert(readOnly?._tag === "Operation" && !readOnly.can.allowed);
          assert.strictEqual(readOnly.can.reason.data.reason, "permission");
          const [, unlisted] = actionsFor(grants("operate"), () => false);
          assert(unlisted?._tag === "Operation" && !unlisted.can.allowed);
          assert.strictEqual(unlisted.can.reason.data.reason, "token_ceiling");
        }),
      ),
  );

  it.effect("runs a handler with the decoded parameters for a caller with the right", () =>
    withTool((calls) =>
      Effect.gen(function* () {
        const answer = yield* call(recheck);
        assert.deepStrictEqual(answer, {
          operation: recheck,
          code: MessageCode.make("tool.rechecked"),
          data: { scope: "token" },
          message: "Checked the token again.",
        });
        const [received, ...others] = yield* Ref.get(calls);
        assert.deepStrictEqual(others, []);
        assert.deepStrictEqual(received, {
          operation: recheck,
          parameters: { scope: "token" },
          repository: Option.some(repository),
          caller,
        });
      }),
    ),
  );

  it.effect("refuses a caller with read only before the handler runs", () =>
    withTool((calls) =>
      Effect.gen(function* () {
        const refused = yield* Effect.flip(call(recheck, "read"));
        assert.strictEqual(refused._tag, "AccessDenied");
        const received = yield* Ref.get(calls);
        assert.deepStrictEqual(received, []);
      }),
    ),
  );

  it.effect("checks the right on the project of the repository that the call names", () =>
    withTool((calls) =>
      Effect.gen(function* () {
        const refused = yield* Effect.flip(call(recheck, "operate", otherRepository));
        assert.strictEqual(refused._tag, "AccessDenied");
        const received = yield* Ref.get(calls);
        assert.deepStrictEqual(received, []);
        yield* call(recheck, "operate", RepositoryName.make("ACME/Demo"));
        const named = yield* Ref.get(calls);
        assert.deepStrictEqual(
          named.map(({ repository: called }) => called),
          [Option.some(repository)],
        );
      }),
    ),
  );

  it.effect("passes a handler's refusal to the caller with the plugin's code and sentence", () =>
    withTool(() =>
      Effect.gen(function* () {
        const refused = yield* Effect.flip(call(refuse));
        assert.deepStrictEqual(
          refused._tag === "OperationCallRefused"
            ? [refused.operation, refused.code, refused.data, refused.message]
            : refused._tag,
          [refuse, "tool.refused", { state: "busy" }, "The tool is busy."],
        );
        const failures = yield* toolFailures;
        assert.deepStrictEqual(failures, [["token", "tool.unreachable"]]);
      }),
    ),
  );

  it.effect("refuses an answer outside the plugin's catalog, as a failure of its plugin", () =>
    withTool(() =>
      Effect.gen(function* () {
        const refused = yield* Effect.flip(call(stray));
        assert.strictEqual(codeOf(refused), "plugin.operation_failed");
        const failures = yield* toolFailures;
        assert.deepStrictEqual(failures, [
          ["token", "tool.unreachable"],
          ["supervisor:operation:tool.stray", "usine.plugin_handler_failed"],
        ]);
      }),
    ),
  );

  it.effect("logs each call with its caller and the code of its answer or refusal", () =>
    withTool((received) =>
      Effect.gen(function* () {
        const lines: Array<ReadonlyArray<unknown>> = [];
        const logger = Logger.make<unknown, void>(({ message }) => {
          lines.push(Array.isArray(message) ? message : [message]);
        });
        const operations = yield* PluginOperations;
        yield* Effect.forEach(
          [
            call(recheck),
            call(recheck, "read"),
            call(refuse),
            call(stray),
            operations.call(recheck, { scope: "org" }, Option.some(repository), caller),
            operations.call(recheck, { scope: "token" }, Option.none(), caller),
            operations.call(OperationName.make("tool.missing"), {}, Option.none(), caller),
          ],
          (effect) =>
            effect.pipe(
              Effect.provideService(RequestPermissions, grants("operate")),
              Effect.ignore,
            ),
          { discard: true },
        ).pipe(Effect.withLogger(logger));
        const pending = yield* call(hang).pipe(Effect.withLogger(logger), Effect.forkChild);
        yield* Ref.get(received).pipe(
          Effect.tap(() => Effect.yieldNow),
          Effect.repeat({ until: (made) => made.some(({ operation }) => operation === hang) }),
        );
        yield* Fiber.interrupt(pending);
        const calls = lines.filter(
          ([message]) =>
            message === "Ran an operation" ||
            message === "Refused an operation call" ||
            message === "An operation call ended without an answer",
        );
        assert.deepStrictEqual(
          calls.map(([message, fields]) => [message, fields]),
          [
            [
              "Ran an operation",
              { operation: recheck, login: "octocat", token: "laptop", code: "tool.rechecked" },
            ],
            [
              "Refused an operation call",
              {
                operation: recheck,
                login: "octocat",
                token: "laptop",
                code: "AccessDenied",
                permission: "operate",
              },
            ],
            [
              "Refused an operation call",
              { operation: refuse, login: "octocat", token: "laptop", code: "tool.refused" },
            ],
            [
              "Refused an operation call",
              {
                operation: stray,
                login: "octocat",
                token: "laptop",
                code: "plugin.operation_failed",
              },
            ],
            [
              "Refused an operation call",
              {
                operation: recheck,
                login: "octocat",
                token: "laptop",
                code: "operation.parameters_invalid",
              },
            ],
            [
              "Refused an operation call",
              {
                operation: recheck,
                login: "octocat",
                token: "laptop",
                code: "operation.parameters_invalid",
              },
            ],
            [
              "Refused an operation call",
              {
                operation: "tool.missing",
                login: "octocat",
                token: "laptop",
                code: "operation.unknown",
              },
            ],
            [
              "An operation call ended without an answer",
              {
                operation: hang,
                login: "octocat",
                token: "laptop",
                reason: "it was interrupted",
              },
            ],
          ],
        );
      }),
    ),
  );

  it.effect(
    "refuses parameters that don't decode, a missing or unregistered repository, and an unknown name",
    () =>
      withTool((calls) =>
        Effect.gen(function* () {
          const operations = yield* PluginOperations;
          const refusals = yield* Effect.forEach(
            [
              operations.call(recheck, { scope: "org" }, Option.some(repository), caller),
              operations.call(recheck, { scope: "token" }, Option.none(), caller),
              operations.call(recheck, { scope: "token" }, Option.some(otherRepository), caller),
              operations.call(
                recheck,
                { scope: "token" },
                Option.some(RepositoryName.make("acme/unknown")),
                caller,
              ),
              operations.call(OperationName.make("tool.missing"), {}, Option.none(), caller),
            ],
            (effect) =>
              Effect.flip(effect).pipe(
                Effect.provideService(RequestPermissions, grants("operate")),
              ),
          );
          const [undecoded, ...others] = refusals;
          assert(undecoded?._tag === "OperationCallRefused");
          assert.strictEqual(undecoded.code, "operation.parameters_invalid");
          assert.match(undecoded.message, /^The parameters of tool\.recheck aren't valid: /u);
          assert.deepStrictEqual(
            others.map((error): string | readonly [string, Schema.JsonObject] =>
              error._tag === "OperationCallRefused" ? [error.code, error.data] : error._tag,
            ),
            [
              [
                "operation.parameters_invalid",
                {
                  operation: recheck,
                  issues: "it runs on a repository, and the call names none",
                },
              ],
              // A registered repository of another project: the right check refuses it.
              "AccessDenied",
              [
                "operation.parameters_invalid",
                { operation: recheck, issues: "acme/unknown isn't a registered repository" },
              ],
              ["operation.unknown", { operation: "tool.missing" }],
            ],
          );
          const received = yield* Ref.get(calls);
          assert.deepStrictEqual(received, []);
        }),
      ),
  );

  it.effect(
    "runs one call of an operation with the same parameters at a time, and refuses the other",
    () =>
      withTool((calls) =>
        Effect.gen(function* () {
          const first = yield* call(hang).pipe(Effect.forkChild);
          yield* Ref.get(calls).pipe(
            Effect.tap(() => Effect.yieldNow),
            Effect.repeat({ until: (made) => made.length === 1 }),
          );
          const second = yield* Effect.flip(call(hang));
          assert.strictEqual(codeOf(second), "operation.in_progress");
          // Another repository is another call, which runs beside the first.
          const beside = yield* call(hang, "operate", RepositoryName.make("ACME/demo")).pipe(
            Effect.flip,
            Effect.timeoutOption("10 millis"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("10 millis");
          const besideCode = yield* Fiber.join(beside);
          assert.deepStrictEqual(
            Option.map(besideCode, codeOf),
            Option.some("operation.in_progress"),
            "the canonical name of the same repository is the same call",
          );
          assert.strictEqual((yield* Ref.get(calls)).length, 1);
          yield* Fiber.interrupt(first);
          const again = yield* call(hang).pipe(Effect.forkChild);
          yield* Ref.get(calls).pipe(
            Effect.tap(() => Effect.yieldNow),
            Effect.repeat({ until: (made) => made.length === 2 }),
          );
          yield* Fiber.interrupt(again);
        }),
      ),
  );

  it.effect(
    "refuses a handler that never answers within 30 seconds, as a failure of its plugin",
    () =>
      withTool(() =>
        Effect.gen(function* () {
          const pending = yield* call(hang).pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("30 seconds");
          const refused = yield* Fiber.join(pending);
          assert.strictEqual(
            refused._tag === "OperationCallRefused" ? refused.code : refused._tag,
            "plugin.operation_failed",
          );
          const failures = yield* SourceFailures.use(({ current }) => current);
          assert.deepStrictEqual(
            failures.map(({ failure }) => [failure.key, failure.code]),
            [
              ["token", "tool.unreachable"],
              ["supervisor:operation:tool.hang", "usine.plugin_handler_failed"],
            ],
          );
        }),
      ),
  );

  it.effect(
    "runs calls with other parameters or on another repository beside each other, and refuses the same parameters in another key order",
    () =>
      withTool((calls) =>
        Effect.gen(function* () {
          const operations = yield* PluginOperations;
          const gate = yield* Deferred.make<void>();
          const started = yield* Ref.make<ReadonlyArray<unknown>>([]);
          yield* operations.register(
            "usine",
            [
              {
                ...descriptor(coreRecheck),
                label: MessageCode.make(coreRecheck),
                parameters: Schema.Struct({ scope: Schema.String, note: Schema.String }),
                scope: "instance",
              },
            ],
            new Map([
              [
                coreRecheck,
                {
                  authorize: Option.none(),
                  run: ({ parameters }: OperationCall) =>
                    Ref.update(started, (previous) => [...previous, parameters]).pipe(
                      Effect.andThen(Deferred.await(gate)),
                      Effect.as({
                        code: MessageCode.make("operation.completed"),
                        data: { operation: coreRecheck, label: "Check GitHub access again" },
                      }),
                    ),
                },
              ],
            ]),
          );
          const instanceOperate = [
            PermissionGrant.make({ permission: "operate", scope: InstanceScope.make() }),
          ];
          const callCore = (parameters: Schema.JsonObject) =>
            operations
              .call(coreRecheck, parameters, Option.none(), caller)
              .pipe(Effect.provideService(RequestPermissions, instanceOperate));
          const startedCount = (count: number) =>
            Ref.get(started).pipe(
              Effect.tap(() => Effect.yieldNow),
              Effect.repeat({ until: (made) => made.length === count }),
            );
          const first = yield* callCore({ scope: "app", note: "x" }).pipe(Effect.forkChild);
          yield* startedCount(1);
          // The same parameters in another key order are the same call.
          const reordered = yield* Effect.flip(callCore({ note: "x", scope: "app" }));
          assert.strictEqual(codeOf(reordered), "operation.in_progress");
          // Other parameters are another call, which runs beside the first.
          const other = yield* callCore({ scope: "token", note: "x" }).pipe(Effect.forkChild);
          yield* startedCount(2);
          yield* Deferred.succeed(gate, undefined);
          const answers = yield* Fiber.joinAll([first, other]);
          assert.deepStrictEqual(
            answers.map(({ message }) => message),
            ["Done: Check GitHub access again.", "Done: Check GitHub access again."],
          );

          // Another repository is another call of the plugin's operation too.
          const both = [
            PermissionGrant.make({ permission: "operate", scope: ProjectScope.make({ project }) }),
            PermissionGrant.make({
              permission: "operate",
              scope: ProjectScope.make({ project: otherProject }),
            }),
          ];
          const onDemo = yield* call(hang).pipe(Effect.forkChild);
          yield* Ref.get(calls).pipe(
            Effect.tap(() => Effect.yieldNow),
            Effect.repeat({ until: (made) => made.length === 1 }),
          );
          const onOther = yield* PluginOperations.use((plugins) =>
            plugins.call(hang, { scope: "token" }, Option.some(otherRepository), caller),
          ).pipe(Effect.provideService(RequestPermissions, both), Effect.forkChild);
          yield* Ref.get(calls).pipe(
            Effect.tap(() => Effect.yieldNow),
            Effect.repeat({ until: (made) => made.length === 2 }),
          );
          const received = yield* Ref.get(calls);
          assert.deepStrictEqual(
            received.map(({ repository: named }) => Option.getOrNull(named)),
            [repository, otherRepository],
          );
          yield* Fiber.interruptAll([onDemo, onOther]);
        }),
      ),
  );

  it.effect("doesn't bound the core's operations by the plugins' 30 seconds", () =>
    withTool(() =>
      Effect.gen(function* () {
        const operations = yield* PluginOperations;
        yield* operations.register(
          "usine",
          [{ ...descriptor(coreRecheck), label: MessageCode.make(coreRecheck), scope: "instance" }],
          new Map([
            [
              coreRecheck,
              {
                authorize: Option.none(),
                run: () =>
                  Effect.sleep("2 minutes").pipe(
                    Effect.as({
                      code: MessageCode.make("operation.completed"),
                      data: { operation: coreRecheck, label: "Check GitHub access again" },
                    }),
                  ),
              },
            ],
          ]),
        );
        const pending = yield* operations
          .call(coreRecheck, { scope: "app" }, Option.none(), caller)
          .pipe(
            Effect.provideService(RequestPermissions, [
              PermissionGrant.make({ permission: "operate", scope: InstanceScope.make() }),
            ]),
            Effect.forkChild,
          );
        yield* TestClock.adjust("2 minutes");
        const answer = yield* Fiber.join(pending);
        assert.strictEqual(answer.message, "Done: Check GitHub access again.");
      }),
    ),
  );

  it.effect("refuses an operation of a plugin that isn't running", () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make<ReadonlyArray<OperationCall>>([]);
      const reported = yield* Deferred.make<void>();
      const instance = yield* projectInstance;
      const { layer } = supervisedRuntime([toolPlugin(calls, reported)], instance);
      // The supervisor doesn't run, so no plugin is running.
      const refused = yield* Effect.flip(call(recheck)).pipe(Effect.provide(layer));
      assert.strictEqual(
        refused._tag === "OperationCallRefused" ? refused.code : refused._tag,
        "plugin.not_running",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("calls the core's operation through the same right check, and lists both", () =>
    withTool(() =>
      Effect.gen(function* () {
        const operations = yield* PluginOperations;
        const ran = yield* Ref.make(0);
        yield* operations.register(
          "usine",
          [{ ...descriptor(coreRecheck), label: MessageCode.make(coreRecheck), scope: "instance" }],
          new Map([
            [
              coreRecheck,
              {
                authorize: Option.none(),
                run: () =>
                  Ref.update(ran, (count) => count + 1).pipe(
                    Effect.as({
                      code: MessageCode.make("operation.completed"),
                      data: { operation: coreRecheck, label: "Check GitHub access again" },
                    }),
                  ),
              },
            ],
          ]),
        );
        const listed = yield* operations.descriptors;
        assert.deepStrictEqual(
          listed.map(({ name }) => name),
          [recheck, hang, refuse, stray, coreRecheck],
        );
        const denied = yield* Effect.flip(
          operations.call(coreRecheck, { scope: "app" }, Option.none(), caller),
        ).pipe(Effect.provideService(RequestPermissions, grants("operate")));
        assert.strictEqual(denied._tag, "AccessDenied");
        const answer = yield* operations
          .call(coreRecheck, { scope: "app" }, Option.none(), caller)
          .pipe(
            Effect.provideService(RequestPermissions, [
              PermissionGrant.make({ permission: "operate", scope: InstanceScope.make() }),
            ]),
          );
        assert.strictEqual(answer.message, "Done: Check GitHub access again.");
        const count = yield* Ref.get(ran);
        assert.strictEqual(count, 1);
        const outside = yield* Effect.flip(
          operations.register("usine", [descriptor(recheck)], new Map()),
        );
        assert.match(outside.message, /doesn't start with usine\./u);
      }),
    ),
  );

  it.effect("runs a core target operation only after its handler authorizes the call", () =>
    withTool(() =>
      Effect.gen(function* () {
        const operations = yield* PluginOperations;
        const retry = OperationName.make("usine.retry");
        const ran = yield* Ref.make(0);
        yield* operations.register(
          "usine",
          [{ ...descriptor(retry), label: MessageCode.make(retry), scope: "target" }],
          new Map([
            [
              retry,
              {
                authorize: Option.some(() =>
                  Effect.fail(AccessDenied.make({ permission: "operate" })),
                ),
                run: () =>
                  Ref.update(ran, (count) => count + 1).pipe(
                    Effect.as({
                      code: MessageCode.make("operation.completed"),
                      data: { operation: retry, label: "Retry" },
                    }),
                  ),
              },
            ],
          ]),
        );
        const denied = yield* Effect.flip(
          operations.call(retry, { scope: "app" }, Option.none(), caller),
        ).pipe(
          Effect.provideService(RequestPermissions, [
            PermissionGrant.make({ permission: "operate", scope: InstanceScope.make() }),
          ]),
        );
        assert.strictEqual(denied._tag, "AccessDenied");
        const count = yield* Ref.get(ran);
        assert.strictEqual(count, 0);
      }),
    ),
  );
});
