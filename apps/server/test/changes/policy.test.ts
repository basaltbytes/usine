import { Project } from "@usine/config/project";
import {
  InstanceScope,
  PermissionGrant,
  ProjectScope,
  administratorPermissions,
} from "@usine/core/access";
import type { ChangeAudience } from "@usine/core/changes";
import { LoopName } from "@usine/core/loop";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { Option } from "effect";
import { expect, it } from "vitest";
import { audienceScope, authorize, expandTarget } from "../../src/changes/policy.ts";

const project = ProjectId.make("visible");
const repository = RepositoryName.make("owner/visible");
const scope = ProjectScope.make({ project });
const projects = [Project.make({ id: project, name: "Visible", repositories: [repository] })];

it("resolves repository and loop audiences without granting project readers orphaned notices", () => {
  const projectAudiences: ReadonlyArray<ChangeAudience> = [
    scope,
    { _tag: "Repository", repository: RepositoryName.make("OWNER/Visible") },
    { _tag: "Loop", loop: LoopName.make("visible/developer") },
  ];
  for (const audience of projectAudiences) expect(audienceScope(audience, projects)).toEqual(scope);
  expect(audienceScope({ _tag: "Readers" }, projects)).toEqual({ _tag: "Readers" });
  for (const audience of [
    InstanceScope.make(),
    { _tag: "Repository", repository: RepositoryName.make("owner/removed") },
    { _tag: "Loop", loop: LoopName.make("invalid.project/developer") },
  ] as const) {
    const resolved = audienceScope(audience, projects);
    expect(resolved).toEqual(InstanceScope.make());
    expect(authorize([PermissionGrant.make({ permission: "read", scope })], resolved)).toBe(false);
  }
});

it("requires read access at the resolved scope and allows shared notices for any reader", () => {
  const other = ProjectScope.make({ project: ProjectId.make("hidden") });
  const reader = [PermissionGrant.make({ permission: "read", scope })];
  const instanceReader = [
    PermissionGrant.make({ permission: "read", scope: InstanceScope.make() }),
  ];
  for (const target of [scope, other, InstanceScope.make(), { _tag: "Readers" } as const]) {
    expect(authorize(administratorPermissions, target)).toBe(true);
    expect(authorize(instanceReader, target)).toBe(true);
    expect(authorize([], target)).toBe(false);
    expect(authorize([PermissionGrant.make({ permission: "operate", scope })], target)).toBe(false);
  }
  expect(authorize(reader, scope)).toBe(true);
  expect(authorize(reader, other)).toBe(false);
  expect(authorize(reader, InstanceScope.make())).toBe(false);
  expect(authorize(reader, { _tag: "Readers" })).toBe(true);
});

it("expands entity targets after authorization while preserving narrow activity and worker updates", () => {
  const run = { kind: "run", id: "run" } as const;
  const change = { audience: scope, target: run };
  expect(expandTarget({ ...change, transcript: true }, Option.some(project))).toEqual([
    run,
    { kind: "activity", id: "instance" },
  ]);
  const dependencies = [
    { kind: "attention", id: "instance" },
    { kind: "activity", id: "instance" },
    { kind: "navigation", id: "instance" },
  ];
  expect(expandTarget(change, Option.some(project))).toEqual([
    run,
    { kind: "project", id: project },
    ...dependencies,
  ]);
  expect(expandTarget(change, Option.none())).toEqual([run, ...dependencies]);
  const worker = { kind: "worker", id: "worker" } as const;
  expect(expandTarget({ audience: scope, target: worker }, Option.none())).toEqual([
    worker,
    ...dependencies.slice(0, 2),
  ]);
  for (const kind of ["activity", "activity-entry", "navigation"] as const) {
    const target = { kind, id: "instance" };
    expect(expandTarget({ audience: scope, target }, Option.some(project))).toEqual([target]);
  }
});
