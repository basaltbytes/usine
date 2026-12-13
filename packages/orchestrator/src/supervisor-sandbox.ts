import {
  SupervisorPlacement,
  type SupervisorPlacementService,
  SupervisorUnavailable,
} from "@usine/agents/supervisor";
import type { InstanceDirectory, InstanceId } from "@usine/core/instance";
import { SupervisorLimits, WorkerName } from "@usine/core/worker";
import { ATTEMPT_IMAGE } from "@usine/executor/ssh";
import {
  containerSandboxLayer,
  fileHomesLayer,
  makeSupervisorSources,
  type SupervisorSources,
} from "@usine/executor/supervisor";
import {
  type GitHubError,
  GitHubIdentity,
  type RepositoryUnreachableError,
} from "@usine/github/identity";
import { Context, Duration, Effect, Layer, Option, Stream } from "effect";
import { CurrentInstance } from "./current-instance/current-instance.ts";
import { GitHubAccess, unreachableMessage } from "./github-access/github-access.ts";
import { instanceModelRoute } from "./model-route.ts";

/**
 * Waits for `sandbox`'s startup check, then logs a warning, with the reason, when the instance
 * configures a supervisor that `sandbox` can't run sessions for. The orchestrator starts either
 * way.
 */
export const reportSupervisorAvailability = Effect.fn("Supervisor.reportAvailability")(function* (
  configured: boolean,
  sandbox: SupervisorPlacementService,
) {
  if (!configured) return;
  const unavailable = yield* sandbox.checked;
  if (Option.isNone(unavailable)) return;
  yield* Effect.logWarning("The configured supervisor is unavailable on this orchestrator", {
    reason: unavailable.value.message,
  });
});

/**
 * The orchestrator's supervisor sandbox: a container per turn on this host, with the attempt
 * image, whose model requests go through the instance's model route, a worker gateway or this
 * host, and the conversations' saved homes under `.usine/supervisor/homes`. Builds without a
 * container runtime, and then logs the reason when the instance configures a supervisor.
 */
export const supervisorSandboxLayer = (
  instanceDirectory: InstanceDirectory,
  instanceId: InstanceId,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const instances = yield* CurrentInstance;
      const startup = yield* instances.get;
      const route = yield* instanceModelRoute(startup, WorkerName.make(`supervisor-${instanceId}`));
      const root = `${instanceDirectory}/.usine/supervisor`;
      return containerSandboxLayer({
        root,
        image: ATTEMPT_IMAGE,
        configured: Stream.map(instances.changes, ({ config }) =>
          Option.isSome(config.settings.supervisor),
        ),
        imagePullTimeout: startup.config.settings.supervisorImagePullTimeoutMinutes.pipe(
          Option.map(Duration.minutes),
          Option.getOrUndefined,
        ),
        limits: Option.getOrElse(startup.config.settings.supervisorLimits, () =>
          SupervisorLimits.make({}),
        ),
        runtime: Option.none(),
        route,
      }).pipe(
        Layer.provide(fileHomesLayer(`${root}/homes`)),
        Layer.tap((context) =>
          reportSupervisorAvailability(
            Option.isSome(startup.config.settings.supervisor),
            Context.get(context, SupervisorPlacement),
          ).pipe(Effect.forkScoped({ startImmediately: true })),
        ),
      );
    }),
  );

/** The source that supervisor turns read: each repository's default-branch head. */
export class SupervisorSourceTrees extends Context.Service<
  SupervisorSourceTrees,
  SupervisorSources
>()("@usine/orchestrator/supervisor-sandbox/SupervisorSourceTrees") {}

/**
 * The supervisor's source under the instance's `.usine/supervisor/sources`, fetched from GitHub
 * with a read-only token for each repository from the GitHub identity. The token stays on the
 * orchestrator. When the identity can't use a repository, the turn fails with the GitHub access
 * problem that names it, if `GitHubAccess` runs and finds one.
 */
export const supervisorSourcesLayer = (instanceDirectory: InstanceDirectory) =>
  Layer.effect(
    SupervisorSourceTrees,
    Effect.gen(function* () {
      const identity = yield* GitHubIdentity;
      // Only an App identity has the access monitor.
      const access = yield* Effect.serviceOption(GitHubAccess);
      return yield* makeSupervisorSources(`${instanceDirectory}/.usine/supervisor/sources`, {
        url: (repository) => `https://github.com/${repository}.git`,
        credential: Effect.fn("SupervisorSources.credential")(function* (repository) {
          const refusal = (error: GitHubError | RepositoryUnreachableError) =>
            error._tag === "RepositoryUnreachableError"
              ? unreachableMessage(access, error)
              : Effect.succeed(`Can't get a token to read ${repository}: ${error.message}`);
          const token = yield* identity
            .repositoryToken(repository, "read")
            .pipe(
              Effect.catch((error) =>
                Effect.flatMap(refusal(error), (message) =>
                  Effect.fail(SupervisorUnavailable.make({ message })),
                ),
              ),
            );
          return Option.some({ token: token.value, username: token.username });
        }),
      });
    }),
  );
