import { localUrl } from "../deployment.ts";
import type { InstanceDirectory } from "@usine/core/instance";
import { ReleaseVersion } from "@usine/core/upgrade";
import { OperatorApi } from "@usine/api/operator";
import { UpgradeRequest } from "@usine/api/upgrade";
import { Console, Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { readAdminToken } from "../auth/local.ts";
import { HttpApiClient } from "effect/http-api";
import type { UpgradeCommand } from "../cli.ts";
import { compareVersions, SERVER_PACKAGE } from "../instance/manifest.ts";
import type { InstanceRecord } from "../instance/record.ts";
import { resolveVersion } from "../registry.ts";
import { UpgradeError } from "./control.ts";
import { olderVersionRefusal } from "./older.ts";

export const requestSystemUpgrade = Effect.fn("Cli.requestSystemUpgrade")(
  function* (directory: InstanceDirectory, record: InstanceRecord, command: UpgradeCommand) {
    const token = yield* readAdminToken(directory);
    const client = yield* HttpApiClient.make(OperatorApi, {
      transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
      baseUrl: localUrl(record.launch),
    });
    const status = yield* client.operator.upgradeStatus({});
    const spec = Option.getOrElse(command.version, () => status.channel);
    const target = yield* resolveVersion(directory, SERVER_PACKAGE, spec).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ReleaseVersion)),
    );
    yield* Console.log(`Running ${record.version}; ${spec}: ${target}.`);
    const refusal = Option.isSome(command.version)
      ? Option.flatMap(Schema.decodeOption(ReleaseVersion)(record.version), (installed) =>
          olderVersionRefusal(target, installed),
        )
      : Option.none<string>();
    if (Option.isSome(refusal)) {
      yield* Effect.logInfo("Refusing an older requested release", {
        directory,
        spec,
        target,
        previous: record.version,
      });
      if (command.check) return yield* Console.log(refusal.value);
      return yield* UpgradeError.make({ message: refusal.value });
    }
    if (command.check) return;
    if (Option.isNone(command.version) && compareVersions(target, record.version) <= 0) {
      yield* Console.log("The server is up to date.");
      return;
    }
    yield* client.operator.requestUpgrade({
      payload: UpgradeRequest.make({
        timing: command.options.wait ? "idle" : "now",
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
