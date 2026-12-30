import {
  ConfigurationChange,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  configurationEntities,
  ConfigurationRevisionNumber,
} from "@usine/config/configuration";
import { Effect, Option, type Schema } from "effect";
import { expect, it } from "vitest";
import { harness, importedLoop } from "./support.ts";

/** Catches a preview that forgets the worker targets of the loops that the store doesn't run. */
it("previews a loop while a stored loop that isn't run keeps another agent off a worker", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request, store, sql } = yield* harness(undefined, undefined, "sqlite");
      const { key, value: loop } = yield* importedLoop(store);
      const { instance } = yield* store.read;
      const agent = Option.match(instance, {
        onNone: () => [],
        onSome: configurationEntities,
      }).find((entity) => entity.key.kind === "agent");
      const added = (
        kind: ConfigurationEntityKey["kind"],
        identifier: string,
        value: Schema.JsonObject,
      ) =>
        ConfigurationChange.make({
          key: ConfigurationEntityKey.make({
            kind,
            identifier: ConfigurationEntityId.make(identifier),
          }),
          before: Option.none(),
          after: Option.some({ ...value, name: identifier }),
        });
      yield* store.commit({
        expected: ConfigurationRevisionNumber.make(1),
        actor: Option.none(),
        message: Option.none(),
        changes: [
          added("worker", "dedicated", {
            kind: "ssh",
            max_concurrent_attempts: 1,
            destination: "dedicated.example",
            root: "/srv/usine",
            gateway: {
              domain: "gw.internal",
              destination: "usine-gateway",
              admin_token_env: "USINE_GATEWAY_ADMIN_TOKEN",
              llm_providers: ["openai-responses", "opencode-go"],
            },
          }),
          // The local worker doesn't admit this agent, so only its loop makes it valid.
          added("agent", "go", {
            ...Object(agent?.value),
            harness: "opencode",
            model: "opencode-go/glm-5.3",
          }),
          added("loop", "acme-project/go", { ...loop, agent: "go", workers: ["dedicated"] }),
        ],
      });
      // The store no longer runs a loop with this key, as when the loop's plugin isn't loaded.
      yield* sql`UPDATE usine_configuration_entities SET value = json_set(value, '$.value.outcomeLabels', json('["review"]')) WHERE key = 'loop:acme-project/go'`;

      const preview = yield* request("POST", "/loops/preview", {
        name: key.identifier,
        value: loop,
      });
      expect(preview).toMatchObject({
        status: 200,
        body: { repositoriesWithoutItems: ["acme/project"] },
      });
    }).pipe(Effect.scoped),
  ));
