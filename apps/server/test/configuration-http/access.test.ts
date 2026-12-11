import { RequestPermissions, RoleBinding, GitHubUserId, ProjectScope } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { Effect, Layer, Schema } from "effect";
import { expect, it } from "vitest";
import { harness, loopText } from "./support.ts";

for (const role of ["operator", "maintainer"] as const)
  it(`${role} can only read and edit its authorized configuration`, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const grants = RoleBinding.make({
          name: role,
          member: GitHubUserId.make(1),
          role,
          scope: ProjectScope.make({ project: ProjectId.make("acme-project") }),
        }).permissions;
        const { request } = yield* harness(Layer.succeed(RequestPermissions, grants));
        const response = yield* request("GET", "");
        expect(response).toMatchObject({
          status: 200,
          body: {
            projects: [{ id: "acme-project" }],
            repositories: [{ name: "acme/project" }],
            workers: [],
            bindings: [],
            loops: [{ name: "acme-project/implement" }],
            agents: [{ name: "developer", loops: ["acme-project/implement"] }],
          },
        });
        const own = yield* request("GET", "/entities/project/acme-project");
        expect(own.status).toBe(200);
        // The entries answer what the writes below get: a maintainer may change the lanes only.
        expect(own.body).toMatchObject({
          can: {
            replaceConfigurationEntity:
              role === "maintainer" ? { allowed: true } : { allowed: false },
            deleteConfigurationEntity: {
              allowed: false,
              reason: {
                code: "access.denied",
                data: { reason: "permission", permission: "admin", scope: "instance" },
              },
            },
          },
        });

        expect((yield* request("GET", "/entities/project/acme-other")).status).toBe(403);

        expect((yield* request("GET", "/entities/settings/instance")).status).toBe(403);

        expect((yield* request("GET", "/revisions/1")).status).toBe(403);
        const currentResponse = yield* request("GET", "/revisions");
        expect(currentResponse).toMatchObject({
          status: 200,
          body: { revisions: [] },
        });
        const { value } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ value: Schema.JsonObject }),
        )(own.body);

        expect(
          (yield* request("PUT", "/entities/project/acme-project", {
            expected: 1,
            value: { ...value, name: "Renamed" },
          })).status,
        ).toBe(403);
        const decodedValue5 = yield* request("DELETE", "/entities/project/acme-project", {
          expected: 1,
        });
        expect(decodedValue5.status).toBe(403);

        expect(
          (yield* request("PUT", "/entities/binding/escalate", {
            expected: 1,
            value: { name: "escalate", member: 1, role: "admin", scope: { _tag: "Instance" } },
          })).status,
        ).toBe(403);

        expect(
          (yield* request("PUT", "/entities/loop/acme-project%2Fimplement", {
            expected: 1,
            text: loopText.replace("Implement.", "Implement carefully."),
          })).status,
        ).toBe(role === "maintainer" ? 200 : 403);
        // A maintainer changes the labels of the project, as its loops, and no other project's.
        const labelStatus = (method: string, project: string, expected: number) =>
          Effect.map(
            request(
              method,
              `/entities/label/${project}%2Fready`,
              method === "PUT" ? { expected, value: { name: "ready" } } : { expected },
            ),
            ({ status }) => status,
          );
        const head = role === "maintainer" ? 2 : 1;
        const created = yield* labelStatus("PUT", "acme-project", head);
        expect(created).toBe(role === "maintainer" ? 200 : 403);
        const elsewhere = yield* labelStatus(
          "PUT",
          "acme-other",
          created === 200 ? head + 1 : head,
        );
        expect(elsewhere).toBe(403);
        if (role === "maintainer") {
          const read = yield* request("GET", "/entities/label/acme-project%2Fready");
          expect(read).toMatchObject({ status: 200, body: { value: { name: "ready" } } });
          const renamed = yield* request("PUT", "/entities/label/acme-project%2Fgo", {
            expected: 3,
            value: { name: "go" },
          });
          expect(renamed.status).toBe(200);
          const deleted = yield* labelStatus("DELETE", "acme-project", 4);
          expect(deleted).toBe(200);
        }
        if (role === "maintainer") {
          expect(
            (yield* request("PUT", "/entities/project/acme-project", {
              expected: 5,
              value: { ...value, lanes: [{ name: "Ready", sources: [{ label: "ready" }] }] },
            })).status,
          ).toBe(200);
          const nextResponse = yield* request("GET", "/revisions");
          expect(nextResponse).toMatchObject({
            status: 200,
            body: {
              revisions: [
                { number: 6 },
                { number: 5 },
                { number: 4 },
                { number: 3 },
                { number: 2 },
              ],
            },
          });
          // A project filter lists no revision that the unfiltered log doesn't list.
          const own = yield* request("GET", "/revisions?project=acme-project");
          expect(own).toMatchObject({
            status: 200,
            body: {
              revisions: [
                { number: 6 },
                { number: 5 },
                { number: 4 },
                { number: 3 },
                { number: 2 },
              ],
              nextBefore: null,
            },
          });
          const other = yield* request("GET", "/revisions?project=acme-other");
          expect(other).toEqual({ status: 200, body: { revisions: [], nextBefore: null } });
          // The revert of a change of lanes is a change of lanes, which the maintainer may make.
          const lanes = yield* request("GET", "/revisions/6");
          expect(lanes).toMatchObject({
            status: 200,
            body: { can: { revertConfigurationRevision: { allowed: true } } },
          });
          expect((yield* request("POST", "/revisions/6/revert", { expected: 6 })).status).toBe(200);
        }
      }).pipe(Effect.scoped),
    ));

it("a viewer cannot read another project's nested agent loop references", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const grants = RoleBinding.make({
        name: "viewer",
        member: GitHubUserId.make(1),
        role: "viewer",
        scope: ProjectScope.make({ project: ProjectId.make("acme-other") }),
      }).permissions;
      const { request } = yield* harness(Layer.succeed(RequestPermissions, grants));
      const response = yield* request("GET", "");
      expect(response).toMatchObject({
        status: 200,
        body: {
          projects: [{ id: "acme-other" }],
          loops: [],
          agents: [{ name: "developer", loops: [] }],
        },
      });
    }).pipe(Effect.scoped),
  ));
