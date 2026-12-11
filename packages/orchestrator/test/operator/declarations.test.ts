import { assert, it } from "@effect/vitest";
import { operatorPermissions } from "@usine/api/permissions";
import { configurationDeclarations } from "../../src/operator/configuration/declarations.ts";
import { writeDeclarations } from "../../src/operator/operations/declarations.ts";

it("resolves each write with the permission that the contract publishes for its operation", () => {
  const published: Readonly<Record<string, string>> = operatorPermissions;
  for (const [operation, { permission }] of Object.entries({
    ...writeDeclarations,
    ...configurationDeclarations,
  })) {
    assert.strictEqual(permission, published[operation], operation);
  }
});
