import { localUrl } from "../deployment.ts";
import { ChildProcessSpawner } from "effect/process";
import type { InstanceDirectory } from "@usine/core/instance";
import { ReleaseVersion, UpgradeRecord } from "@usine/core/upgrade";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import { runCommand } from "../command.ts";
import { realPathOrSelf, SERVER_PACKAGE } from "../instance/manifest.ts";
import type { InstanceRecord } from "../instance/record.ts";
import { SystemdUnit, systemctl } from "../instance/systemd.ts";
import { LaunchdService, launchctl, launchdPlist, launchdState } from "../instance/launchd.ts";
import { type ServiceError, supervisingService, serviceState } from "../instance/service.ts";
import { dependenciesOf, resolveVersion } from "../registry.ts";
import { UpgradeError, type UpgradePlatform } from "./control.ts";
import type { UpgradeAcceptance } from "./hold.ts";

const failure = (error: { readonly message: string }) =>
  UpgradeError.make({ message: error.message });
const serviceFailure = (error: ServiceError) =>
  UpgradeError.make({
    message: `${error.command} failed: ${error.reason}`,
  });
const isInstalling = ({ status }: UpgradeRecord) => status === "installing";
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export const systemUpgradePlatform = Effect.fn("Server.systemUpgradePlatform")(function* (
  directory: InstanceDirectory,
  record: InstanceRecord,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const provideSpawner = Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner);
  const unit = yield* supervisingService(record).pipe(Effect.mapError(serviceFailure));
  const script = yield* realPathOrSelf(record.launch.script);
  const suffix = "/lib/node_modules/@usine/server/dist/main.js";
  if (Option.isNone(unit) || !script.endsWith(suffix))
    return Option.none<UpgradePlatform & UpgradeAcceptance>();
  const prefix = script.slice(0, -suffix.length);
  const service = unit.value;
  const launchd = Schema.is(LaunchdService)(service);
  const helperUnit = launchd
    ? LaunchdService.make(`${service}-upgrade`)
    : SystemdUnit.make(`${service.slice(0, -".service".length)}-upgrade.service`);
  const previous = yield* Schema.decodeEffect(ReleaseVersion)(record.version).pipe(
    Effect.mapError(failure),
  );
  const fs = yield* FileSystem.FileSystem;
  const folder = path.join(directory, ".usine", "upgrade");
  const resultPath = path.join(folder, "result.json");
  const unacceptedPath = path.join(folder, "unaccepted");
  const checkDependencies = Effect.fn("Server.checkUpgradeDependencies")(
    function* (target: ReleaseVersion) {
      yield* Effect.annotateCurrentSpan({ previous, target });
      const pending: Array<readonly [string, string]> = [[SERVER_PACKAGE, target]];
      const checked = new Set<string>();
      for (const [name, spec] of pending) {
        const key = `${name}@${spec}`;
        if (checked.has(key)) continue;
        checked.add(key);
        const version = yield* resolveVersion(directory, name, spec);
        const dependencies = yield* dependenciesOf(directory, name, version);
        pending.push(
          ...Object.entries(dependencies).filter(([name]) => name.startsWith("@usine/")),
        );
      }
      yield* Effect.logInfo("Server upgrade dependencies are available", {
        previous,
        target,
        packages: checked.size,
      });
    },
    Effect.catchTag("PackageLookupError", (error) =>
      Effect.logInfo("Server upgrade waits for registry packages", {
        package: error.packageName,
        spec: error.spec,
        reason: error.reason,
      }).pipe(
        Effect.andThen(
          UpgradeError.make({
            message: `Waiting for ${error.packageName}@${error.spec} on the registry: ${error.reason}`,
          }),
        ),
      ),
    ),
  );
  const readOutcome = Effect.gen(function* () {
    if (!(yield* fs.exists(resultPath))) return Option.none<UpgradeRecord>();
    const contents = yield* fs.readFileString(resultPath);
    const upgradeRecord = yield* Schema.decodeEffect(Schema.fromJsonString(UpgradeRecord))(
      contents,
      { onExcessProperty: "error" },
    );
    return Option.some(upgradeRecord);
  }).pipe(Effect.mapError(failure));
  // While a unit deactivates, its ExecStopPost can still stop, restore, and start the server.
  const helperRuns = serviceState(helperUnit).pipe(
    Effect.mapBoth({
      onSuccess: ({ active }) => ["active", "activating", "deactivating"].includes(active),
      onFailure: serviceFailure,
    }),
  );
  const outcome = Effect.gen(function* () {
    const result = yield* readOutcome;
    if (!Option.exists(result, isInstalling) || (yield* helperRuns)) return result;
    // The helper can record its result and exit after the first read.
    const final = yield* readOutcome;
    return Option.map(final, (upgradeRecord) =>
      isInstalling(upgradeRecord)
        ? UpgradeRecord.make({
            ...upgradeRecord,
            status: "failed",
            reason:
              "The upgrade helper stopped before recording an outcome. Check its service output, then restart usine: until then, a new version that it didn't accept starts no attempt.",
          })
        : upgradeRecord,
    );
  });
  const unaccepted = Effect.gen(function* () {
    if (!(yield* fs.exists(unacceptedPath))) return Option.none<string>();
    const version = yield* fs.readFileString(unacceptedPath);
    return Option.some(version.trim());
  }).pipe(Effect.mapError(failure));
  const helperPlist = Schema.is(LaunchdService)(helperUnit) ? yield* launchdPlist(helperUnit) : "";
  const preflight = Effect.fn("Server.upgradePreflight")(function* () {
    yield* Effect.annotateCurrentSpan({ previous, unit: service, helperUnit, prefix });
    if (Schema.is(LaunchdService)(helperUnit)) {
      const loaded = yield* launchdState(helperUnit).pipe(Effect.mapError(serviceFailure));
      if (Option.isNone(loaded)) {
        return yield* UpgradeError.make({
          message: `Load ${helperUnit} from ${helperPlist} before upgrading. See the macOS hosting guide.`,
        });
      }
    } else {
      const loaded = yield* systemctl(helperUnit, ["show", "--property=LoadState", "--value"]).pipe(
        Effect.mapError(serviceFailure),
      );
      if (loaded.trim() !== "loaded") {
        return yield* UpgradeError.make({
          message: `Install ${helperUnit} and its polkit rule before upgrading. See the server setup guide.`,
        });
      }
    }
    // The helper records a good upgrade before it archives the backup.
    if (yield* helperRuns) {
      return yield* UpgradeError.make({
        message: `${helperUnit} still archives the backup of the last upgrade, or recovers from it. Request the upgrade again once it is done.`,
      });
    }
    if (launchd) {
      yield* runCommand(
        "bash",
        [
          "-c",
          'for executable in stat df find sort; do "$executable" --version >/dev/null || exit 1; done',
        ],
        directory,
        "10 seconds",
      ).pipe(
        Effect.mapError(() =>
          UpgradeError.make({
            message:
              "Managed macOS upgrades require GNU coreutils and findutils on the service PATH. See the macOS hosting guide.",
          }),
        ),
      );
    }
    yield* runCommand(
      "bash",
      [
        "-c",
        'for executable in node npm curl timeout flock stat df find sort; do command -v "$executable" >/dev/null || { printf "Missing required executable: %s\\n" "$executable" >&2; exit 1; }; done',
      ],
      directory,
      "10 seconds",
    ).pipe(Effect.mapError(({ reason }) => UpgradeError.make({ message: reason })));
  });
  const plist = Schema.is(LaunchdService)(service) ? yield* launchdPlist(service) : "";
  const launch = Effect.fn("Server.launchUpgradeHelper")(function* (target: ReleaseVersion) {
    yield* Effect.annotateCurrentSpan({ previous, target, unit: service, prefix });
    yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
    const helperPath = yield* path.fromFileUrl(new URL("./helper.sh", import.meta.url));
    const helper = yield* fs.readFileString(helperPath);
    const adapter = launchd
      ? yield* path
          .fromFileUrl(new URL("./launchd.sh", import.meta.url))
          .pipe(Effect.flatMap((file) => fs.readFileString(file)))
      : "";
    const helperScript = (mode: "upgrade" | "recover") => {
      const variables = Object.entries({
        mode,
        folder,
        previous,
        target,
        prefix,
        unit: service,
        service_manager: launchd ? "launchd" : "systemd",
        plist,
        port: String(record.launch.port),
        api_url: localUrl(record.launch),
      })
        .map(([key, value]) => `${key}=${quote(value)}`)
        .join("\n");
      return `${variables}\n${adapter}\n${helper}`;
    };
    yield* fs.writeFileString(path.join(folder, "run.sh"), helperScript("upgrade"), {
      mode: 0o700,
    });
    // A separate file for the unit's ExecStopPost: the run.sh of an earlier release has no mode, so
    // it would run the upgrade a second time. launchd has no such hook.
    if (!launchd)
      yield* fs.writeFileString(path.join(folder, "recover.sh"), helperScript("recover"), {
        mode: 0o700,
      });
    // An earlier rollback that failed leaves this file, and recover.sh would restore its old backup.
    const restorePending = path.join(folder, "restore-pending");
    if (yield* fs.exists(restorePending)) {
      yield* fs.remove(restorePending, { force: true });
      yield* Effect.logInfo("Removed the unfinished rollback of an earlier upgrade", {
        previous,
        target,
        unit: service,
      });
    }
    const serializedRecord = yield* Schema.encodeEffect(Schema.fromJsonString(UpgradeRecord))(
      UpgradeRecord.make({ previous, target, status: "installing" }),
    ).pipe(Effect.orDie);
    yield* fs.writeFileString(resultPath, serializedRecord, { mode: 0o600 });
    if (Schema.is(LaunchdService)(helperUnit)) {
      yield* launchctl(helperUnit, ["kickstart", helperUnit]).pipe(Effect.mapError(serviceFailure));
    } else {
      yield* systemctl(helperUnit, ["start", "--no-block"]).pipe(Effect.mapError(serviceFailure));
    }
    yield* Effect.logInfo("Started the independent upgrade helper", {
      previous,
      target,
      unit: helperUnit,
      prefix,
    });
  }, Effect.mapError(failure));
  return Option.some({
    checkDependencies: (target) =>
      checkDependencies(target).pipe(Effect.annotateLogs({ previous, target }), provideSpawner),
    preflight: preflight().pipe(provideSpawner),
    outcome: outcome.pipe(provideSpawner),
    unaccepted,
    recover: fs.remove(unacceptedPath, { force: true }).pipe(Effect.mapError(failure)),
    launch: (target) => launch(target).pipe(provideSpawner),
    lookup: (channel) =>
      resolveVersion(directory, SERVER_PACKAGE, channel).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ReleaseVersion)),
        Effect.mapError(failure),
        provideSpawner,
      ),
  } satisfies UpgradePlatform & UpgradeAcceptance);
});
