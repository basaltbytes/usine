import { ConfigurationEntityView } from "@usine/api/configuration";
import {
  ConfigFileError,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
  InstancePath,
} from "@usine/core/configuration";
import { Option } from "effect";

/** The stored text of the quarantined loop `ghost`, which still declares `outcome_labels`. */
export const quarantinedLoopText =
  '---\ntrigger:\n  on: issue\n  if: "true"\nagent: developer\noutcome_labels:\n  - review\n---\nImplement.\n';

/** The message that quarantines the loop `ghost`. */
export const quarantinedLoopMessage =
  "outcome_labels was removed. Declare the loop's successful ends in labels.outcomes, each with its when text and label changes";

/** The message that quarantines a loop on a stream of a plugin that isn't loaded. */
export const unloadedPluginMessage = "The plugin of sentry.issue isn't loaded.";

/** Returns the loop `ghost` as the server answers it while its plugin isn't loaded. */
export const unloadedPluginLoop = () =>
  ConfigurationEntityView.make({
    key: ConfigurationEntityKey.make({
      kind: "loop",
      identifier: ConfigurationEntityId.make("ghost"),
    }),
    value: {},
    text: '---\ntrigger:\n  on: sentry.issue\n  if: "true"\nagent: developer\n---\nImplement.\n',
    number: ConfigurationRevisionNumber.make(2),
    can: {
      replaceConfigurationEntity: { allowed: true },
      deleteConfigurationEntity: { allowed: true },
    },
    quarantine: ConfigFileError.make({
      file: InstancePath.make("projects/usine/loops/ghost.md"),
      stage: "plugin",
      expression: Option.none(),
      message: unloadedPluginMessage,
    }),
  });
