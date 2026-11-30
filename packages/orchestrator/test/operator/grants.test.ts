import { assert, describe, it } from "@effect/vitest";
import { type AccessScope, InstanceScope, ProjectScope } from "@usine/core/access";
import { OperationName } from "@usine/core/permission-request";
import { ProjectId } from "@usine/core/project";
import { isGrantable } from "../../src/operator/operations/permissions.ts";

const factory = ProjectScope.make({ project: ProjectId.make("factory") });
const call = (operation: string, scope: AccessScope = factory) => ({
  operation: OperationName.make(operation),
  permission: "operate" as const,
  scope,
});

describe("standing grants", () => {
  it("allows a grant of an operation that its declaration states grantable, in a project", () => {
    assert.isTrue(isGrantable(call("retry")));
    assert.isTrue(isGrantable(call("checkLoop")));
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

  it("refuses a grant of an operation that no declaration states", () => {
    assert.isFalse(isGrantable(call("removedOperation")));
  });
});
