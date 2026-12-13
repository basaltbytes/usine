import { assert, describe, it } from "@effect/vitest";
import {
  type AccessScope,
  GitHubUserId,
  InstanceScope,
  PermissionGrant,
  ProjectScope,
  RequestPermissions,
  type ProjectRole,
  RoleBinding,
} from "@usine/core/access";
import { ConfigurationEntityId, ConfigurationRevisionNumber } from "@usine/config/configuration";
import { callCeiling, OperationName } from "@usine/core/permission-request";
import { LoopName } from "@usine/core/loop";
import { ProjectId } from "@usine/core/project";
import {
  type ConfigurationEditor,
  type ConfigurationOperation,
  type ConfigurationRequest,
  isConfigurationOperation,
} from "@usine/orchestrator/operator";
import {
  type CallRequest,
  callParameters,
  decodeCallRequest,
  type RawWriteRequest,
} from "@usine/orchestrator/operator/http";
import { ConfigurationEntityRequest, ConfigurationWrite } from "@usine/api/configuration";
import { Effect, Exit, Option, Result, Schema } from "effect";
import { agentText, harness, loopText } from "./support.ts";

const project = ProjectScope.make({ project: ProjectId.make("acme-project") });
const other = ProjectScope.make({ project: ProjectId.make("acme-other") });
const instance = InstanceScope.make();
const grant = (permission: PermissionGrant["permission"], scope: AccessScope) =>
  PermissionGrant.make({ permission, scope });
const member = (role: ProjectRole, scope: AccessScope) =>
  RoleBinding.make({ name: role, member: GitHubUserId.make(1), role, scope }).permissions;

/**
 * A configuration write's tool arguments with a target in project `acme-project` or on the
 * instance, and what a request of it states: its target, scope, and permission, and the arguments
 * that the resolution changes; or the refusal that a turn reads. `call` runs the write with the
 * stored revision that it expects, and `elsewhere` is access that the write refuses.
 */
interface Sample {
  readonly raw: RawWriteRequest;
  readonly stated:
    | {
        readonly target: string;
        readonly scope: AccessScope;
        readonly permission: "maintain" | "admin";
        readonly parameters: Readonly<Record<string, string>>;
      }
    | { readonly refusal: string };
  readonly call: Option.Option<
    (
      editor: ConfigurationEditor["Service"],
      expected: ConfigurationRevisionNumber,
    ) => Effect.Effect<unknown, { readonly _tag: string }>
  >;
  readonly elsewhere: ReadonlyArray<PermissionGrant>;
}

const entity = (kind: string, identifier: string) =>
  ConfigurationEntityRequest.make({ kind, identifier: ConfigurationEntityId.make(identifier) });
const draft = { name: LoopName.make("acme-project/implement"), text: loopText };
const loopWrite = (identifier: string): Sample => ({
  raw: { params: { kind: "loop", identifier }, body: { expected: 1, text: loopText } },
  stated: {
    target: "loop acme-project/implement",
    scope: project,
    permission: "maintain",
    parameters: { identifier: "acme-project/implement" },
  },
  call: Option.some((editor, expected) =>
    editor.replace(entity("loop", identifier), {
      expected,
      text: loopText.replace("Implement.", "Implement carefully."),
    }),
  ),
  elsewhere: callCeiling({
    operation: OperationName.make("replaceConfigurationEntity"),
    permission: "maintain",
    scope: other,
  }),
});
const maintainerOf = (scope: AccessScope) =>
  callCeiling({ operation: OperationName.make("checkLoop"), permission: "maintain", scope });

/** The samples of each configuration write. */
type Samples = { readonly [K in ConfigurationOperation]: ReadonlyArray<Sample> };

