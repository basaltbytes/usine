import { assert, describe, it } from "@effect/vitest";
import { administratorPermissions, PermissionGrant, ProjectScope } from "@usine/core/access";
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
