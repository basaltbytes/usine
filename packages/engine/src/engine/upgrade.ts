import { RunId } from "@usine/core/run";
import { UpgradeWait } from "@usine/core/upgrade";
import { type Brand, Schema } from "effect";

export { UpgradeWait } from "@usine/core/upgrade";

/** The upgrade wait and the runs currently deferred by attempt admission. */
export class UpgradeDrain extends Schema.Class<
  UpgradeDrain,
  Brand.Brand<"@usine/engine/engine/upgrade/UpgradeDrain">
>("@usine/engine/UpgradeDrain")({
  wait: UpgradeWait,
  runIds: Schema.Array(RunId),
}) {}