const samples: Samples = {
  checkLoop: [
    {
      raw: { params: {}, body: draft },
      stated: {
        target: "loop acme-project/implement",
        scope: project,
        permission: "maintain",
        parameters: {},
      },
      call: Option.some((editor) => editor.checkLoop(draft)),
      elsewhere: maintainerOf(other),
    },
  ],
  draftConfigurationEntity: [
    {
      raw: { params: { kind: "loop", identifier: "implement" }, body: { text: loopText } },
      stated: {
        target: "loop acme-project/implement",
        scope: project,
        permission: "maintain",
        parameters: { identifier: "acme-project/implement" },
      },
      call: Option.some((editor) => editor.draft(entity("loop", "implement"), { text: loopText })),
      elsewhere: callCeiling({
        operation: OperationName.make("draftConfigurationEntity"),
        permission: "maintain",
        scope: other,
      }),
    },
  ],
  replaceConfigurationEntity: [
    loopWrite("implement"),
    loopWrite("acme-project/implement"),
    {
      raw: {
        params: { kind: "project", identifier: "acme-project" },
        body: { expected: 1, value: { id: "acme-project", name: "Renamed" } },
      },
      stated: {
        target: "project acme-project",
        scope: project,
        permission: "admin",
        parameters: { identifier: "acme-project" },
      },
      call: Option.some((editor, expected) =>
        editor.replace(entity("project", "acme-project"), {
          expected,
          value: { id: "acme-project", name: "Renamed", repositories: ["acme/project"] },
        }),
      ),
      elsewhere: maintainerOf(project),
    },
    {
      raw: {
        params: { kind: "label", identifier: "acme-project/ready" },
        body: { expected: 1, value: { name: "ready" } },
      },
      stated: {
        target: "label acme-project/ready",
        scope: project,
        permission: "maintain",
        parameters: { identifier: "acme-project/ready" },
      },
      call: Option.some((editor, expected) =>
        editor.replace(entity("label", "acme-project/ready"), {
          expected,
          value: { name: "ready", color: "A2EEEF" },
        }),
      ),
      elsewhere: maintainerOf(other),
    },
    {
      raw: {
        params: { kind: "agent", identifier: "developer" },
        body: { expected: 1, text: agentText },
      },
      stated: {
        target: "agent developer",
        scope: instance,
        permission: "admin",
        parameters: { identifier: "developer" },
      },
      call: Option.some((editor, expected) =>
        editor.replace(entity("agent", "developer"), {
          expected,
          text: agentText.replace("Implement.", "Implement carefully."),
        }),
      ),
      elsewhere: maintainerOf(project),
    },
    {
      raw: {
        params: { kind: "binding", identifier: "escalate" },
        body: {
          expected: 1,
          value: { name: "escalate", member: 1, role: "admin", scope: { _tag: "Instance" } },
        },
      },
      stated: {
        refusal:
          "Role bindings are member access, which a supervisor turn can't request. A member changes them in a project's Settings > Access, or in Instance > Settings > Access for the admin role.",
      },
      call: Option.none(),
      elsewhere: [],
    },
  ],
  deleteConfigurationEntity: [
    {
      raw: { params: { kind: "loop", identifier: "implement" }, body: { expected: 1 } },
      stated: {
        target: "loop acme-project/implement",
        scope: project,
        permission: "maintain",
        parameters: { identifier: "acme-project/implement" },
      },
      call: Option.some((editor, expected) =>
        editor.remove(entity("loop", "implement"), ConfigurationWrite.make({ expected })),
      ),
      elsewhere: maintainerOf(other),
    },
  ],
  revertConfigurationRevision: [
    {
      raw: { params: { number: "1" }, body: { expected: 1 } },
      stated: {
        refusal:
          "A revert can change any configuration entity, role bindings included, which a supervisor turn can't request. A member reverts a revision in Settings > History, of a project or of the instance.",
      },
      call: Option.none(),
      elsewhere: [],
    },
  ],
};

/** Whether a caller with `grants` passes the access check of `call`. */
const accessCheck = (
  call: Effect.Effect<unknown, { readonly _tag: string }>,
  grants: ReadonlyArray<PermissionGrant>,
) =>
  call.pipe(
    Effect.provideService(RequestPermissions, grants),
    Effect.exit,
    Effect.map((exit) =>
      Option.exists(Exit.findErrorOption(exit), ({ _tag }) => _tag === "AccessDenied")
        ? "AccessDenied"
        : "Passed",
    ),
  );

