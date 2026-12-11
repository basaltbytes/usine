import { assert, describe, it } from "@effect/vitest";
import {
  administratorPermissions,
  InstanceScope,
  PermissionGrant,
  ProjectScope,
} from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { Option } from "effect";
import type { Access } from "../../src/auth/authentication.ts";
import { OperationId } from "../../src/auth/model.ts";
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
    assert.deepStrictEqual(can.members.reason.data, { needs: "admin" });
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
    assert.deepStrictEqual(can.createEntity.project.reason.data, { needs: "admin" });
  });

  it("refuses an instance reader each instance operation, which needs admin", () => {
    const can = instanceCan(
      access({
        permissions: [PermissionGrant.make({ permission: "read", scope: InstanceScope.make() })],
      }),
    );
    const entries = {
      upgradeStatus: can.upgradeStatus,
      requestUpgrade: can.requestUpgrade,
      cancelUpgrade: can.cancelUpgrade,
      checkGitHubAccess: can.checkGitHubAccess,
      githubAccess: can.githubAccess,
      workers: can.workers,
      configurationRepositories: can.configurationRepositories,
    };
    for (const [operation, entry] of Object.entries(entries)) {
      assert(!entry.allowed, operation);
      assert.deepStrictEqual(entry.reason.data, { needs: "admin" }, operation);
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
});
