import { assert, describe, it } from "@effect/vitest";
import {
  administratorPermissions,
  InstanceScope,
  PermissionGrant,
  ProjectScope,
} from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { catalog } from "@usine/api/messages";
import type { Can } from "@usine/core/can";
import { type MessageEntry, renderMessageResult } from "@usine/core/message";
import { Option, Result, Schema } from "effect";
import type { Access } from "../../src/auth/authentication.ts";
import { secretHash } from "../../src/auth/crypto.ts";
import { InstanceToken, NO_EXPIRY, OperationId, TokenId, TokenName } from "../../src/auth/model.ts";
import { grantableScopes, instanceCan } from "../../src/auth/session-can.ts";
import { alice } from "./fixture.ts";

const alpha = ProjectScope.make({ project: ProjectId.make("alpha") });
const access = (fields: Partial<Access>): Access => ({
  credential: "member",
  member: Option.some(alice),
  token: Option.none(),
  csrf: "csrf",
  permissions: [],
  operations: Option.none(),
  pluginOperations: Option.none(),
  refusal: Option.none(),
  ...fields,
});
const reason = (entry: ReturnType<typeof instanceCan>["members"]) =>
  entry.allowed ? null : entry.reason.code;

describe("the session's can", () => {
  it("allows an instance admin every instance operation", () => {
    const can = instanceCan(access({ permissions: administratorPermissions }));
    assert.deepStrictEqual(can.members, { allowed: true });
    assert.deepStrictEqual(can.createEntity.repository, { allowed: true });
    assert.deepStrictEqual(can.converse, { allowed: true });
  });

  it("refuses a project maintainer the instance's members and repositories, with the permission", () => {
    const can = instanceCan(
      access({
        permissions: (["read", "operate", "maintain"] as const).map((permission) =>
          PermissionGrant.make({ permission, scope: alpha }),
        ),
      }),
    );
    assert(!can.members.allowed);
    assert.deepStrictEqual(can.members.reason.data, {
      reason: "permission",
      permission: "admin",
      operation: "authentication.members",
      scope: "instance",
      project: "",
    });
    assert.strictEqual(reason(can.createEntity.repository), "access.denied");
    assert.strictEqual(reason(can.createEntity.loop), "access.denied");
    assert.deepStrictEqual(can.tokens, { allowed: true });
  });

  it("refuses an instance maintainer a new project, which the editor saves for an admin only", () => {
    const can = instanceCan(
      access({
        permissions: (["read", "operate", "maintain"] as const).map((permission) =>
          PermissionGrant.make({ permission, scope: InstanceScope.make() }),
        ),
      }),
    );
    assert.deepStrictEqual(can.createEntity.loop, { allowed: true });
    assert(!can.createEntity.project.allowed);
    assert.include(can.createEntity.project.reason.data, {
      permission: "admin",
      scope: "instance",
    });
  });

  it("refuses an instance reader each instance operation, which needs admin", () => {
    const can = instanceCan(
      access({
        permissions: [PermissionGrant.make({ permission: "read", scope: InstanceScope.make() })],
      }),
    );
    const entries = {
      upgradeStatus: can.upgradeStatus,
      checkUpgrade: can.checkUpgrade,
      requestUpgrade: can.requestUpgrade,
      cancelUpgrade: can.cancelUpgrade,
      checkGitHubAccess: can.checkGitHubAccess,
      githubAccess: can.githubAccess,
      workers: can.workers,
      configurationRepositories: can.configurationRepositories,
    };
    for (const [operation, entry] of Object.entries(entries)) {
      assert(!entry.allowed, operation);
      assert.deepStrictEqual(
        entry.reason.data,
        {
          reason: "permission",
          permission: "admin",
          operation: `operator.${operation}`,
          scope: "instance",
          project: "",
        },
        operation,
      );
    }
  });

  it("refuses an operation that the token's ceiling leaves out", () => {
    const can = instanceCan(
      access({
        permissions: administratorPermissions,
        operations: Option.some([OperationId.make("authentication.members")]),
      }),
    );
    assert.deepStrictEqual(can.members, { allowed: true });
    assert.strictEqual(reason(can.workers), "access.denied");
  });

  it("gives an admin every grant on each project, and another member their own", () => {
    const projects = [ProjectId.make("alpha")];
    assert.lengthOf(
      grantableScopes(access({ permissions: administratorPermissions }), projects),
      4,
    );
    const own = [PermissionGrant.make({ permission: "read", scope: alpha })];
    assert.deepStrictEqual(grantableScopes(access({ permissions: own }), projects), own);
  });

  it("refuses tokens with the reasons that the core's catalog renders from their data", () => {
    const device = InstanceToken.make({
      id: TokenId.make("device"),
      memberId: alice.id,
      hash: secretHash("secret"),
      name: TokenName.make("cli"),
      scopes: [],
      kind: "device",
      createdAt: 1,
      lastUsedAt: 1,
      expiresAt: NO_EXPIRY,
    });
    const reader = [PermissionGrant.make({ permission: "read", scope: alpha })];
    const entries: ReadonlyArray<readonly [string, Can]> = [
      [
        "auth.browser_session_required",
        instanceCan(access({ permissions: reader, token: Option.some(device) })).createToken,
      ],
      [
        "auth.member_required",
        instanceCan(access({ permissions: reader, member: Option.none() })).tokens,
      ],
      [
        "access.denied",
        instanceCan(access({ permissions: reader, operations: Option.some([]) })).revokeToken,
      ],
      ["access.denied", instanceCan(access({ permissions: reader })).members],
    ];
    for (const [code, entry] of entries) {
      assert(!entry.allowed, code);
      assert.strictEqual(entry.reason.code, code);
      assert.isTrue(Object.hasOwn(catalog, code), code);
      // SAFETY: the assertion above checks that the code is in the catalog, and the test checks the
      // reason's data against the entry's schema, whatever its type.
      const messages = catalog[code as keyof typeof catalog] as MessageEntry;
      const decoded = Schema.decodeResult(messages.data)(entry.reason.data);
      assert(Result.isSuccess(decoded), code);
      assert.deepStrictEqual(
        Result.getOrUndefined(Schema.encodeResult(messages.data)(decoded.success)),
        entry.reason.data,
        code,
      );
      const rendered = renderMessageResult(messages, entry.reason.data);
      assert(Result.isSuccess(rendered), code);
      assert.strictEqual(entry.reason.message, rendered.success.message, code);
    }
  });
});