/**
 * Checks that a request of the sample states its target, scope, and permission, also for a caller
 * who can only read that scope, or its refusal; that this access passes the write's check, and
 * neither read access on the scope nor the sample's other access does; and that a caller who can't
 * read a project's scope can't resolve the target.
 */
const verify = (operation: ConfigurationOperation, sample: Sample) =>
  Effect.gen(function* () {
    const { editor } = yield* harness();
    const request: CallRequest = yield* decodeCallRequest(operation, sample.raw);
    const resolve = (grants: ReadonlyArray<PermissionGrant>) =>
      editor
        .resolveWrite(request)
        .pipe(Effect.provideService(RequestPermissions, grants), Effect.result);
    const resolved = yield* resolve([grant("admin", instance)]);
    if ("refusal" in sample.stated) {
      assert.deepStrictEqual(
        Result.isFailure(resolved) ? [resolved.failure._tag, resolved.failure.message] : [],
        ["CallRefusedError", sample.stated.refusal],
        operation,
      );
      return;
    }
    const { target, scope, permission, parameters } = sample.stated;
    const stated = (resolution: typeof resolved) =>
      Result.match(resolution, {
        onSuccess: (found) => [found.target, found.scope, found.permission],
        onFailure: ({ message }) => [message],
      });
    assert.deepStrictEqual(stated(resolved), [target, scope, permission], operation);
    if (Result.isSuccess(resolved))
      assert.deepStrictEqual(callParameters(resolved.success.request), parameters, operation);
    const reader = yield* resolve([grant("read", scope)]);
    assert.deepStrictEqual(
      stated(reader),
      [target, scope, permission],
      `${operation} for a caller who can read only its scope`,
    );
    if (scope._tag === "Project") {
      const unreadable = yield* resolve([grant("read", other)]);
      assert.strictEqual(
        Result.isFailure(unreadable) ? unreadable.failure._tag : "Success",
        "CallTargetNotFoundError",
        `${operation} for a caller who can't read its scope`,
      );
    }
    if (Option.isNone(sample.call)) return;
    const head = yield* editor.head;
    const refused = yield* accessCheck(sample.call.value(editor, head), sample.elsewhere);
    assert.strictEqual(refused, "AccessDenied", `${operation} with other access`);
    const readOnly = yield* accessCheck(sample.call.value(editor, head), [grant("read", scope)]);
    assert.strictEqual(readOnly, "AccessDenied", `${operation} with read access only`);
    const allowed = yield* accessCheck(
      sample.call.value(editor, head),
      callCeiling({ operation: OperationName.make(operation), permission, scope }),
    );
    assert.strictEqual(allowed, "Passed", `${operation} with the access that its request states`);
  }).pipe(Effect.scoped);

