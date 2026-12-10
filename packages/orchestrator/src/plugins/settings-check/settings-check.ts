import type { UsineConfig } from "@usine/config/factory";
import { renderMessage } from "@usine/core/message";
import type { PluginName } from "@usine/core/plugin";
import type { SettingsProblem } from "@usine/plugin/settings-check";
import {
  Context,
  Data,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  type Redacted,
  Schema,
} from "effect";
import { HttpClient } from "effect/http";
import { answerWithin, missingService, reasonOf } from "../bound.ts";
import { coreFailure, settingsCheckFailed } from "../core-messages.ts";
import { candidateContext } from "../host/host.ts";
import { HostServices } from "../host/services.ts";
import type { AnyPlugin } from "../registry.ts";
import { SourceFailures } from "../source/failures.ts";

/** How long a settings check may take. */
const CHECK_TIMEOUT = Duration.seconds(10);

/** The key of the failure that a check without a result reports. */
const UNCHECKED_KEY = "supervisor:settings_check";

/** A configuration of a plugin that its settings check reads, not the one that is running. */
export interface SettingsCandidate {
  /** The plugin's settings, encoded as they are stored. */
  readonly settings: Schema.JsonObject;
  /** The values of the secrets that the candidate maps, by ID. */
  readonly secrets: ReadonlyMap<string, Redacted.Redacted>;
  /** The configuration that the facts of the host services are computed from. */
  readonly config: UsineConfig;
}

/** A problem that a check found, with the title and the sentence built from its catalog entry. */
export interface CheckedProblem extends SettingsProblem {
  readonly title: string;
  readonly message: string;
}

/** Why a settings check has no result. */
export type UncheckedReason = "timeout" | "failed" | "invalid";

/**
 * What a settings check said: `Checked` with its problems, empty when the settings are right, or
 * `Unchecked` when it has no result, which says nothing about the settings.
 */
export type SettingsCheckResult = Data.TaggedEnum<{
  Checked: { readonly problems: ReadonlyArray<CheckedProblem> };
  Unchecked: { readonly reason: UncheckedReason; readonly message: string };
}>;

export const SettingsCheckResult = Data.taggedEnum<SettingsCheckResult>();

/** Builds `problem` from `plugin`'s catalog, or returns why it can't. */
const checkedProblem = (plugin: AnyPlugin, problem: SettingsProblem) =>
  Effect.gen(function* () {
    const entry = plugin.messages.find(({ code }) => code === problem.code);
    if (entry === undefined) {
      return yield* Effect.fail(`the code ${problem.code} isn't in the plugin's catalog`);
    }
    if (Option.isNone(entry.title)) {
      return yield* Effect.fail(`the catalog entry of ${problem.code} has no title`);
    }
    yield* Schema.decodeEffect(entry.data)(problem.data).pipe(
      Effect.mapError((error) => `the data of ${problem.code} doesn't decode: ${error.message}`),
    );
    const rendered = yield* renderMessage(entry, problem.data).pipe(
      Effect.mapError((error) => `${problem.code} doesn't render: ${error.message}`),
    );
    const title = yield* Effect.fromOption(rendered.title).pipe(
      Effect.mapError(() => `the catalog entry of ${problem.code} has no title`),
    );
    return { ...problem, title, message: rendered.message } satisfies CheckedProblem;
  });

