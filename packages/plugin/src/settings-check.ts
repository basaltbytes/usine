import type { MessageCode } from "@usine/core/message";
import type { Effect, Schema } from "effect";
import type { PluginHttp, PluginSecrets, PluginSettings } from "./host.ts";

/** A setting that is wrong for this instance, such as a project that doesn't exist in the tool. */
export interface SettingsProblem {
  /** The path of the setting inside the plugin's settings, such as `["webhooks", "mode"]`. */
  readonly path: ReadonlyArray<string | number>;
  /** An entry of the plugin's catalog, with a title, from which the server builds the sentence. */
  readonly code: MessageCode;
  readonly data: Schema.JsonObject;
}

/**
 * The host services of a settings check, built from the configuration being checked, not from
 * the one that is running: its decoded settings, the secrets that it maps, and `PluginHttp`
 * within the plugin's egress.
 */
export type CandidateHost<Settings> = PluginSettings<Settings> | PluginSecrets | PluginHttp;

/**
 * Checks a plugin's settings against the instance: it returns the problems it finds, empty when
 * the settings are right. It reads the {@link CandidateHost}, and the facts of the optional host
 * services that the plugin's manifest lists in `uses`.
 */
export type SettingsCheck<Settings, Facts = never> = Effect.Effect<
  ReadonlyArray<SettingsProblem>,
  never,
  CandidateHost<Settings> | Facts
>;
