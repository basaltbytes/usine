import { Harness } from "@usine/core/agent/brain";
import { BillingPool, BillingPools, PoolDescriptor } from "@usine/core/agent/pool";
import { anthropic } from "@usine/core/agent/provider";
import { jsonKey } from "@usine/core/json-key";
import { catalog } from "@usine/agents/harness";
import { LoopFile } from "@usine/config/loop";
import { CloudflareLlmProviderKey, ManagedRepo, ProviderApiKeys } from "@usine/config/factory";
import { GitHubUserId } from "@usine/core/access";
import { ActingMember, OperatorLogin } from "@usine/core/operator";
import { KeptAdministrator } from "@usine/orchestrator/operator";
import { RepositoryName } from "@usine/core/repository";
import { GitHubPolling, RepositoryLabelCatalog } from "@usine/github/polling";
import { expect, it } from "vitest";
import {
  ConfigurationEntityKey,
  ConfigurationStoreError,
  ConfigurationRevisionNumber,
} from "@usine/config/configuration";
import { ConfigurationCapabilitiesView } from "@usine/api/configuration";
import { WORKER_KINDS, WorkerName } from "@usine/core/worker";
import { LoopName } from "@usine/core/loop";
import { RETIRED_OUTCOME_LABELS_MESSAGE } from "@usine/config/parser";
import { InvalidGitHubResponseError } from "@usine/github/github-app";
import { GitHubIdentity } from "@usine/github/identity";
import { StreamCatalog } from "@usine/config/stream";
import { Environment, TypeReference, Variable } from "@usine/core/expression";
import { StreamName } from "@usine/core/plugin";
import { shippedStreamCatalog } from "../../../../packages/orchestrator/test/support/shipped-plugins.ts";
import { Effect, Exit, Layer, Option, Ref, Schema } from "effect";
import { catalogPools } from "../../../../packages/orchestrator/test/support/pools.ts";
import { harness, agentText, loopText, unused } from "./support.ts";

/** The mark of the catalog harness `id`, as the operator API serves it. */
const descriptorMark = (id: string) =>
  catalog.descriptors.find((descriptor) => descriptor.id === id)?.mark ?? null;
it("attributes binding creation, edits, and deletion to the authenticated member", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness(
        Layer.succeed(ActingMember, Option.some(OperatorLogin.make("alice"))),
      );
      const binding = {
        name: "project-reader",
        member: 42,
        role: "viewer",
        scope: { _tag: "Project", project: "acme-project" },
      };
      const created = yield* request("PUT", "/entities/binding/project-reader", {
        expected: 1,
        value: binding,
      });
      expect(created).toMatchObject({ status: 200, body: { actor: "alice", number: 2 } });
      const stored = yield* request("GET", "/entities/binding/project-reader");
      expect(stored).toMatchObject({ status: 200, body: { value: binding } });
      const edited = yield* request("PUT", "/entities/binding/project-reader", {
        expected: 2,
        value: { ...binding, role: "admin", scope: { _tag: "Instance" } },
      });
      expect(edited).toMatchObject({ status: 200, body: { actor: "alice", number: 3 } });
      const deleted = yield* request("DELETE", "/entities/binding/project-reader", {
        expected: 3,
      });
      expect(deleted).toMatchObject({ status: 200, body: { actor: "alice", number: 4 } });
      const history = yield* request("GET", "/revisions?kind=binding&identifier=project-reader");
      expect(history).toMatchObject({
        status: 200,
        body: {
          revisions: [
            { actor: "alice", number: 4 },
            { actor: "alice", number: 3 },
            { actor: "alice", number: 2 },
          ],
        },
      });
    }).pipe(Effect.scoped),
  ));

it("refuses binding changes that leave the kept instance admin without admin access", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reason =
        "This instance acts on GitHub as octocat, so octocat keeps instance admin access.";
      const { request } = yield* harness(
        Layer.succeed(KeptAdministrator, Option.some({ member: GitHubUserId.make(42), reason })),
      );
      const admin = {
        name: "octocat-admin",
        member: 42,
        role: "admin",
        scope: { _tag: "Instance" },
      };
      const created = yield* request("PUT", "/entities/binding/octocat-admin", {
        expected: 1,
        value: admin,
      });
      expect(created).toMatchObject({ status: 200, body: { number: 2 } });
      const refusal = {
        status: 422,
        body: {
          code: "configuration.invalid",
          data: {
            problems: [
              { entity: { kind: "binding", identifier: "octocat-admin" }, message: reason },
            ],
          },
        },
      };
      const demoted = yield* request("PUT", "/entities/binding/octocat-admin", {
        expected: 2,
        value: { ...admin, role: "viewer", scope: { _tag: "Project", project: "acme-project" } },
      });
      expect(demoted).toMatchObject(refusal);
      const deleted = yield* request("DELETE", "/entities/binding/octocat-admin", { expected: 2 });
      expect(deleted).toMatchObject(refusal);
      const other = yield* request("PUT", "/entities/binding/octocat-second-admin", {
        expected: 2,
        value: { ...admin, name: "octocat-second-admin" },
      });
      expect(other).toMatchObject({ status: 200, body: { number: 3 } });
      const replaced = yield* request("DELETE", "/entities/binding/octocat-admin", { expected: 3 });
      expect(replaced).toMatchObject({ status: 200, body: { number: 4 } });
    }).pipe(Effect.scoped),
  ));

