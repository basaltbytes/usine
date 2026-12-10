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
  type OperationCallRefused,
  PluginOperations,
} from "../../src/plugins/operations/operations.ts";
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
const coreRecheck = OperationName.make("usine.recheck_access");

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
                code: "plugin.operation_invalid_parameters",
              },
            ],
            [
              "Refused an operation call",
              {
                operation: recheck,
                login: "octocat",
                token: "laptop",
                code: "plugin.operation_repository_unknown",
              },
            ],
            [
              "Refused an operation call",
              {
                operation: "tool.missing",
                login: "octocat",
                token: "laptop",
                code: "plugin.operation_unknown",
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

  it.effect("refuses parameters that don't decode and a repository that isn't registered", () =>
    withTool((calls) =>
      Effect.gen(function* () {
        const operations = yield* PluginOperations;
        const invalid = yield* Effect.flip(
          operations.call(recheck, { scope: "org" }, Option.some(repository), caller),
        );
        const unregistered = yield* Effect.flip(
          operations.call(recheck, { scope: "token" }, Option.none(), caller),
        );
        const unknown = yield* Effect.flip(
          operations.call(OperationName.make("tool.missing"), {}, Option.none(), caller),
        );
        assert.deepStrictEqual(
          [invalid, unregistered, unknown].map((error) =>
            error._tag === "OperationCallRefused" ? error.code : error._tag,
          ),
          [
            "plugin.operation_invalid_parameters",
            "plugin.operation_repository_unknown",
            "plugin.operation_unknown",
          ],
        );
        const received = yield* Ref.get(calls);
        assert.deepStrictEqual(received, []);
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
                    Effect.as({ code: MessageCode.make("usine.access_rechecked"), data: {} }),
                  ),
              },
            ],
          ]),
          [
            entry(coreRecheck, "Check the GitHub access again", NoData),
            entry("usine.access_rechecked", "usine checked the GitHub access again.", NoData),
          ],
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
        assert.strictEqual(answer.message, "usine checked the GitHub access again.");
        const count = yield* Ref.get(ran);
        assert.strictEqual(count, 1);
        const outside = yield* Effect.flip(
          operations.register("usine", [descriptor(recheck)], new Map(), []),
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
                    Effect.as({ code: MessageCode.make("usine.retried"), data: {} }),
                  ),
              },
            ],
          ]),
          [entry(retry, "Retry", NoData), entry("usine.retried", "usine retried.", NoData)],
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
