import type { InstanceDirectory } from "@usine/core/instance";
import { ReleaseVersion } from "@usine/core/upgrade";
import { OperatorApi } from "@usine/api/operator";
import { UpgradeRequest } from "@usine/api/upgrade";
import { Console, Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { readAdminToken } from "../auth/local.ts";
import { HttpApiClient } from "effect/http-api";
import { packageVersion, type UpgradeCommand } from "../cli.ts";
import { ApiVersionHeader } from "@usine/api/versions";
import { compareVersions, SERVER_PACKAGE } from "../instance/manifest.ts";
import type { InstanceRecord } from "../instance/record.ts";
import { resolveVersion } from "../registry.ts";
import { UpgradeError } from "./control.ts";

export const requestSystemUpgrade = Effect.fn("Cli.requestSystemUpgrade")(
  function* (directory: InstanceDirectory, record: InstanceRecord, command: UpgradeCommand) {
    const token = yield* readAdminToken(directory);
    const release = yield* packageVersion();
    const client = yield* HttpApiClient.make(OperatorApi, {
      transformClient: HttpClient.mapRequest((request) =>
        request.pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.setHeader(ApiVersionHeader, release),
        ),
      ),
      baseUrl: `http://127.0.0.1:${record.launch.port}`,
    });
    const status = yield* client.operator.upgradeStatus({});
    const spec = Option.getOrElse(command.version, () => status.channel);
    const target = yield* resolveVersion(directory, SERVER_PACKAGE, spec).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ReleaseVersion)),
    );
    yield* Console.log(`Running ${record.version}; ${spec}: ${target}.`);
    if (command.check) return;
    if (Option.isNone(command.version) && compareVersions(target, record.version) <= 0) {
      yield* Console.log("The server is up to date.");
      return;
    }
    yield* client.operator.requestUpgrade({
      payload: UpgradeRequest.make({
        timing: command.options.force ? "now" : "idle",
        version: Option.some(target),
      }),
    });
    const output = Option.isSome(record.launchdService)
      ? ".usine/upgrade/helper.log"
      : "the upgrade service journal";
    yield* Console.log(`Upgrade to ${target} requested. Follow progress in Settings or ${output}.`);
  },
  Effect.mapError((error) => UpgradeError.make({ message: error.message })),
);