it("creates, reads, replaces and deletes entities with paginated and filtered revision history", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness();
      const response = yield* request("GET", "/entities/agent/developer");
      expect(response).toMatchObject({
        status: 200,
        body: {
          number: 1,
          value: { name: "developer", harness: Harness.make("codex") },
          text: agentText,
        },
      });
      // A label belongs to a project: its identifier is project/label.
      const withoutProject = yield* request("PUT", "/entities/label/ready", {
        expected: 1,
        value: { name: "ready" },
      });
      expect(withoutProject).toMatchObject({
        status: 422,
        body: {
          code: "configuration.invalid",
          data: {
            problems: [
              {
                entity: { kind: "label", identifier: "ready" },
                message: "Expected a label identifier in an existing project: project/label",
              },
            ],
          },
        },
      });
      const currentResponse = yield* request("PUT", "/entities/label/acme-project%2Fready", {
        expected: 1,
        message: "Add ready",
        value: { name: "ready" },
      });
      expect(currentResponse).toMatchObject({
        status: 200,
        body: { number: 2, actor: "operator", message: "Add ready" },
      });
      const nextResponse = yield* request("PUT", "/entities/label/acme-project%2Fready", {
        expected: 2,
        text: "name: ready\ncolor: ff0000\n",
      });
      expect(nextResponse).toMatchObject({ status: 200, body: { number: 3 } });
      const updatedResponse = yield* request("GET", "/entities/label/acme-project%2Fready");
      expect(updatedResponse).toMatchObject({
        status: 200,
        body: {
          number: 3,
          value: { name: "ready", color: "ff0000" },
          text: "name: ready\ncolor: ff0000\n",
        },
      });
      // Another project declares the same name with its own color.
      const otherProject = yield* request("PUT", "/entities/label/acme-other%2Fready", {
        expected: 3,
        value: { name: "ready", color: "00ff00" },
      });
      expect(otherProject).toMatchObject({ status: 200, body: { number: 4 } });
      const view = yield* request("GET", "");
      expect(view).toMatchObject({
        status: 200,
        body: {
          projects: [
            { id: "acme-project", labels: [{ name: "ready", color: "ff0000" }] },
            { id: "acme-other", labels: [{ name: "ready", color: "00ff00" }] },
          ],
        },
      });
      const latestResponse = yield* request("GET", "/revisions/3");
      expect(latestResponse).toMatchObject({
        status: 200,
        body: {
          number: 3,
          changes: [
            {
              key: { kind: "label", identifier: "acme-project/ready" },
              before: { name: "ready" },
              after: { name: "ready", color: "ff0000" },
            },
          ],
        },
      });
      const secondResponse = yield* request("GET", "/revisions?limit=2");
      expect(secondResponse).toMatchObject({
        status: 200,
        body: { revisions: [{ number: 4 }, { number: 3 }], nextBefore: 3 },
      });
      const thirdResponse = yield* request("GET", "/revisions?before=3&limit=2");
      expect(thirdResponse).toMatchObject({
        status: 200,
        body: { revisions: [{ number: 2 }, { number: 1 }], nextBefore: null },
      });
      const fourthResponse = yield* request("GET", "/revisions?kind=agent");
      expect(fourthResponse).toMatchObject({
        status: 200,
        body: { revisions: [{ number: 1 }] },
      });
      const fifthResponse = yield* request(
        "GET",
        "/revisions?kind=label&identifier=acme-project%2Fready",
      );
      expect(fifthResponse).toMatchObject({
        status: 200,
        body: { revisions: [{ number: 3 }, { number: 2 }] },
      });
      const sixthResponse = yield* request("GET", "/revisions?kind=label&identifier=missing");
      expect(sixthResponse).toMatchObject({
        status: 200,
        body: { revisions: [] },
      });
      const seventhResponse = yield* request("DELETE", "/entities/label/acme-project%2Fready", {
        expected: 4,
      });
      expect(seventhResponse).toMatchObject({
        status: 200,
        body: { number: 5 },
      });
      for (const path of [
        "/entities/label/acme-project%2Fready",
        "/entities/nonsense/name",
        "/revisions/999",
        "/revisions?kind=nonsense",
      ])
        expect((yield* request("GET", path)).status).toBe(404);

      expect((yield* request("GET", "/revisions?limit=0")).status).toBe(400);
    }).pipe(Effect.scoped),
  ));

const revisionNumbers = Schema.Struct({
  revisions: Schema.Array(Schema.Struct({ number: Schema.Int })),
  nextBefore: Schema.NullOr(Schema.Int),
});

it("lists the revisions that changed a project, in pages", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness(undefined, undefined, "sqlite");
      const binding = {
        name: "project-reader",
        member: 42,
        role: "viewer",
        scope: { _tag: "Project", project: "acme-project" },
      };
      const writes: ReadonlyArray<readonly [string, string, Schema.JsonObject]> = [
        // A label of the other project is a change to that project only.
        ["PUT", "/entities/label/acme-other%2Fready", { value: { name: "ready" } }],
        ["PUT", "/entities/binding/project-reader", { value: binding }],
        ["PUT", "/entities/loop/acme-other%2Fimplement", { text: loopText }],
        ["DELETE", "/entities/binding/project-reader", {}],
        ["PUT", "/entities/label/acme-other%2Fready", { text: "name: ready\ncolor: ff0000\n" }],
        [
          "PUT",
          "/entities/loop/acme-project%2Fimplement",
          { text: loopText.replace("Implement.", "Implement carefully.") },
        ],
        ["PUT", "/entities/repository/acme%2Fother", { text: "name: acme/other\ntags: [docs]\n" }],
        [
          "PUT",
          "/entities/repository/acme%2Fproject",
          { text: "name: acme/project\ntags: [web]\n" },
        ],
      ];
      for (const [index, [method, path, body]] of writes.entries()) {
        const saved = yield* request(method, path, { ...body, expected: index + 1 });
        expect(saved).toMatchObject({ status: 200, body: { number: index + 2 } });
      }
      const pages: ReadonlyArray<readonly [string, ReadonlyArray<number>, number | null]> = [
        ["project=acme-project", [9, 7, 5, 3, 1], null],
        ["project=acme-project&limit=2", [9, 7], 7],
        ["project=acme-project&limit=2&before=7", [5, 3], 3],
        ["project=acme-project&limit=2&before=3", [1], null],
        ["project=acme-other", [8, 6, 4, 2, 1], null],
        ["project=acme-other&kind=label", [6, 2], null],
        ["project=acme-project&kind=label", [], null],
        ["project=acme-project&kind=binding", [5, 3], null],
        // The first revision changed this repository, as a repository of the other project.
        ["project=acme-project&kind=repository&identifier=acme%2Fother", [], null],
        ["project=acme-missing", [], null],
      ];
      for (const [query, numbers, nextBefore] of pages) {
        const response = yield* request("GET", `/revisions?${query}`);
        const page = yield* Schema.decodeUnknownEffect(revisionNumbers)(response.body);
        expect(
          { numbers: page.revisions.map(({ number }) => number), nextBefore: page.nextBefore },
          query,
        ).toEqual({ numbers, nextBefore });
      }
      const invalid = yield* request("GET", "/revisions?project=Not_A_Slug");
      expect(invalid.status).toBe(400);
    }).pipe(Effect.scoped),
  ));

