import { ConfigurationRevisionPage } from "@usine/api/configuration";
import {
  ConfigurationChange,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
} from "@usine/config/configuration";
import { GitHubUserId, ProjectScope, RequestPermissions, RoleBinding } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import { Effect, Layer, Option, Schema } from "effect";
import { expect, it } from "vitest";
import { harness, importedLoop } from "./support.ts";

/** Catches links of History that follow the running instance, which misses these changes. */
it("lists the entities that the store still has while an import waits for a restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request, store, current } = yield* harness(undefined, undefined, "sqlite");
      const key = (kind: "loop" | "plugin", identifier: string) =>
        ConfigurationEntityKey.make({ kind, identifier: ConfigurationEntityId.make(identifier) });
      const { key: implement, value: loop } = yield* importedLoop(store);
      const nightly = key("loop", "acme-project/nightly");
      const sync = key("plugin", "sync");
      yield* store.commit({
        expected: ConfigurationRevisionNumber.make(1),
        actor: Option.none(),
        message: Option.none(),
        changes: [
          ConfigurationChange.make({
            key: implement,
            before: Option.some(loop),
            after: Option.none(),
          }),
          ConfigurationChange.make({
            key: nightly,
            before: Option.none(),
            after: Option.some({ ...loop, name: nightly.identifier }),
          }),
          ConfigurationChange.make({
            key: sync,
            before: Option.none(),
            after: Option.some({ package: "@acme/sync" }),
          }),
        ],
      });
      const refusal = yield* Effect.flip(current.reload);
      expect(refusal._tag).toBe("RestartRequiredError");

      const { body } = yield* request("GET", "/revisions");
      const { revisions } = yield* Schema.decodeUnknownEffect(
        Schema.toCodecJson(ConfigurationRevisionPage),
      )(body);
      const existing = revisions.map((revision) =>
        revision.existing.map(({ key, project }) => [key.key, project]),
      );
      expect(existing[0]).toHaveLength(2);
      expect(existing[0]).toEqual(
        expect.arrayContaining([
          [nightly.key, "acme-project"],
          [sync.key, null],
        ]),
      );
      expect(existing[1]).toContainEqual(["project:acme-project", "acme-project"]);
      expect(existing[1]).not.toContainEqual([implement.key, "acme-project"]);
    }).pipe(Effect.scoped),
  ));

/**
 * Catches a History without its links, or without its revisions, when the stored configuration has
 * a loop that the store quarantines or an agent that it can't read.
 */
it("a viewer's history has a quarantined loop, also when an agent is unreadable", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const grants = RoleBinding.make({
        name: "viewer",
        member: GitHubUserId.make(1),
        role: "viewer",
        scope: ProjectScope.make({ project: ProjectId.make("acme-project") }),
      }).permissions;
      const { request, store, sql } = yield* harness(
        Layer.succeed(RequestPermissions, grants),
        undefined,
        "sqlite",
      );
      const { key, value: loop } = yield* importedLoop(store);
      yield* store.commit({
        expected: ConfigurationRevisionNumber.make(1),
        actor: Option.none(),
        message: Option.none(),
        changes: [
          ConfigurationChange.make({
            key,
            before: Option.some(loop),
            after: Option.some({ ...loop, body: "Implement carefully." }),
          }),
        ],
      });
      const history = {
        status: 200,
        body: {
          revisions: [
            {
              number: 2,
              existing: [
                {
                  key: { kind: "loop", identifier: "acme-project/implement" },
                  project: "acme-project",
                },
              ],
            },
          ],
        },
      };
      yield* sql`UPDATE usine_configuration_entities SET value = json_set(value, '$.value.outcomeLabels', json('["review"]')) WHERE key = 'loop:acme-project/implement'`;
      const entity = yield* request("GET", "/entities/loop/acme-project%2Fimplement");
      expect(entity).toMatchObject({ status: 200, body: { quarantine: {} } });
      const quarantined = yield* request("GET", "/revisions");
      expect(quarantined).toMatchObject(history);

      yield* sql`UPDATE usine_configuration_entities SET value = json_set(value, '$.value.options.effort', '') WHERE key = 'agent:developer'`;
      expect((yield* request("GET", "/entities/loop/acme-project%2Fimplement")).status).toBe(500);
      const unreadable = yield* request("GET", "/revisions");
      expect(unreadable).toMatchObject(history);
    }).pipe(Effect.scoped),
  ));
