import { assert, describe, it } from "@effect/vitest";
import { type AccessScope, GitHubUserId, InstanceScope, ProjectScope } from "@usine/core/access";
import { PostedWithSession, TurnMember } from "@usine/core/conversation";
import { OperatorLogin } from "@usine/core/operator";
import {
  GrantRevocation,
  OperationName,
  PermissionRequestId,
  revokeGrant,
  StandingGrant,
  StandingGrantId,
} from "@usine/core/permission-request";
import { ProjectId } from "@usine/core/project";
import { DateTime, Option } from "effect";
import { covers, isGrantable } from "../../src/operator/operations/permissions.ts";

const factory = ProjectScope.make({ project: ProjectId.make("factory") });
const call = (operation: string, scope: AccessScope = factory) => ({
  operation: OperationName.make(operation),
  permission: "operate" as const,
  scope,
});
const at = DateTime.makeUnsafe(Date.UTC(2026, 10, 19, 9));
const ada = TurnMember.make({ id: GitHubUserId.make(7), login: OperatorLogin.make("ada") });
const grantOf = (operation: string) =>
  StandingGrant.make({
    id: StandingGrantId.make(`g-${operation}`),
    operation: OperationName.make(operation),
    summary: `Run ${operation}`,
    permission: "operate",
    project: factory.project,
    member: ada,
    credential: PostedWithSession.make({}),
    request: PermissionRequestId.make("r1"),
    createdAt: at,
    lastUsedAt: Option.none(),
    revoked: Option.none(),
  });

describe("standing grants", () => {
  it("allows a grant of an operation that its declaration states grantable, in a project", () => {
    assert.isTrue(isGrantable(call("retry")));
    assert.isTrue(isGrantable(call("retryWithCurrentAgent")));
    assert.isTrue(isGrantable(call("checkLoop")));
    assert.isTrue(isGrantable(call("draftConfigurationEntity")));
    assert.isFalse(isGrantable(call("retry", InstanceScope.make())), "outside a project");
  });

  it("refuses a grant of an operation that sends free text or writes configuration", () => {
    for (const operation of [
      "intervene",
      "editAndRetry",
      "runAgain",
      "replaceConfigurationEntity",
      "deleteConfigurationEntity",
      "revertConfigurationRevision",
    ])
      assert.isFalse(isGrantable(call(operation)), operation);
  });

  it("refuses a grant of a merge, so a member reads each pull request before it merges", () => {
    assert.isFalse(isGrantable(call("mergePullRequest")));
  });

  it("refuses a grant of an operation that no declaration states", () => {
    assert.isFalse(isGrantable(call("removedOperation")));
  });

  it("covers a call only with an unrevoked grant of a grantable operation in its project", () => {
    assert.isTrue(covers(grantOf("retry"), call("retry")));
    assert.isFalse(covers(grantOf("retry"), call("checkLoop")), "another operation");
    assert.isFalse(
      covers(grantOf("retry"), { ...call("retry"), permission: "admin" }),
      "another permission",
    );
    const other = ProjectScope.make({ project: ProjectId.make("other") });
    assert.isFalse(covers(grantOf("retry"), call("retry", other)), "another project");
    const revoked = revokeGrant(grantOf("retry"), GrantRevocation.make({ by: ada.login, at }));
    assert.isFalse(covers(revoked, call("retry")), "revoked");
    // A grant stored for an operation that isn't grantable, as an earlier version could have.
    assert.isFalse(covers(grantOf("intervene"), call("intervene")), "not grantable");
  });
});