it("ends a page of revisions before 20 KB of JSON and continues it with nextBefore", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness();
      const message = "Rename the ready label for the review loop. ".repeat(25);
      for (let expected = 1; expected <= 30; expected += 1) {
        const saved = yield* request("PUT", "/entities/label/acme-project%2Fready", {
          expected,
          message,
          value: { name: "ready", color: expected.toString(16).padStart(6, "0") },
        });
        expect(saved.status).toBe(200);
      }
      const numbers: Array<number> = [];
      let path: string | null = "/revisions";
      let pages = 0;
      while (path !== null) {
        const response: { readonly status: number; readonly body: unknown } = yield* request(
          "GET",
          path,
        );
        expect(response.status).toBe(200);
        expect(new TextEncoder().encode(jsonKey(response.body)).length).toBeLessThanOrEqual(20_000);
        const page = yield* Schema.decodeUnknownEffect(revisionNumbers)(response.body);
        numbers.push(...page.revisions.map(({ number }) => number));
        pages += 1;
        path = page.nextBefore === null ? null : `/revisions?before=${page.nextBefore}`;
      }
      expect(pages).toBeGreaterThan(1);
      expect(numbers).toEqual(Array.from({ length: 31 }, (_, index) => 31 - index));
    }).pipe(Effect.scoped),
  ));

it("refuses stale, invalid and incompatible writes without storing a revision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request, store } = yield* harness();
      const response = yield* request("PUT", "/entities/label/acme-project%2Fready", {
        expected: 0,
        value: { name: "ready" },
      });
      expect(response).toMatchObject({
        status: 409,
        body: { code: "configuration.stale_revision", data: { expected: 0, current: 1 } },
      });
      const currentResponse = yield* request("PUT", "/entities/label/acme-project%2Fready", {
        expected: 1,
        value: { name: "ready", color: "wrong", description: 42 },
      });
      expect(currentResponse).toMatchObject({
        status: 422,
        body: {
          code: "configuration.invalid",
          data: {
            problems: [
              { entity: { kind: "label", identifier: "acme-project/ready" }, path: ["color"] },
              {
                entity: { kind: "label", identifier: "acme-project/ready" },
                path: ["description"],
              },
            ],
          },
        },
      });
      const nextResponse = yield* request("PUT", "/entities/settings/instance", {
        expected: 1,
        text: "version: 2\noperator: operator\ntracing: { otlp_url: http://localhost:4318/v1/traces }\n",
      });
      expect(nextResponse).toMatchObject({
        status: 409,
        body: {
          code: "configuration.restart_required",
          data: { fields: ["tracing"] },
          message: expect.stringContaining("This change wasn't saved"),
        },
      });
      const preflight = yield* request("PUT", "/entities/worker/broken", {
        expected: 1,
        value: { name: "broken", kind: "local" },
      });
      expect(preflight).toMatchObject({
        status: 409,
        body: { code: "configuration.reload_preflight_failed", data: { workers: ["broken"] } },
      });
      const json1 = jsonKey(preflight);
      expect(json1).not.toContain("private observation");
      const secret = yield* request("PUT", "/entities/worker/secret", {
        expected: 1,
        text: "name: secret\nkind: ssh\ndestination: host\nroot: /srv/usine\ngateway:\n  domain: gateway.test\n  destination: gateway\n  admin_token_env: sk-literal-secret\n",
      });
      expect(secret.status).toBe(422);
      const json2 = jsonKey(secret);
      expect(json2).not.toContain("sk-literal-secret");

      expect(
        (yield* request("PUT", "/entities/label/acme-project%2Fready", {
          expected: 1,
          value: { name: "ready" },
          text: "name: ready",
        })).status,
      ).toBe(400);
      const updatedResponse = yield* request("DELETE", "/entities/agent/developer", {
        expected: 1,
      });
      expect(updatedResponse).toMatchObject({
        status: 422,
        body: {
          code: "configuration.invalid",
          data: {
            problems: [
              { entity: { kind: "loop", identifier: "acme-project/implement" }, path: ["agent"] },
            ],
          },
        },
      });
      const latestResponse = yield* request("PUT", "/entities/loop/acme-project%2Fbad", {
        expected: 1,
        text: loopText.replace("'true'", "'missing.field'"),
      });
      expect(latestResponse).toMatchObject({
        status: 422,
        body: {
          code: "configuration.invalid",
          data: {
            problems: [
              { entity: { kind: "loop", identifier: "acme-project/bad" }, path: ["trigger", "if"] },
            ],
          },
        },
      });

      expect((yield* store.read).number).toBe(1);
    }).pipe(Effect.scoped),
  ));

it("reverts changes as a new revision and identifies entities changed by later revisions", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness();

      expect(
        (yield* request("PUT", "/entities/label/acme-project%2Fready", {
          expected: 1,
          value: { name: "ready" },
        })).status,
      ).toBe(200);

      expect(
        (yield* request("PUT", "/entities/label/acme-project%2Fready", {
          expected: 2,
          value: { name: "ready", color: "ff0000" },
        })).status,
      ).toBe(200);
      const response = yield* request("POST", "/revisions/2/revert", { expected: 3 });
      expect(response).toMatchObject({
        status: 409,
        body: {
          code: "configuration.revert_blocked",
          data: { entities: [{ kind: "label", identifier: "acme-project/ready" }] },
        },
      });
      const currentResponse = yield* request("POST", "/revisions/3/revert", {
        expected: 3,
        message: "Restore ready",
      });
      expect(currentResponse).toMatchObject({
        status: 200,
        body: { number: 4, message: "Restore ready" },
      });
      const nextResponse = yield* request("GET", "/entities/label/acme-project%2Fready");
      expect(nextResponse).toMatchObject({
        status: 200,
        body: { number: 4, value: { name: "ready" } },
      });

      expect(
        (yield* request("DELETE", "/entities/label/acme-project%2Fready", { expected: 4 })).status,
      ).toBe(200);

      expect((yield* request("POST", "/revisions/5/revert", { expected: 5 })).status).toBe(200);

      expect((yield* request("GET", "/entities/label/acme-project%2Fready")).status).toBe(200);
      const decodedValue11 = yield* request("PUT", "/entities/label/acme-project%2Fextra", {
        expected: 6,
        value: { name: "extra" },
      });
      expect(decodedValue11.status).toBe(200);

      expect((yield* request("POST", "/revisions/7/revert", { expected: 7 })).status).toBe(200);

      expect((yield* request("GET", "/entities/label/acme-project%2Fextra")).status).toBe(404);
    }).pipe(Effect.scoped),
  ));

