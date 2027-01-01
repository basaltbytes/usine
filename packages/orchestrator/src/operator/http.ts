import {
  FactoryConfigRefusal,
  ReloadPreflightRefusal,
  type ReloadRefusal,
  RestartRequiredRefusal,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { Match } from "effect";
import type { InstanceReloadError } from "../current-instance/current-instance.ts";
export {
  callParameters,
  type CallOperation,
  type CallRequest,
  decodeCallRequest,
  decodeWriteRequest,
  isCallOperation,
  isWriteRequest,
  projectItemMove,
  projectLoopOf,
  type RawWriteRequest,
  pullRequestMergeOf,
  repositoryItemMove,
  repositoryOf,
} from "./operations/requests.ts";
export {
  isGrantable,
  MinimumPermission,
  needsMoreThanRead,
  permitsSomewhere,
} from "./operations/permissions.ts";
export {
  configurationEntityTextPage,
  configurationRevisionChangePage,
} from "./configuration/pages.ts";
export { gitHubIdentityView } from "./github-identity/projection.ts";
export { type ApiErrorOf, toApiError } from "./api-errors.ts";

export {
  archiveView,
  grantView,
  readMarkerView,
  requestView,
  summaryView,
  eventView,
  turnView,
} from "../conversation/projection.ts";
export { computerView } from "../computers/projection.ts";

/**
 * Returns the refusal of a configuration write for `error`, with the sentence of its code. The
 * worker preflight failure and the load failure keep their diagnostic text, without the check's
 * observation.
 */
export const reloadRefusal = (error: InstanceReloadError): ReloadRefusal =>
  Match.valueTags(error, {
    RestartRequiredError: ({ blocks, fields }) =>
      apiError(RestartRequiredRefusal, { blocks, fields }),
    ReloadPreflightError: ({ agents, workers, cause }) =>
      apiError(ReloadPreflightRefusal, {
        agents,
        workers,
        cause: Match.valueTags(cause, {
          WorkerCapabilityError: (failure) => ({
            _tag: failure._tag,
            worker: failure.worker,
            capability: failure.capability,
            message: failure.message,
          }),
          ExecutorOperationError: (failure) => ({
            _tag: failure._tag,
            operation: failure.operation,
            message: failure.message,
          }),
          CredentialUnavailableError: (failure) => ({
            _tag: failure._tag,
            repository: failure.repository,
            message: failure.message,
          }),
        }),
      }),
    FactoryConfigError: ({ file, stage, message }) =>
      apiError(FactoryConfigRefusal, { file, stage, detail: message }),
  });