const make = Effect.gen(function* () {
  const { entries } = yield* HostServices;
  const failures = yield* SourceFailures;
  const http = yield* HttpClient.HttpClient;

  const unchecked = Effect.fn("PluginSettingsChecks.unchecked")(function* (
    plugin: PluginName,
    reason: UncheckedReason,
    message: string,
  ) {
    yield* Effect.logWarning("A plugin's settings check has no result", {
      plugin,
      reason,
      message,
    });
    const failure = yield* coreFailure(
      settingsCheckFailed,
      { plugin, reason, detail: message },
      { key: UNCHECKED_KEY },
    );
    yield* failures.report(plugin, failure);
    return SettingsCheckResult.Unchecked({ reason, message });
  });

  const run = Effect.fn("PluginSettingsChecks.run")(function* (
    plugin: AnyPlugin,
    candidate: SettingsCandidate,
  ) {
    yield* Effect.annotateCurrentSpan({ plugin: plugin.name });
    if (Option.isNone(plugin.checkSettings)) {
      return SettingsCheckResult.Checked({ problems: [] });
    }
    const settings = yield* Effect.exit(Schema.decodeEffect(plugin.settings)(candidate.settings));
    if (Exit.isFailure(settings)) {
      return yield* unchecked(
        plugin.name,
        "invalid",
        `its settings don't decode: ${reasonOf(settings.cause)}`,
      );
    }
    const listed = new Set<string>(plugin.uses);
    const lent = entries.filter(({ name }) => listed.has(name));
    const unlisted = entries.flatMap(({ name, facts }) =>
      listed.has(name) ? [] : Option.toArray(facts),
    );
    const facts = yield* Effect.forEach(lent, ({ facts: lentFacts }) =>
      Option.match(lentFacts, {
        onNone: () => Effect.succeed(Context.empty()),
        onSome: ({ compute }) => compute(candidate.config),
      }),
    );
    const context = facts.reduce<Context.Context<never>>(
      (merged, provided) => Context.merge(merged, provided),
      candidateContext(plugin, settings.value, candidate.secrets, http),
    );
    const withoutUnlisted = Context.omit(...unlisted.map(({ tag }) => tag));
    // SAFETY: the context below provides the candidate's host services and the facts of the
    // services that the plugin lists, which are all that `definePlugin` lets its check require.
    // @effect-diagnostics-next-line anyUnknownInErrorContext:off
    const unprovided = plugin.checkSettings.value as Effect.Effect<ReadonlyArray<SettingsProblem>>;
    const check = unprovided.pipe(
      Effect.updateContext((ambient: Context.Context<never>) =>
        Context.merge(withoutUnlisted(ambient), context),
      ),
    );
    const exit = yield* Effect.exit(answerWithin(check, CHECK_TIMEOUT));
    if (Exit.isFailure(exit)) {
      const asked = unlisted.find(({ tag }) => missingService(exit.cause, tag.key));
      return asked === undefined
        ? yield* unchecked(plugin.name, "failed", reasonOf(exit.cause))
        : yield* unchecked(
            plugin.name,
            "invalid",
            `it reads the facts ${asked.tag.key} of a host service that its manifest doesn't list in uses`,
          );
    }
    if (Option.isNone(exit.value)) {
      return yield* unchecked(
        plugin.name,
        "timeout",
        `it didn't answer within ${Duration.format(CHECK_TIMEOUT)}`,
      );
    }
    const problems = yield* Effect.forEach(exit.value.value, (problem) =>
      checkedProblem(plugin, problem),
    ).pipe(Effect.result);
    if (problems._tag === "Failure") {
      return yield* unchecked(plugin.name, "invalid", problems.failure);
    }
    yield* failures.clear(plugin.name, [UNCHECKED_KEY]);
    yield* Effect.logInfo("Checked a plugin's settings", {
      plugin: plugin.name,
      problems: problems.success.map(({ path }) => path.join(".")),
    });
    return SettingsCheckResult.Checked({ problems: problems.success });
  });

  return PluginSettingsChecks.of({ run });
});

/** Runs the plugins' settings checks, each bounded and with a captured exit. */
export class PluginSettingsChecks extends Context.Service<
  PluginSettingsChecks,
  {
    /**
     * Runs `plugin`'s settings check on `candidate`, for at most ten seconds, with the facts of
     * the host services that the plugin lists in `uses` and no other. A plugin without a check
     * is `Checked` without problems. A check that times out, dies, returns a code outside the
     * plugin's catalog or without a title, or reads the facts of a host service its manifest
     * doesn't list, and settings that don't decode, are `Unchecked`, reported as a failure of
     * the plugin until a later check has a result.
     */
    readonly run: (
      plugin: AnyPlugin,
      candidate: SettingsCandidate,
    ) => Effect.Effect<SettingsCheckResult>;
  }
>()("@usine/orchestrator/plugins/settings-check/settings-check/PluginSettingsChecks") {
  static readonly layer: Layer.Layer<
    PluginSettingsChecks,
    never,
    HostServices | SourceFailures | HttpClient.HttpClient
  > = Layer.effect(PluginSettingsChecks, make);
}