it("applies API changes to the configuration view and running scheduler, and pauses created loops", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request, controls, status } = yield* harness();
      const currentPaused = yield* controls.isPaused(LoopName.make("acme-project/implement"));
      expect(currentPaused).toBe(false);

      expect(
        (yield* request("PUT", "/entities/worker/local", {
          expected: 1,
          value: { name: "local", kind: "local", max_concurrent_attempts: 3 },
        })).status,
      ).toBe(200);
      const currentSlots = yield* status.slots;
      expect(currentSlots).toMatchObject([{ worker: WorkerName.make("local"), capacity: 3 }]);
      const response = yield* request("GET", "");
      expect(response).toMatchObject({
        status: 200,
        body: { workers: [{ name: "local", maxConcurrentAttempts: 3, slots: { capacity: 3 } }] },
      });

      expect(
        (yield* request("PUT", "/entities/loop/acme-project%2Freview", {
          expected: 2,
          text: loopText.replace(
            "agent: developer",
            `approval: 'item.labelEvents["ready-for-agent"].actor.type != "User"'\nagent: developer`,
          ),
        })).status,
      ).toBe(200);
      const nextPaused = yield* controls.isPaused(LoopName.make("acme-project/review"));
      expect(nextPaused).toBe(true);
      const currentResponse = yield* request("GET", "");
      expect(currentResponse).toMatchObject({
        status: 200,
        body: {
          loops: expect.arrayContaining(
            [
              {
                name: "acme-project/review",
                paused: true,
                approval: 'item.labelEvents["ready-for-agent"].actor.type != "User"',
              },
            ].map((value) => expect.objectContaining(value)),
          ),
        },
      });

      expect(
        (yield* request("PUT", "/entities/worker/extra", {
          expected: 3,
          position: 0,
          value: { name: "extra", kind: "local" },
        })).status,
      ).toBe(200);

      expect((yield* status.slots).map(({ worker }) => worker)).toEqual(["extra", "local"]);

      expect((yield* request("POST", "/revisions/4/revert", { expected: 4 })).status).toBe(200);

      expect((yield* status.slots).map(({ worker }) => worker)).toEqual(["local"]);
    }).pipe(Effect.scoped),
  ));

it.each([{ paused: false }, { paused: true }])(
  "reads a quarantined stored loop and rewrites it as a change that keeps paused: $paused",
  ({ paused }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { request, controls, sql, store } = yield* harness(undefined, undefined, "sqlite");
        const loop = LoopName.make("acme-project/implement");
        if (paused) yield* controls.pause(loop);
        // An earlier version stored the loop with outcome labels, which the store quarantines.
        const StoredRow = Schema.fromJsonString(
          Schema.Struct({ key: Schema.Json, value: Schema.JsonObject }),
        );
        const [row] = yield* sql<{
          readonly value: string;
        }>`SELECT value FROM usine_configuration_entities WHERE key = 'loop:acme-project/implement'`;
        if (row === undefined) return yield* Effect.die("missing loop:acme-project/implement");
        const entity = yield* Schema.decodeEffect(StoredRow)(row.value);
        const stored = { ...entity.value, outcomeLabels: ["review"] };
        const legacy = yield* Schema.encodeEffect(StoredRow)({ ...entity, value: stored });
        yield* sql`UPDATE usine_configuration_entities SET value = ${legacy} WHERE key = 'loop:acme-project/implement'`;

        const quarantined = yield* request("GET", "/entities/loop/implement");
        expect(quarantined).toMatchObject({
          status: 200,
          body: {
            key: { kind: "loop", identifier: "acme-project/implement" },
            value: stored,
            number: 1,
            text: expect.stringContaining("outcome_labels:\n  - review\n"),
            quarantine: { message: RETIRED_OUTCOME_LABELS_MESSAGE },
          },
        });
        const page = yield* request("GET", "/entities/loop/implement/text");
        expect(page).toMatchObject({ status: 200, body: { number: 1, quarantined: true } });

        const rewritten = yield* request("PUT", "/entities/loop/implement", {
          expected: 1,
          text: loopText,
        });
        expect(rewritten).toMatchObject({ status: 200, body: { number: 2 } });
        const revision = yield* store.revision(ConfigurationRevisionNumber.make(2));
        expect(
          Option.map(revision, ({ changes }) =>
            changes.map(({ key, before }) => [key.key, before]),
          ),
        ).toEqual(Option.some([["loop:acme-project/implement", Option.some(stored)]]));
        const pausedAfter = yield* controls.isPaused(loop);
        expect(pausedAfter).toBe(paused);

        const loaded = yield* request("GET", "/entities/loop/implement");
        expect(loaded).toMatchObject({ status: 200, body: { number: 2, value: entity.value } });
        expect(loaded.body).not.toHaveProperty("quarantine");
      }).pipe(Effect.scoped),
    ),
);

it("lists a quarantined project loop by its loop name and keeps it until a rewrite", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request, sql } = yield* harness(undefined, undefined, "sqlite");
      // An earlier version stored the loop with outcome labels, which the store quarantines.
      yield* sql`UPDATE usine_configuration_entities SET value = json_set(value, '$.value.outcomeLabels', json('["review"]')) WHERE key = 'loop:acme-project/implement'`;
      const quarantined = {
        name: "acme-project/implement",
        file: "projects/acme-project/loops/implement.md",
        error: { message: RETIRED_OUTCOME_LABELS_MESSAGE },
      };

      // Another project's loop with the same name is a write that leaves the quarantine.
      expect(
        (yield* request("PUT", "/entities/loop/acme-other%2Fimplement", {
          expected: 1,
          text: loopText,
        })).status,
      ).toBe(200);
      const view = yield* request("GET", "");
      expect(view).toMatchObject({ status: 200, body: { quarantinedLoops: [quarantined] } });
      expect(view.body).toHaveProperty("loops", [
        expect.objectContaining({ name: "acme-other/implement" }),
      ]);

      const ambiguous = yield* request("GET", "/entities/loop/implement");
      expect(ambiguous).toMatchObject({ status: 404 });
      const entity = yield* request("GET", "/entities/loop/acme-project%2Fimplement");
      expect(entity).toMatchObject({
        status: 200,
        body: {
          key: { kind: "loop", identifier: "acme-project/implement" },
          number: 2,
          quarantine: { message: RETIRED_OUTCOME_LABELS_MESSAGE },
        },
      });
      // The quarantine belongs to its own key only.
      for (const path of ["/entities/loop/acme-other%2Fimplement", "/entities/settings/instance"]) {
        const unquarantined = yield* request("GET", path);
        expect(unquarantined.status).toBe(200);
        expect(unquarantined.body).not.toHaveProperty("quarantine");
      }

      expect(
        (yield* request("PUT", "/entities/loop/acme-project%2Fimplement", {
          expected: 2,
          text: loopText,
        })).status,
      ).toBe(200);
      const rewritten = yield* request("GET", "");
      expect(rewritten).toMatchObject({ status: 200, body: { quarantinedLoops: [] } });
      expect(rewritten.body).toHaveProperty(
        "loops",
        expect.arrayContaining(
          ["acme-project/implement", "acme-other/implement"].map((name) =>
            expect.objectContaining({ name }),
          ),
        ),
      );
    }).pipe(Effect.scoped),
  ));

