import { ConfigurationRevisionNumber } from "@usine/core/configuration";
import { type Brand, Schema } from "effect";

/**
 * A step of a configuration save or reload: waiting for the running one, reading the store,
 * parsing the candidate, checking restart-only changes, preflighting Workers, storing the
 * revision, and applying it.
 */
export const RevisionStep = Schema.Literals([
  "wait",
  "read",
  "parse",
  "restart",
  "worker-preflight",
  "store",
  "apply",
]);

/** A step of a configuration save or reload. */
export type RevisionStep = typeof RevisionStep.Type;

/**
 * The ID that a client gives a configuration save, so that it finds the save among the running
 * ones: 8 to 64 letters, digits, `-`, or `_`.
 */
export const ConfigurationSaveId = Schema.String.check(Schema.isPattern(/^[\w-]{8,64}$/u)).pipe(
  Schema.brand("ConfigurationSaveId"),
);

export type ConfigurationSaveId = typeof ConfigurationSaveId.Type;

/** A configuration save that runs now, and its step. */
export class ConfigurationWriteProgress extends Schema.Class<
  ConfigurationWriteProgress,
  Brand.Brand<"@usine/api/configuration/instance/ConfigurationWriteProgress">
>("@usine/orchestrator/ConfigurationWriteProgress")({
  /** The ID that the save's client gave it. Absent if the client gave none. */
  save: Schema.optionalKey(ConfigurationSaveId),
  /** The revision that the save expects to replace. */
  expected: ConfigurationRevisionNumber,
  /** The step that runs now: `wait` while another configuration change runs. */
  step: RevisionStep,
}) {}

const RESTART_BLOCKS = ["workers", "tracing", "auth", "github", "plugins"] as const;

/**
 * A `usine.yaml` block with changes that apply only when `usine up` starts, so a reload refuses
 * them.
 */
export const RestartBlock = Schema.Literals(RESTART_BLOCKS);

/**
 * A `usine.yaml` block with changes that apply only when `usine up` starts, so a reload refuses
 * them.
 */
export type RestartBlock = typeof RestartBlock.Type;
