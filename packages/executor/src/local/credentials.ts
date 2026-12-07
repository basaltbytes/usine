import type { AttemptId } from "@usine/core/attempt";
import type { LoopPermissions } from "@usine/core/loop";
import type { RepositoryName } from "@usine/core/repository";
import type { WorkerName } from "@usine/core/worker";
import { Effect, FileSystem, Redacted } from "effect";
import { credentialEnvironment, GH_CONFIG, ghHostsConfig } from "../credential-environment.ts";
import { CredentialProvider, ExecutorOperationError, type WorkerCredential } from "../executor.ts";
import { renewableCredential } from "../renewable-credential.ts";

/**
 * Removes every Attempt's credential folder under `root`, left by an earlier process of the
 * instance that crashed or was killed before the Attempt's scope closed. Run it before any Attempt
 * starts: a personal identity's token in a leftover folder never expires.
 */
export const sweepCredentials = Effect.fn("LocalExecutor.sweepCredentials")(function* (
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(root))) return;
  const leftovers = yield* fs.readDirectory(root);
  yield* Effect.forEach(leftovers, (entry) => fs.remove(`${root}/${entry}`, { recursive: true }), {
    discard: true,
  });
  yield* leftovers.length === 0
    ? Effect.logDebug("No Attempt credential was left by an earlier process", { root })
    : Effect.logInfo("Removed the Attempt credentials that an earlier process left", {
        root,
        removed: leftovers.length,
      });
});

/**
 * Writes the Attempt's renewed credential to its own folder under `root`, outside the checkout,
 * which only this user can read. The folder is removed when the Attempt scope closes, and
 * `sweepCredentials` removes the folders that a crash left.
 */
export const localCredentialsFor = Effect.fn("LocalExecutor.credentialsFor")(function* (
  root: string,
) {
  const provider = yield* CredentialProvider;
  const fs = yield* FileSystem.FileSystem;
  return Effect.fn("LocalExecutor.credentials")(
    function* (
      repository: RepositoryName,
      attemptId: AttemptId,
      permissions: LoopPermissions,
      worker: WorkerName,
      baseEnvironment: Record<string, string>,
    ) {
      yield* Effect.annotateCurrentSpan({ repository, attemptId, permissions, worker });
      yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
      yield* fs.chmod(root, 0o700);
      const directory = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: "attempt-" });
      yield* fs.chmod(directory, 0o700);
      yield* fs.writeFileString(`${directory}/config.yml`, GH_CONFIG, { mode: 0o600 });
      const { published, refresh, scrub } = yield* renewableCredential(
        provider.issue,
        repository,
        attemptId,
        permissions,
        { name: worker, kind: "local" },
        Effect.fn("LocalExecutor.writeCredential")(function* ({
          value,
          username,
        }: WorkerCredential) {
          // Writes then renames so readers never see a partial token.
          yield* fs.writeFileString(`${directory}/token.next`, Redacted.value(value), {
            mode: 0o600,
          });
          yield* fs.rename(`${directory}/token.next`, `${directory}/token`);
          yield* fs.writeFileString(
            `${directory}/hosts.next`,
            ghHostsConfig(Redacted.value(value), username),
            {
              mode: 0o600,
            },
          );
          yield* fs.rename(`${directory}/hosts.next`, `${directory}/hosts.yml`);
          return username;
        }),
      );
      return {
        refresh,
        scrub,
        environment: { ...baseEnvironment, ...credentialEnvironment(directory, published) },
      };
    },
    (effect) =>
      effect.pipe(
        Effect.catchTag("PlatformError", (cause) =>
          Effect.fail(
            ExecutorOperationError.make({
              operation: "prepare",
              message: "Can't write the attempt's credential files",
              cause,
            }),
          ),
        ),
      ),
  );
});
