// This Node boundary needs synchronous filesystem operations that FileSystem does not expose.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { renameSync, writeFileSync } from "node:fs";
// instanceFiles synchronously builds paths for signal listeners and CLI callers.
// @effect-diagnostics-next-line nodeBuiltinImport:off
import { join } from "node:path";
import { type Brand, Effect, FileSystem, Option, Schema } from "effect";
import { deploymentFields, ServerOrigin } from "../deployment.ts";
import { DEFAULT_LOG_LEVEL, Port, type UpCommand, UpLogLevel } from "../cli.ts";
import { LaunchdService } from "./launchd.ts";
import { SystemdUnit } from "./systemd.ts";

/** An operating system process ID. */
export const ProcessId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand("ProcessId"));
export type ProcessId = typeof ProcessId.Type;

/** The command that started a `usine up`, which `usine restart` runs again. */
export class InstanceLaunch extends Schema.Class<
  InstanceLaunch,
  Brand.Brand<"@usine/server/instance/record/InstanceLaunch">
>("@usine/server/InstanceLaunch")({
  /** The Node.js binary, from `process.execPath`. */
  node: Schema.NonEmptyString,
  /** The Node.js options, from `process.execArgv`. */
  nodeOptions: Schema.Array(Schema.String),
  /** The CLI entry point, from `process.argv[1]`. */
  script: Schema.NonEmptyString,
  port: Port,
  ...deploymentFields,
  /** The origin of `--origin`, which a record omits without one. */
  origin: Schema.OptionFromOptionalKey(ServerOrigin).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none<ServerOrigin>())),
  ),
  /** Decodes as `Info` from a record that a `usine up` without `--log-level` wrote. */
  logLevel: UpLogLevel.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_LOG_LEVEL))),
  allowVolatileInstance: Schema.Boolean,
}) {}

/**
 * Returns how this process was started with the settings of `command`. Dies without
 * `process.argv[1]`, which a CLI always has.
 */
export const currentLaunch = ({
  port,
  origin,
  logLevel,
  allowVolatileInstance,
  host,
  uiUrl,
  web,
  noWeb,
  allowInsecureHttp,
}: UpCommand) =>
  Schema.decodeUnknownEffect(Schema.NonEmptyString)(process.argv[1]).pipe(
    Effect.map((script) =>
      InstanceLaunch.make({
        node: process.execPath,
        nodeOptions: process.execArgv,
        script,
        port,
        origin,
        host,
        uiUrl,
        web,
        noWeb,
        allowInsecureHttp,
        logLevel,
        allowVolatileInstance,
      }),
    ),
    Effect.orDie,
  );

/**
 * The running `usine up` of an instance folder, as written to `.usine/instance.json`. A newer CLI
 * reads the record that an older engine wrote, so a field added after the first version decodes
 * with a default.
 */
export class InstanceRecord extends Schema.Class<
  InstanceRecord,
  Brand.Brand<"@usine/server/instance/record/InstanceRecord">
>("@usine/server/InstanceRecord")({
  pid: ProcessId,
  /** The `@usine/server` version of the process. */
  version: Schema.NonEmptyString,
  startedAt: Schema.DateTimeUtcFromString,
  launch: InstanceLaunch,
  /**
   * The systemd service whose cgroup the process is in, which a record omits outside one. The CLI
   * stops and starts the service with `systemctl` if systemd reports the process as its main one.
   */
  systemdUnit: Schema.OptionFromOptionalKey(SystemdUnit).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none<SystemdUnit>())),
  ),
  launchdService: Schema.OptionFromOptionalKey(LaunchdService).pipe(
    Schema.withConstructorDefault(Effect.succeed(Option.none<LaunchdService>())),
  ),
  /**
   * Whether the process has its port and is about to return HTTP 200 for `GET /api/version`. While
   * it is `false`, HTTP 200 on that port comes from another process. Absent from the record of a
   * usine version that doesn't write it.
   */
  answering: Schema.optionalKey(Schema.Boolean),
  /** When the process received its first `SIGINT` or `SIGTERM`. */
  stoppingSince: Schema.optionalKey(Schema.DateTimeUtcFromString),
}) {}

/** `.usine/instance.json` exists but doesn't decode as an `InstanceRecord`. */
export class InstanceRecordError extends Schema.TaggedError<
  InstanceRecordError,
  Brand.Brand<"@usine/server/instance/record/InstanceRecordError">