describe("configuration write access", () => {
  // One test for each sample: each builds its own configuration API.
  for (const operation of Object.keys(samples).filter(isConfigurationOperation))
    for (const [index, sample] of samples[operation].entries())
      it.effect(
        `states the target of ${operation}, and allows it with that access only (sample ${index + 1})`,
        () => verify(operation, sample),
      );

  it.effect("lets a project maintainer allow only lane edits in form JSON and YAML", () =>
    Effect.gen(function* () {
      const { editor } = yield* harness();
      const key = entity("project", "acme-project");
      const stored = yield* editor.entity(key);
      const value = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(stored.value);
      const lanes = [{ name: "Ready", sources: [{ label: "ready" }] }];
      const changed = { ...value, lanes };
      const resolve = (body: Schema.JsonObject) =>
        decodeCallRequest("replaceConfigurationEntity", {
          params: { kind: key.kind, identifier: key.identifier },
          body: { expected: stored.number, ...body },
        }).pipe(
          Effect.flatMap((request) => editor.resolveWrite(request)),
          Effect.provideService(RequestPermissions, member("maintainer", project)),
        );
      const form = yield* resolve({ value: changed });
      const yaml = yield* editor.draft(key, { value: changed });
      const text = yield* resolve({ text: yaml.text });
      const rename = yield* resolve({ value: { ...changed, name: "Renamed" } });
      assert.deepStrictEqual(
        [form.permission, text.permission, rename.permission],
        ["maintain", "maintain", "admin"],
      );
      const create = yield* decodeCallRequest("replaceConfigurationEntity", {
        params: { kind: "project", identifier: "acme-new" },
        body: { expected: stored.number, value: { ...changed, id: "acme-new" } },
      }).pipe(
        Effect.flatMap((request) => editor.resolveWrite(request)),
        Effect.provideService(RequestPermissions, [grant("admin", instance)]),
      );
      assert.strictEqual(create.permission, "admin", "creating a project requires admin");
      const saved = yield* editor.replace(key, { expected: stored.number, value: changed }).pipe(
        Effect.provideService(
          RequestPermissions,
          callCeiling({
            operation: OperationName.make("replaceConfigurationEntity"),
            permission: form.permission,
            scope: form.scope,
          }),
        ),
      );
      assert.strictEqual(saved.number, stored.number + 1);
    }).pipe(Effect.scoped),
  );

  it.effect("allows a revert of a loop change only for a maintainer of its project", () =>
    Effect.gen(function* () {
      const { editor } = yield* harness();
      const changed = yield* editor.replace(entity("loop", "acme-project/implement"), {
        expected: ConfigurationRevisionNumber.make(1),
        text: loopText.replace("Implement.", "Implement carefully."),
      });
      const revert = editor.revert(
        changed.number,
        ConfigurationWrite.make({ expected: changed.number }),
      );
      // The refused reverts commit nothing, so the allowed one runs last on the same revision.
      const viewer = yield* accessCheck(revert, member("viewer", project));
      const otherMaintainer = yield* accessCheck(revert, member("maintainer", other));
      const maintainer = yield* accessCheck(revert, member("maintainer", project));
      assert.deepStrictEqual(
        { viewer, otherMaintainer, maintainer },
        { viewer: "AccessDenied", otherMaintainer: "AccessDenied", maintainer: "Passed" },
      );
    }).pipe(Effect.scoped),
  );

  it.effect("names an ambiguous short loop name only to a caller who can read each loop", () =>
    Effect.gen(function* () {
      const { editor, request } = yield* harness();
      const created = yield* request("PUT", "/entities/loop/acme-other%2Fimplement", {
        expected: 1,
        text: loopText,
      });
      assert.strictEqual(created.status, 200);
      const refusal = (request: ConfigurationRequest, grants: ReadonlyArray<PermissionGrant>) =>
        editor.resolveWrite(request).pipe(
          Effect.provideService(RequestPermissions, grants),
          Effect.flip,
          Effect.map(({ message }) => message),
        );
      const both = [grant("read", project), grant("read", other)];
      const one = [grant("read", project)];
      // `implement` is a loop in both projects; `review` is new, and either project can have it.
      const requests: ReadonlyArray<readonly [string, ConfigurationRequest]> = [
        [
          "implement",
          { operation: "deleteConfigurationEntity", input: entity("loop", "implement") },
        ],
        [
          "review",
          yield* decodeCallRequest("replaceConfigurationEntity", {
            params: { kind: "loop", identifier: "review" },
            body: { expected: 1, text: loopText },
          }),
        ],
        ["implement", { operation: "checkLoop", input: LoopName.make("implement") }],
      ];
      for (const [name, call] of requests) {
        const readable = yield* refusal(call, both);
        const unreadable = yield* refusal(call, one);
        assert.strictEqual(
          readable,
          `Loop ${name} is ambiguous. Use project/loop.`,
          `${call.operation} of ${name} for a caller who can read both projects`,
        );
        assert.strictEqual(
          unreadable,
          "The loop of the call was not found.",
          `${call.operation} of ${name} for a caller who can read one project`,
        );
      }
    }).pipe(Effect.scoped),
  );
});
