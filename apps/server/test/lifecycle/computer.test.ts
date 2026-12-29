// @module-tag timing
import { assert, describe, it } from "@effect/vitest";
import { OperatorApi } from "@usine/api/operator";
import { administratorPermissions } from "@usine/core/access";
import type { InstanceDirectory } from "@usine/core/instance";
import { localSqliteLayer } from "@usine/engine/local-sqlite";
import { ComputerStore } from "@usine/orchestrator/computers";
import { sqliteComputerStoreLayer } from "@usine/orchestrator/computers/sqlite";
import {
  Clock,
  DateTime,
  Effect,
  FileSystem,
  flow,
  Layer,
  Option,
  Redacted,
  Schedule,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { randomSecret, secretHash } from "../../src/auth/crypto.ts";
import { InstanceToken, TokenId, TokenName } from "../../src/auth/model.ts";
import { sqliteAuthLayer } from "../../src/auth/sqlite.ts";
import { AuthStore } from "../../src/auth/store.ts";
import { SERVER_HOST } from "../../src/cli.ts";
import { instanceFiles } from "../../src/instance/record.ts";
import { probeInstance } from "../../src/instance/state.ts";
import { alice } from "../auth/fixture.ts";
import { computer, connected, laptopId } from "../computer/fixture.ts";
import { freePort } from "../support/port.ts";
import {
  appEnvironment,
  instanceFolder,
  pids,
  registerLifecycleCleanup,
  runCli,
  SCENARIO_TIMEOUT_MS,
  services,
} from "./support.ts";

registerLifecycleCleanup();

/** Makes alice a member of the instance that never started, and returns a device token of hers. */
const enroll = Effect.fn("test.enroll")(function* (directory: InstanceDirectory) {
  const secret = randomSecret();
  yield* Effect.gen(function* () {
    const store = yield* AuthStore;
    const now = yield* Clock.currentTimeMillis;
    yield* store.add(alice, false);
    yield* store.issue(
      InstanceToken.make({
        id: TokenId.make("laptop-token"),
        memberId: alice.id,
        name: TokenName.make("alice's laptop"),
        hash: secret.pipe(Redacted.value, secretHash),
        createdAt: now,
        lastUsedAt: now,
        expiresAt: now + 3_600_000,
        scopes: administratorPermissions,
        kind: "device",
      }),
    );
  }).pipe(Effect.provide(sqliteAuthLayer.pipe(Layer.provide(localSqliteLayer(directory)))));
  return secret;
});

/** When the stopped instance last heard from alice's laptop. */
const lastSeen = (directory: InstanceDirectory) =>
  Effect.gen(function* () {
    const store = yield* ComputerStore;
    const stored = yield* store.get(alice.id, laptopId);
    assert(Option.isSome(stored), "the instance stored the computer");
    return DateTime.toEpochMillis(stored.value.lastSeen);
  }).pipe(
    Effect.provide(sqliteComputerStoreLayer.pipe(Layer.provide(localSqliteLayer(directory)))),
  );

describe("an instance with a linked computer", { timeout: SCENARIO_TIMEOUT_MS }, () => {
  // Catches a stop that closes the stores before the link, which then loses the last connection.
  it.live(
    "stops without an error, stores its last connection, and links it after the restart",
    () =>
      Effect.gen(function* () {
        const directory = instanceFolder();
        const fs = yield* FileSystem.FileSystem;
        for (const folder of ["agents", "loops", ".usine"])
          yield* fs.makeDirectory(`${directory}/${folder}`);
        yield* fs.writeFileString(`${directory}/usine.yaml`, "version: 1\nrepos: []\n");
        const token = yield* enroll(directory);
        const port = yield* freePort;
        const origin = `http://${SERVER_HOST}:${port}`;
        const start = Effect.gen(function* () {
          yield* runCli(
            directory,
            ["up", "--detach", "--port", String(port), "--allow-volatile-instance"],
            appEnvironment(),
          );
          const state = yield* probeInstance(directory);
          assert(state._tag === "Running");
          pids.add(state.record.pid);
        });
        const client = yield* HttpApiClient.make(OperatorApi, {
          // The instance answers HTTP 503 between the start that `usine up` reports and its routes.
          transformClient: flow(
            HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
            HttpClient.retryTransient({ schedule: Schedule.spaced("50 millis") }),
          ),
          baseUrl: origin,
        });

        yield* start;
        const laptop = yield* computer;
        yield* laptop.start(origin, token);
        yield* connected(client);

        const stoppedAt = yield* Clock.currentTimeMillis;
        yield* runCli(directory, ["stop"]);
        const log = yield* fs.readFileString(instanceFiles(directory).log);
        const problems = log
          .split("\n")
          .filter((line) => line.includes("] ERROR ") || line.includes("computer link"));
        assert.deepStrictEqual(problems, []);
        assert.include(log, "Computer disconnected");
        const seenAt = yield* lastSeen(directory);
        assert.isAtLeast(seenAt, stoppedAt, "the stop stored the last connection");

        // The process of the computer is the same one, with the token that it read at its start.
        yield* start;
        yield* connected(client);
        yield* runCli(directory, ["stop"]);
      }).pipe(Effect.scoped, Effect.provide(services)),
  );
});
