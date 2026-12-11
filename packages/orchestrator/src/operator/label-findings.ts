import { LabelPreflightFinding } from "@usine/api/needs";
import { gitHubPluginName, LabelNotCreated, labelNotCreatedCode } from "@usine/github/items";
import { Option, Schema } from "effect";
import type { PluginSourceFailure } from "../plugins/source/failures.ts";

const decodeLabelNotCreated = Schema.decodeUnknownOption(LabelNotCreated);

/**
 * Returns the declared labels that the `github` plugin reports it couldn't create, read from its
 * current source failures. A failure whose data doesn't decode is left out.
 */
export const labelPreflightFindings = (
  failures: ReadonlyArray<PluginSourceFailure>,
): ReadonlyArray<LabelPreflightFinding> =>
  failures.flatMap(({ plugin, failure }) =>
    plugin === gitHubPluginName && failure.code === labelNotCreatedCode
      ? Option.toArray(
          Option.map(decodeLabelNotCreated(failure.data), ({ status, ...finding }) =>
            status === null
              ? LabelPreflightFinding.make(finding)
              : LabelPreflightFinding.make({ ...finding, status }),
          ),
        )
      : [],
  );
