import {
  type ConfigurationRevision,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationEntityKind,
} from "@usine/config/configuration";
import {
  ConfigurationEditor,
  type ConfigurationEditorError,
  configurationRevisionView,
} from "@usine/orchestrator/operator";
import { reloadRefusal } from "@usine/orchestrator/operator/http";
import {
  AccessDenied,
  ConfigurationInvalidRefusal,
  ConfigurationNotFound,
  ConfigurationRevertRefusal,
  StaleRevisionRefusal,
  StoreFailed,
  Unavailable,
} from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { Array as Arr, Effect, Option, Schema } from "effect";
import { CurrentOperation } from "../operator/failure.ts";

const problemEntity = (file: string) => {
  const colon = file.indexOf(":");
  const slash = file.indexOf("/");
  const separator = colon >= 0 && (slash < 0 || colon < slash) ? colon : slash;
  const prefix = file.slice(0, separator);
  const markdown = prefix === "agents" || prefix === "loops";
  const kind = markdown ? prefix.slice(0, -1) : prefix;
  const identifier = markdown
    ? file.slice(separator + 1).replace(/\.md$/u, "")
    : file.slice(separator + 1);
  return ConfigurationEntityKey.make({
    kind: Option.getOrElse(
      Schema.decodeUnknownOption(ConfigurationEntityKind)(kind),
      () => "settings" as const,
    ),
    identifier: ConfigurationEntityId.make(file === "usine.yaml" ? "instance" : identifier),
  });
};

/**
 * Returns the API error of the configuration editor's failure `error`; `operation` is the operation
 * ID that `access.denied` names.
 */
export const configurationRefusal = (error: ConfigurationEditorError, operation: string) => {
  switch (error._tag) {
    case "AccessDenied":
      return apiError(AccessDenied, {
        reason: "permission",
        permission: error.permission,
        operation,
        scope: "any",
        project: "",
      });
    case "StaleRevision":
      return apiError(StaleRevisionRefusal, { expected: error.expected, current: error.actual });
    case "ConfigurationInvalid": {
      const problems = error.problems.flatMap((problem) => {
        const entity = problemEntity(problem.file);
        return (problem.details ?? [{ path: [], message: problem.message }]).map((detail) => ({
          entity,
          ...detail,
        }));
      });
      return apiError(ConfigurationInvalidRefusal, {
        problems: Arr.isArrayNonEmpty(problems)
          ? problems
          : [
              {
                entity: problemEntity("usine.yaml"),
                path: [],
                message: "The configuration is invalid.",
              },
            ],
      });
    }
    case "ConfigurationRevertBlocked":
      return apiError(ConfigurationRevertRefusal, { entities: error.entities });
    case "ConfigurationNotFound":
      return apiError(ConfigurationNotFound, { detail: error.message });
    case "ConfigurationStoreError":
      return apiError(StoreFailed, { store: "configuration", operation: error.operation });
    default:
      return reloadRefusal(error);
  }
};

export const fromConfiguration = <A>(
  use: (editor: ConfigurationEditor["Service"]) => Effect.Effect<A, ConfigurationEditorError>,
) =>
  Effect.gen(function* () {
    const editor = yield* Effect.serviceOption(ConfigurationEditor);
    if (Option.isNone(editor))
      return yield* apiError(Unavailable, { feature: "configuration_editing" });
    const operation = yield* CurrentOperation;
    return yield* use(editor.value).pipe(
      Effect.tapError((error) =>
        Effect.logWarning("Configuration request failed", { errorTag: error._tag }),
      ),
      Effect.mapError((error) => configurationRefusal(error, operation)),
    );
  });

export const fromConfigurationRevision = (
  use: (
    editor: ConfigurationEditor["Service"],
  ) => Effect.Effect<ConfigurationRevision, ConfigurationEditorError>,
) => fromConfiguration(use).pipe(Effect.map(configurationRevisionView));
