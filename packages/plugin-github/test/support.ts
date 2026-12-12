import { CycleGeneration } from "@usine/core/cycle-budget";
import type { CursorKey } from "@usine/core/cursor";
import type { RepositoryName } from "@usine/core/repository";
import type { GitHubPolling } from "@usine/github/polling";
import { PluginGitHub, type PluginGitHubApp } from "@usine/github/plugin";
import type { PluginCursors } from "@usine/plugin/host";
import type { SourceContext, TriggerIntake } from "@usine/plugin/source";
import { Effect, Layer, Option, Schema } from "effect";

/**
 * Returns the plugin's cursors in `stored`, which outlives the layers that read it. A stored value
 * that no longer decodes reads as `None`, as the host's cursors do.
 */
export const memoryCursors = (stored: Map<CursorKey, Schema.Json> = new Map()) => {
  const cursors: PluginCursors["Service"] = {
    remove: (key) =>
      Effect.sync(() => {
        stored.delete(key);
      }),
    read: (key, schema) => {
      const value = stored.get(key);
      if (value === undefined) return Effect.succeedNone;
      return Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.asSome,
        Effect.catch(() => Effect.succeedNone),
      );
    },
    write: (key, schema, value) =>
      Schema.encodeEffect(schema)(value).pipe(
        Effect.orDie,
        Effect.map((encoded) => {
          stored.set(key, encoded);
        }),
      ),
  };
  return { cursors, stored };
};

/** What a test gives the fake `github` host service. */
export interface FakeGitHub {
  readonly polling?: Partial<GitHubPolling["Service"]>;
  readonly app?: PluginGitHubApp;
}

/**
 * The `github` host service of an App identity over `polling`, whose unset methods die, and the
 * App's deliveries of `app`. It writes nothing and has no backoff.
 */
export const fakePluginGitHub = ({ polling = {}, app }: FakeGitHub = {}) =>
  Layer.succeed(PluginGitHub)({
    kind: "app",
    polling: {
      changes: () => Effect.die("the test detects no changes"),
      labels: () => Effect.die("the test reads no label catalog"),
      itemLabels: () => Effect.die("the test reads no item labels"),
      baseRefHead: () => Effect.die("the test reads no base branch"),
      snapshot: () => Effect.die("the test fetches no item"),
      checkOpenIssues: () => Effect.die("the test checks no open issue"),
      ...polling,
    },
    labels: { create: () => Effect.die("the test creates no label") },
    items: { updateLabels: () => Effect.die("the test writes no item label") },
    app: Option.fromUndefinedOr(app),
    rest: () => Effect.die("the test sends no REST request"),
    awaitBackoff: Effect.void,
    defer: () => Effect.void,
  });

/** An intake that keeps nothing: the source hands it no item, and every read is empty. */
export const emptyIntake: TriggerIntake = {
  generation: () => Effect.succeed(CycleGeneration.make(0)),
  observe: () => Effect.die("the test observes no item"),
  gone: () => Effect.die("no item is gone in the test"),
  previous: () => Effect.succeedNone,
  unsettled: () => Effect.succeed([]),
  resets: Effect.succeed([]),
  acknowledge: () => Effect.void,
  labelCatalog: () => Effect.void,
  completed: () => Effect.void,
  signal: () => Effect.void,
};

/**
 * The context of a source subscribed to `repositories` without loops or declared labels, over
 * `intake`; the subscriptions never change.
 */
export const sourceContext = (
  repositories: ReadonlyArray<RepositoryName>,
  intake: TriggerIntake = emptyIntake,
): SourceContext => ({
  subscriptions: Effect.succeed({
    loops: [],
    repositories: repositories.map((repository) => ({ repository, labels: [] })),
  }),
  changed: Effect.never,
  intake,
});