it("unpauses a removed loop, so the runs its pause held start", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request, controls } = yield* harness();
      const loop = LoopName.make("acme-project/review");
      const created = yield* request("PUT", "/entities/loop/acme-project%2Freview", {
        expected: 1,
        text: loopText,
      });
      const createdPaused = yield* controls.isPaused(loop);
      expect(created.status).toBe(200);
      expect(createdPaused).toBe(true);

      const removed = yield* request("DELETE", "/entities/loop/acme-project%2Freview", {
        expected: 2,
      });
      const removedPaused = yield* controls.isPaused(loop);
      expect(removed.status).toBe(200);
      expect(removedPaused).toBe(false);
    }).pipe(Effect.scoped),
  ));

it("preserves encoded identifiers, accepts only one of two writes to the same revision, and lists no running save after them", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request, store } = yield* harness();
      const results = yield* Effect.all(
        [
          request("PUT", "/entities/repository/owner%2Frepo", {
            expected: 1,
            value: { name: "owner/repo" },
          }),
          request("PUT", "/entities/label/acme-project%2Fready", {
            expected: 1,
            value: { name: "ready" },
          }),
        ],
        { concurrency: "unbounded" },
      );
      expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);

      expect((yield* store.read).number).toBe(2);
      const saved = yield* request("PUT", "/entities/repository/owner%2Frepo", {
        expected: 2,
        value: { name: "owner/repo" },
      });
      expect(saved.status).toBe(200);
      const response = yield* request("GET", "/entities/repository/owner%2Frepo");
      expect(response).toMatchObject({
        status: 200,
        body: {
          key: { kind: "repository", identifier: "owner/repo" },
          value: { name: "owner/repo" },
        },
      });
      const writes = yield* request("GET", "/writes");
      expect(writes).toMatchObject({ status: 200, body: [] });
    }).pipe(Effect.scoped),
  ));

it.each(["stale", "storage"] as const)(
  "releases prepared workers after a %s commit failure",
  (failure) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { request, store, current, status, preflightAction, failNextCommit, workers } =
          yield* harness();
        const expected = failure === "stale" ? 2 : 1;
        yield* Ref.set(
          preflightAction,
          failure === "stale"
            ? store
                .commit({
                  expected: ConfigurationRevisionNumber.make(1),
                  actor: Option.none(),
                  message: Option.some("Concurrent CLI edit"),
                  changes: [],
                })
                .pipe(Effect.orDie, Effect.asVoid)
            : Ref.set(
                failNextCommit,
                Option.some(
                  ConfigurationStoreError.make({
                    operation: "commit",
                    cause: "storage unavailable",
                  }),
                ),
              ),
        );
        const response = yield* request("PUT", "/entities/worker/extra", {
          expected: 1,
          value: { name: "extra", kind: "local" },
        });
        expect(response).toMatchObject(
          failure === "stale"
            ? { status: 409, body: { code: "configuration.stale_revision", data: { current: 2 } } }
            : { status: 500, body: { code: "usine.store_failed" } },
        );
        expect([...workers.keys()]).toEqual(["local"]);

        expect((yield* status.slots).map(({ worker }) => worker)).toEqual(["local"]);

        expect((yield* current.get).config.workers.map(({ name }) => name)).toEqual(["local"]);

        expect((yield* store.read).number).toBe(expected);
        const currentResponse = yield* request("GET", "/entities/worker/extra");
        expect(currentResponse).toMatchObject({ status: 404 });

        expect(
          (yield* request("PUT", "/entities/worker/extra", {
            expected,
            value: { name: "extra", kind: "local", max_concurrent_attempts: 3 },
          })).status,
        ).toBe(200);
        expect(workers.get(WorkerName.make("extra"))?.maxConcurrentAttempts).toBe(3);
        const currentSlots = yield* status.slots;
        expect(currentSlots).toContainEqual(
          expect.objectContaining({ worker: "extra", capacity: 3 }),
        );
        const decodedValue33 = yield* request("DELETE", "/entities/worker/extra", {
          expected: expected + 1,
        });
        expect(decodedValue33.status).toBe(200);
        expect([...workers.keys()]).toEqual(["local"]);
      }).pipe(Effect.scoped),
    ),
);