>("@usine/server/InstanceRecordError")("InstanceRecordError", {
  path: Schema.String,
  reason: Schema.String,
}) {}

/** The files that a `usine up` keeps in the instance's `.usine` folder. */
export interface InstanceFiles {
  readonly folder: string;
  readonly lock: string;
  /** Held by a command while it changes the installed plugins. */
  readonly pluginsLock: string;
  /** The process ID alone, for shell use such as `kill -HUP "$(cat .usine/instance.pid)"`. */
  readonly pid: string;
  readonly record: string;
  /** The output of an instance that `usine up --detach` or `usine restart` started. */
  readonly log: string;
  /** The backups that `usine upgrade` and the start before a migration write. */
  readonly backups: string;
  /** The backups that the starts before a migration wrote. */
  readonly migrationBackups: string;
  /** The folder of the managed upgrade helper. */
  readonly upgrade: string;
  /** The instance's ID, which every `usine up` of the folder reuses. */
  readonly id: string;
  /** Names the process whose next stop waits for its running attempts. */
  readonly waitForAttempts: string;
  /** The runs whose attempts the last stopped process left unfinished. */
  readonly unfinished: string;
}

export const instanceFiles = (directory: string): InstanceFiles => {
  const folder = join(directory, ".usine");
  return {
    folder,
    lock: join(folder, "instance.lock"),
    pluginsLock: join(folder, "plugins.lock"),
    pid: join(folder, "instance.pid"),
    record: join(folder, "instance.json"),
    log: join(folder, "usine.log"),
    backups: join(folder, "backups"),
    migrationBackups: join(folder, "migration-backups.json"),
    upgrade: join(folder, "upgrade"),
    id: join(folder, "instance-id"),
    waitForAttempts: join(folder, "wait-for-attempts"),
    unfinished: join(folder, "unfinished-attempts.json"),
  };
};

const RecordFromJson = Schema.fromJsonString(InstanceRecord, { space: 2 });

const encodeRecord = (record: InstanceRecord) =>
  Schema.encodeEffect(RecordFromJson)(record).pipe(Effect.map((json) => `${json}\n`));

/**
 * Writes the record through a temporary file and a rename, so that readers never see a partial
 * file.
 */
export const writeRecord = Effect.fn("Instance.writeRecord")(function* (
  files: InstanceFiles,
  record: InstanceRecord,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const staging = `${files.record}.${record.pid}`;
  const encodedRecord = yield* encodeRecord(record);
  yield* fileSystem.writeFileString(staging, encodedRecord, { mode: 0o600 });
  yield* fileSystem.rename(staging, files.record);
});

/**
 * Writes the record as `writeRecord` does, but synchronously, for use in a signal listener. Throws
 * on failure.
 */
export const writeRecordSync = (files: InstanceFiles, record: InstanceRecord): void => {
  const staging = `${files.record}.${record.pid}`;
  // The signal listener writes the already validated record synchronously.
  // @effect-diagnostics-next-line schemaSync:off
  const encoded = Schema.encodeSync(RecordFromJson)(record);
  writeFileSync(staging, `${encoded}\n`, { mode: 0o600 });
  renameSync(staging, files.record);
};

/** Reads `.usine/instance.json`, or returns `None` if it doesn't exist. */
export const readRecord = Effect.fn("Instance.readRecord")(function* (files: InstanceFiles) {
  const fileSystem = yield* FileSystem.FileSystem;
  const failure = (reason: string) => InstanceRecordError.make({ path: files.record, reason });
  if (!(yield* fileSystem.exists(files.record).pipe(Effect.mapError((e) => failure(e.message))))) {
    return Option.none<InstanceRecord>();
  }
  const text = yield* fileSystem
    .readFileString(files.record)
    .pipe(Effect.mapError((error) => failure(error.message)));
  const instanceRecord = yield* Schema.decodeEffect(RecordFromJson)(text).pipe(
    Effect.mapError((error) => failure(error.message)),
  );
  return Option.some(instanceRecord);
});

const PidFromText = Schema.Trim.pipe(
  Schema.decodeTo(Schema.FiniteFromString),
  Schema.decodeTo(ProcessId),
);

/** Reads the process ID in `.usine/instance.pid`, or returns `None` if it's absent or invalid. */
export const readPid = Effect.fn("Instance.readPid")(function* (files: InstanceFiles) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(files.pid).pipe(
    Effect.map(Schema.decodeUnknownOption(PidFromText)),
    Effect.orElseSucceed(() => Option.none<ProcessId>()),
  );
});
