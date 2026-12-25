import type { RemoteHost } from "@usine/agents/child-host";
import { Effect, Schema } from "effect";
import { type ExecutorOperation, ExecutorOperationError } from "../executor.ts";
import type { RemoteCommands } from "./commands.ts";
import type { ContainerRuntime } from "./runtime.ts";

/**
 * Identifies the containers that a runtime's CLI reaches on a machine, on one line: the ID, data
 * directory, and storage driver of a Docker daemon, or the storage directory, storage driver, and
 * database of Podman. The same CLI reaches another store after a change of the Docker context, and
 * lists none of the earlier store's containers, which can still run.
 */
export const ContainerStore = Schema.String.check(
  Schema.isPattern(/^\S.* \S+$/u, { message: "Expected the identity of a container store" }),
).pipe(Schema.brand("ContainerStore"));
export type ContainerStore = typeof ContainerStore.Type;

/** A container runtime on a machine, and the store of the containers that its CLI reaches. */
export interface RuntimeStore {
  readonly runtime: ContainerRuntime;
  readonly store: ContainerStore;
}

/** A script that prints the `ContainerStore` of runtime `$1`. Some Podman versions name no database. */
const STORE_SCRIPT = String.raw`
case "$1" in
  docker) exec docker info --format '{{.ID}} {{.DockerRootDir}} {{.Driver}}' ;;
  podman)
    storage='{{.Store.GraphRoot}} {{.Store.GraphDriverName}}'
    podman info --format "$storage {{.Host.DatabaseBackend}}" 2>/dev/null || exec podman info --format "$storage" ;;
esac
`.trim();

const decodeStore = Schema.decodeUnknownEffect(ContainerStore);

/** Reads the store that the CLI of `runtime` reaches now. Fails if the runtime doesn't identify it. */
export const readStore = Effect.fn("RemoteExecutor.readContainerStore")(function* (
  commands: RemoteCommands,
  operation: ExecutorOperation,
  shell: RemoteHost,
  runtime: ContainerRuntime,
) {
  yield* Effect.annotateCurrentSpan({ host: shell.destination, runtime });
  const output = yield* commands.run(operation, shell, "sh", ["-c", STORE_SCRIPT, "sh", runtime]);
  return yield* decodeStore(output.replace(/\n$/u, "")).pipe(
    Effect.mapError((cause) =>
      ExecutorOperationError.make({
        operation,
        message: "The container runtime didn't identify its container store",
        cause,
      }),
    ),
  );
});

/**
 * Fails if the CLI of `expected.runtime` no longer reaches `expected.store`, since its earlier
 * answers can then be about the containers of another store.
 */
export const confirmStore = Effect.fn("RemoteExecutor.confirmContainerStore")(function* (
  commands: RemoteCommands,
  operation: ExecutorOperation,
  shell: RemoteHost,
  expected: RuntimeStore,
) {
  const fields = { host: shell.destination, runtime: expected.runtime, store: expected.store };
  yield* Effect.annotateCurrentSpan(fields);
  const current = yield* readStore(commands, operation, shell, expected.runtime);
  if (current === expected.store) return;
  const message =
    "The container runtime's CLI reaches another container store than at the last check, for example after a change of the Docker context. Run preflight before starting attempts.";
  yield* Effect.logWarning(message, { ...fields, operation, current });
  return yield* ExecutorOperationError.make({
    operation,
    message,
    cause: new Error(`expected ${expected.store}, found ${current}`),
  });
});
