import type { ReleaseVersion } from "@usine/core/upgrade";
import { Option } from "effect";
import { compareVersions } from "../instance/manifest.ts";

const RESTORE_GUIDE = "https://docs.usine.dev/guides/restore-instance-state/";

/** Returns the refusal to replace `installed` with `target`, or `None` if `target` isn't older. */
export const olderVersionRefusal = (
  target: ReleaseVersion,
  installed: ReleaseVersion,
): Option.Option<string> =>
  compareVersions(target, installed) < 0
    ? Option.some(
        `${target} is older than the installed ${installed}. To go back, restore a backup. ${RESTORE_GUIDE}`,
      )
    : Option.none();