it("serves installation repositories, live labels and supported harnesses, and reports unavailable choices", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const repository = RepositoryName.make("acme/repo");
      const github = Layer.mock(GitHubIdentity)({
        kind: "app",
        repositories: Effect.succeed([repository]),
      });
      const labelCatalog = yield* Schema.decodeEffect(RepositoryLabelCatalog)({
        entityTag: null,
        labels: [{ name: "ready", color: "00ff00", description: "Ready" }],
      });
      const polling = Layer.succeed(GitHubPolling)({
        changes: () => unused,
        itemLabels: () => Effect.die("unused item labels"),
        baseRefHead: () => unused,
        snapshot: () => unused,
        checkOpenIssues: () => unused,
        labels: (name) =>
          name === repository
            ? Effect.succeed(labelCatalog)
            : Effect.fail(
                InvalidGitHubResponseError.make({
                  operation: "list-repository-labels",
                  message: "Unavailable",
                  detail: "Test response failure",
                }),
              ),
      });
      const { request } = yield* harness(Layer.merge(github, polling));
      const response = yield* request("GET", "/repositories");
      expect(response).toEqual({ status: 200, body: ["acme/repo"] });
      const currentResponse = yield* request("GET", "/labels/acme%2Frepo");
      expect(currentResponse).toEqual({
        status: 200,
        body: [{ name: "ready", color: "00ff00", description: "Ready" }],
      });
      const nextResponse = yield* request("GET", "/capabilities");
      expect(nextResponse).toMatchObject({
        status: 200,
        body: {
          harnesses: expect.arrayContaining(["codex"]),
          harnessDetails: expect.arrayContaining([
            {
              id: "claude",
              label: "Claude Code",
              handoff: { command: "claude --resume", homeVariable: null, gateway: true },
              mark: Option.getOrNull(anthropic.mark),
              ownTools: null,
            },
            {
              id: "codex",
              label: "Codex",
              handoff: { command: "codex resume --", homeVariable: "CODEX_HOME", gateway: false },
              mark: descriptorMark("codex"),
              ownTools: expect.stringContaining("Codex lists apply_patch"),
            },
            { id: "pi", label: "Pi", handoff: null, mark: descriptorMark("pi"), ownTools: null },
          ]),
          pools: [
            { id: "apiKeys", label: "API keys", billing: "metered", windows: "none" },
            { id: "claudePlan", label: "Claude plan", billing: "plan", windows: "separately" },
            { id: "chatgptPlan", label: "ChatGPT plan", billing: "plan", windows: "together" },
            { id: "antigravityPlan", label: "Antigravity plan", billing: "plan", windows: "none" },
          ],
        },
      });
      const updatedResponse = yield* request("GET", "/labels/acme%2Funavailable");
      expect(updatedResponse).toMatchObject({
        status: 503,
        body: { code: "usine.unavailable" },
      });
      const setup = yield* harness();
      const latestResponse = yield* setup.request("GET", "/repositories");
      expect(latestResponse).toMatchObject({
        status: 503,
        body: { code: "usine.unavailable" },
      });
    }).pipe(Effect.scoped),
  ));

it("lists at GET /capabilities the supervisor harnesses that saving settings.supervisor admits", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness();
      const capabilities = yield* request("GET", "/capabilities").pipe(
        Effect.flatMap(({ body }) =>
          Schema.decodeUnknownEffect(
            Schema.Struct({ supervisorHarnesses: Schema.Array(Schema.String) }),
          )(body),
        ),
      );
      expect(capabilities.supervisorHarnesses).toEqual(["claude", "codex", "pi", "antigravity"]);
      const Revision = Schema.Struct({ number: Schema.Int });
      const saved = yield* request("GET", "/entities/settings/instance").pipe(
        Effect.flatMap(({ body }) =>
          Schema.decodeUnknownEffect(
            Schema.Struct({ ...Revision.fields, value: Schema.JsonObject }),
          )(body),
        ),
      );
      const { settings } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ settings: Schema.JsonObject }),
      )(saved.value);
      let expected = saved.number;
      for (const harness of catalog.ids) {
        const response = yield* request("PUT", "/entities/settings/instance", {
          expected,
          value: {
            ...saved.value,
            settings: {
              ...settings,
              supervisor: { harness, model: "some-model", effort: "medium" },
            },
          },
        });
        expect(response.status, harness).toBe(
          capabilities.supervisorHarnesses.includes(harness) ? 200 : 422,
        );
        if (response.status === 200)
          expected = (yield* Schema.decodeUnknownEffect(Revision)(response.body)).number;
      }
    }).pipe(Effect.scoped),
  ));

it("serves the billing pools that the server provides at GET /capabilities", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const testPlan = PoolDescriptor.make({
        id: BillingPool.make("testPlan"),
        label: "Test plan",
        billing: "plan",
        windows: "together",
      });
      const { request } = yield* harness(
        Layer.empty,
        Layer.merge(Layer.succeed(BillingPools)([testPlan]), shippedStreamCatalog),
      );
      const response = yield* request("GET", "/capabilities");
      expect(response).toMatchObject({
        status: 200,
        body: {
          pools: [{ id: "testPlan", label: "Test plan", billing: "plan", windows: "together" }],
        },
      });
    }).pipe(Effect.scoped),
  ));

it("serves each stream of the catalog at GET /capabilities, as a plugin declares it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const streams = StreamCatalog.make([
        {
          name: StreamName.make("test.ping"),
          label: "ping",
          settings: Schema.Struct({ every: Schema.Int }),
          settingFields: [{ key: "every", label: "Every", default: 60 }],
          environment: Environment.make({
            types: [],
            variables: [Variable.make({ name: "item", type: TypeReference.make("string") })],
          }),
          condition: "required",
          repository: "source",
          subject: "none",
          labels: false,
          pullRequest: false,
          backfill: false,
          loopKeys: [],
        },
      ]);
      const { request } = yield* harness(
        Layer.empty,
        Layer.merge(catalogPools, streams.pipe(Layer.orDie)),
      );
      const response = yield* request("GET", "/capabilities");
      expect(response).toMatchObject({
        status: 200,
        body: {
          streams: [
            {
              name: "test.ping",
              label: "ping",
              repository: "source",
              subject: "none",
              condition: "required",
              labels: false,
              pullRequest: false,
              backfill: false,
              loopKeys: [],
              settingFields: [{ key: "every", label: "Every", default: 60 }],
              environment: {
                types: [{ name: "RepoContext" }],
                variables: [
                  { name: "repo", type: "RepoContext" },
                  { name: "item", type: "string" },
                ],
              },
            },
          ],
        },
      });
    }).pipe(Effect.scoped),
  ));

