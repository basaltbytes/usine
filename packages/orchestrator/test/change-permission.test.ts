import { expect, it } from "@effect/vitest";
import { ConfigurationEntityId, ConfigurationEntityKey } from "@usine/config/configuration";
import {
  InstanceScope,
  PermissionGrant,
  ProjectScope,
  RequestPermissions,
} from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { Effect, Exit, Option, type Schema } from "effect";
import { changePermission } from "../src/operator/access.ts";

const label = (identifier: string, before: Schema.Json | null, after: Schema.Json | null) => ({
  key: ConfigurationEntityKey.make({
    kind: "label",
    identifier: ConfigurationEntityId.make(identifier),
  }),
  before: Option.fromNullOr(before),
  after: Option.fromNullOr(after),
});
const reads = (
  change: ReturnType<typeof label>,
  grants: ReadonlyArray<PermissionGrant>,
): Effect.Effect<boolean> =>
  changePermission(change, "read").pipe(
    Effect.provideService(RequestPermissions, grants),
    Effect.exit,
    Effect.map(Exit.isSuccess),
  );
const inWeb = [
  PermissionGrant.make({
    permission: "read",
    scope: ProjectScope.make({ project: ProjectId.make("web") }),
  }),
];
const onInstance = [PermissionGrant.make({ permission: "admin", scope: InstanceScope.make() })];

it.effect("reads a project's label change with read on the project", () =>
  Effect.gen(function* () {
    const change = label("web/ready", null, { name: "ready" });
    expect(yield* reads(change, inWeb)).toBe(true);
    expect(yield* reads(label("api/ready", null, { name: "ready" }), inWeb)).toBe(false);
  }),
);

it.effect("reads an instance label of an earlier version only on the instance", () =>
  Effect.gen(function* () {
    // The label's name starts with a project identifier, and it was no label of that project.
    for (const change of [
      label("web/old", null, { name: "web/old" }),
      label("web/old", { name: "web/old" }, null),
      label("ready", { name: "ready" }, null),
    ]) {
      expect(yield* reads(change, inWeb)).toBe(false);
      expect(yield* reads(change, onInstance)).toBe(true);
    }
  }),
);