it.each(["text"])("collects independent mixed diagnostics from a %s loop draft", (format) =>
  Effect.gen(function* () {
    const { request, store } = yield* harness();
    const value = {
      name: "different-name",
      trigger: { on: "github.issue", if: "item.unknown == 1" },
      agent: "missing",
      body: "{{ }} {{ item.nope }}",
      maxCycles: 0,
      permissions: "invalid",
      step: "run",
      approval: "item.number",
      selector: { _tag: "Some", value: { repos: ["acme/missing"] } },
      priority: { _tag: "Some", value: "true" },
    };
    const text =
      '---\nname: different-name\ntrigger: { on: github.issue, if: "item.unknown == 1" }\nagent: missing\napproval: item.number\npriority: "true"\nmax_cycles: 0\npermissions: invalid\nselector: { repos: [acme/missing] }\n---\n{{ }} {{ item.nope }}';
    const draft = format === "text" ? { text } : { value };
    const checked = yield* request("POST", "/loops/check", {
      name: "acme-project/draft",
      ...draft,
    });
    expect(checked.status).toBe(200);
    expect(checked.body).toMatchObject({
      problems: expect.arrayContaining([
        expect.objectContaining({ path: [format === "text" ? "max_cycles" : "maxCycles"] }),
        expect.objectContaining({ path: ["permissions"] }),
        expect.objectContaining({ path: ["priority"], expression: "true" }),
        expect.objectContaining({ path: ["approval"], expression: "item.number" }),
        expect.objectContaining({ path: ["name"] }),
        expect.objectContaining({ path: ["trigger", "if"], position: expect.any(Number) }),
        expect.objectContaining({ path: ["body"], expression: "item.nope" }),
        expect.objectContaining({
          path: ["body"],
          message: expect.stringContaining("empty expression"),
        }),
        expect.objectContaining({
          path: ["agent"],
          message: expect.stringContaining("Unknown agent"),
        }),
        expect.objectContaining({ path: ["selector", "repos"] }),
      ]),
    });
    const malformedCondition = yield* request("POST", "/loops/check", {
      name: "acme-project/draft",
      ...(format === "text"
        ? { text: text.replace('"item.unknown == 1"', "42") }
        : { value: { ...value, trigger: { on: "github.issue", if: 42 } } }),
    });
    expect(malformedCondition.body).toMatchObject({
      problems: expect.arrayContaining([
        expect.objectContaining({ path: ["trigger", "if"] }),
        expect.objectContaining({ path: ["body"], expression: "item.nope" }),
        expect.objectContaining({ path: ["agent"] }),
      ]),
    });
    if (format === "json") {
      const saved = yield* request("PUT", "/entities/loop/acme-project%2Fdraft", {
        expected: 1,
        value,
      });
      expect(saved.status).toBe(422);
      expect(saved.body).toMatchObject({
        problems: expect.arrayContaining([
          expect.objectContaining({ path: ["maxCycles"] }),
          expect.objectContaining({ path: ["body"], message: expect.stringContaining("nope") }),
          expect.objectContaining({ path: ["agent"] }),
        ]),
      });
    }
    const valid = yield* request("POST", "/loops/check", {
      name: "acme-project/draft",
      text: loopText,
    });
    expect(valid).toEqual({ status: 200, body: { problems: [] } });
    expect((yield* store.read).number).toBe(1);
    const entries = yield* store.list(Option.none());
    expect(entries).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.runPromise),
);

it("preserves lanes across repository casing, scopes project previews, and refuses ambiguous loop names", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request, current } = yield* harness();

      expect((yield* current.get).config.version).toBe(2);
      const response = yield* request("PUT", "/entities/loop/acme-other%2Fimplement", {
        expected: 1,
        text: loopText,
      });
      expect(response).toMatchObject({ status: 200 });
      const currentResponse = yield* request("GET", "");
      expect(currentResponse).toMatchObject({
        status: 200,
        body: {
          projects: [
            { id: "acme-project", repositories: ["acme/project"] },
            { id: "acme-other", repositories: ["acme/other"] },
          ],
        },
      });
      const nextResponse = yield* request("GET", "/entities/loop/implement");
      expect(nextResponse).toMatchObject({ status: 404 });
      const loop = (yield* current.get).loops[0];
      if (loop === undefined) return yield* Effect.die("fixture loop missing");
      const entity = yield* request("GET", "/entities/loop/acme-project%2Fimplement");
      expect(entity).toMatchObject({
        status: 200,
        body: { key: { identifier: "acme-project/implement" } },
      });
      const updatedResponse = yield* request("PUT", "/entities/project/acme-project", {
        expected: 2,
        value: {
          id: "acme-project",
          name: "Renamed",
          repositories: ["Acme/Project"],
          lanes: [{ name: "Ready", sources: [{ label: "ready" }] }],
        },
      });
      expect(updatedResponse).toMatchObject({ status: 200, body: { number: 3 } });
      const decodedValue50 = yield* Schema.encodeEffect(Schema.toCodecJson(LoopFile))(loop);
      const latestResponse = yield* request("POST", "/loops/preview", {
        name: "acme-project/implement",
        value: decodedValue50,
      });
      expect(latestResponse).toMatchObject({
        status: 200,
        body: { repositoriesWithoutItems: ["acme/project"] },
      });
      const repositoryResponse = yield* request("GET", "/entities/repository/acme%2Fproject");
      expect(repositoryResponse).toMatchObject({
        status: 200,
        body: { value: { lanes: [{ name: "Ready" }] } },
      });
      const repository = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ number: ConfigurationRevisionNumber, value: ManagedRepo }),
      )(repositoryResponse.body);
      const valueDecoded1 = yield* Schema.encodeEffect(ManagedRepo)(repository.value);
      const secondResponse = yield* request("PUT", "/entities/repository/acme%2Fproject", {
        expected: repository.number,
        value: {
          ...valueDecoded1,
          lanes: [...(valueDecoded1.lanes ?? []), { name: "Done", sources: [{ label: "done" }] }],
        },
      });
      expect(secondResponse).toMatchObject({ status: 200, body: { number: 4 } });
      const thirdResponse = yield* request("GET", "/entities/project/acme-project");
      expect(thirdResponse).toMatchObject({
        status: 200,
        body: {
          value: {
            lanes: [
              { name: "Ready", sources: [{ label: "ready" }] },
              { name: "Done", sources: [{ label: "done" }] },
            ],
          },
        },
      });
      const fourthResponse = yield* request("PUT", "/entities/project/acme-project", {
        expected: 4,
        value: {
          id: "acme-project",
          name: "Invalid ownership",
          repositories: ["acme/project", "acme/other"],
          lanes: [],
        },
      });
      expect(fourthResponse).toMatchObject({ status: 422 });
    }).pipe(Effect.scoped),
  ));

it("lists at GET /capabilities each bundled stream, with its settings and CEL environment", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness();
      const { body } = yield* request("GET", "/capabilities");
      const capabilities = yield* Schema.decodeUnknownEffect(ConfigurationCapabilitiesView)(body);
      expect(capabilities.streams.map(({ name }) => name)).toEqual([
        "github.issue",
        "github.pr",
        "schedule",
      ]);
      for (const stream of capabilities.streams) {
        // A stream without an environment leaves the loop editor without completion.
        expect(
          stream.environment.variables.map(({ name }) => name),
          stream.name,
        ).toEqual(expect.arrayContaining(["item", "repo"]));
        expect(stream.environment.types.length, stream.name).toBeGreaterThan(0);
      }
      expect(
        capabilities.streams
          .find(({ name }) => name === "schedule")
          ?.settingFields.map(({ key }) => key),
      ).toEqual(["cron", "tz"]);
      expect(capabilities.formKinds).toEqual(expect.arrayContaining(["loop", "worker"]));
      expect(capabilities.formKinds).not.toContain("label");
      expect(capabilities.workerKinds).toEqual(WORKER_KINDS);
      expect(capabilities.keyedProviders).toEqual(
        catalog.providers.providers
          .filter((provider) => provider.accepts("api-key"))
          .map(({ id, label }) => ({ id, label })),
      );
      // A worker's configuration accepts an API key for each provider the form offers.
      for (const { id } of capabilities.keyedProviders) {
        expect(
          Exit.isSuccess(
            Schema.decodeExit(CloudflareLlmProviderKey)({ provider: id, apiKeyEnv: "KEY" }),
          ),
          id,
        ).toBe(true);
        expect(Exit.isSuccess(Schema.decodeExit(ProviderApiKeys)({ [id]: "KEY" })), id).toBe(true);
      }
    }).pipe(Effect.scoped),
  ));

it("checks a draft at POST /entities/:kind/:identifier/draft without storing it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness();
      const draft = (path: string, body: Schema.Json) =>
        request("POST", `/entities/${path}/draft`, body);
      const head = yield* request("GET", "/head");
      const invalid = { name: "local", kind: "local", max_concurrent_attempts: "two" };
      const refused = yield* draft("worker/local", { value: invalid });
      expect(refused).toEqual({
        status: 200,
        body: {
          key: { kind: "worker", identifier: "local" },
          value: invalid,
          text: "name: local\nkind: local\nmax_concurrent_attempts: two\n",
          problems: [expect.objectContaining({ path: ["max_concurrent_attempts"] })],
        },
      });
      const text = "name: local\nkind: local\nmax_concurrent_attempts: 3\n";
      const parsed = yield* draft("worker/local", { text });
      expect(parsed).toMatchObject({
        status: 200,
        body: {
          value: { name: "local", kind: "local", max_concurrent_attempts: 3 },
          text,
          problems: [],
        },
      });
      const broken = yield* draft("worker/local", { text: "name: [local\n" });
      expect(broken).toMatchObject({ status: 200, body: { value: null, text: "name: [local\n" } });
      // A label has no form, and its draft is checked against the label schema.
      const label = yield* draft("label/acme-project%2Fready", {
        value: { name: "ready", color: "red" },
      });
      expect(label).toMatchObject({
        status: 200,
        body: { value: null, problems: [expect.objectContaining({ path: ["color"] })] },
      });
      const after = yield* request("GET", "/head");
      expect(after).toEqual(head);
    }).pipe(Effect.scoped),
  ));

it("returns at GET /templates/:kind/:identifier the draft that a new entity starts from", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness();
      const loop = yield* request("GET", "/templates/loop/acme-project%2Ftriage");
      expect(loop).toMatchObject({
        status: 200,
        body: {
          key: { kind: "loop", identifier: "acme-project/triage" },
          value: { agent: "developer", trigger: { on: "github.issue" } },
          text: expect.stringContaining("agent: developer"),
          problems: [],
        },
      });
      const agent = yield* request("GET", "/templates/agent/beta");
      const brain = { harness: "codex", model: "gpt-6-astra" };
      expect(agent).toMatchObject({ status: 200, body: { value: brain, problems: [] } });
      // A template with an effort would save it as if the member had set it.
      expect(agent.body).not.toHaveProperty("value.effort");
      const worker = yield* request("GET", "/templates/worker/spare");
      expect(worker).toMatchObject({
        status: 200,
        body: { value: { name: "spare", kind: "local", max_concurrent_attempts: 1 }, problems: [] },
      });
      const label = yield* request("GET", "/templates/label/acme-project%2Fready");
      expect(label).toMatchObject({
        status: 200,
        body: { value: null, text: 'name: ready\ncolor: "808080"\n', problems: [] },
      });
    }).pipe(Effect.scoped),
  ));

it("returns a revision's text, and YAML of the stored JSON for a loop that current rules refuse", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request, sql } = yield* harness(undefined, undefined, "sqlite");
      // An earlier version stored the loop with outcome labels, which current rules refuse.
      yield* sql`UPDATE usine_configuration_entities SET value = json_set(value, '$.value.outcomeLabels', json('["review"]')) WHERE key = 'loop:acme-project/implement'`;
      const rewritten = yield* request("PUT", "/entities/loop/implement", {
        expected: 1,
        text: loopText,
      });
      expect(rewritten.status).toBe(200);
      const response = yield* request("GET", "/revisions/2");
      expect(response).toMatchObject({
        status: 200,
        body: {
          changes: [
            {
              key: { kind: "loop", identifier: "acme-project/implement" },
              afterText: expect.stringContaining("Implement."),
            },
          ],
        },
      });
      const { changes } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ changes: Schema.Array(Schema.Struct({ beforeText: Schema.String })) }),
      )(response.body);
      // The stored JSON as YAML, which keeps the field that the loop file no longer takes.
      expect(changes[0]?.beforeText).toContain("outcomeLabels:\n  - review");

      const first = yield* request("GET", "/revisions/1?project=acme-other");
      const { changes: other } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          changes: Schema.Array(
            Schema.Struct({ key: ConfigurationEntityKey, afterText: Schema.String }),
          ),
        }),
      )(first.body);
      expect(other.map(({ key }) => key.key).sort()).toEqual([
        "project:acme-other",
        "repository:acme/other",
      ]);
      expect(other.find(({ key }) => key.kind === "repository")?.afterText).toContain(
        "name: acme/other",
      );
    }).pipe(Effect.scoped),
  ));
