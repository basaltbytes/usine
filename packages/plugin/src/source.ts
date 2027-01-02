import type { CheckoutOrigin } from "@usine/core/attempt/trust";
import type { CycleGeneration } from "@usine/core/cycle-budget";
import { Source } from "@usine/core/expression";
import type { ItemKey, ItemRef } from "@usine/core/item";
import type {
  DeclaredLabel,
  GitHubLabelName,
  InvalidItemLabelsError,
  RepositoryLabel,
} from "@usine/core/label";
import { LoopName } from "@usine/core/loop";
import { type StreamName, LoopEvaluationStage } from "@usine/core/plugin";
import type { RepositoryName, RepositoryRevision } from "@usine/core/repository";
import type { PullRequestSize } from "@usine/core/pull-request";
import type { ApprovalLabel } from "@usine/core/run/approval";
import type { RevokeScope, SubmissionResult } from "@usine/core/run/submission";
import {
  type Array as Arr,
  type Brand,
  Context,
  Data,
  type DateTime,
  type Effect,
  Layer,
  Option,
  Schema,
} from "effect";
import type { PluginError } from "./error.ts";
import type { DeliveryRefused, WebhookDelivery } from "./webhook.ts";

export { LoopName } from "@usine/core/loop";
export { CycleGeneration } from "@usine/core/cycle-budget";
export type { RevokeScope } from "@usine/core/run/submission";
export { ItemKey, ItemRef, sourceItemKey } from "@usine/core/item";
export { RepositoryName } from "@usine/core/repository";

/** What a source re-reads now: a whole repository, or one item of it and the stream it is on. */
export type RefreshHint = Data.TaggedEnum<{
  Repository: { readonly repository: RepositoryName };
  Item: {
    readonly repository: RepositoryName;
    readonly stream: StreamName;
    readonly item: ItemKey;
  };
}>;

export const RefreshHint = Data.taggedEnum<RefreshHint>();

/** An item that the core asks a source about, as it last observed it. */
export interface ObservedItem {
  readonly stream: StreamName;
  readonly repository: RepositoryName;
  readonly item: ItemKey;
  readonly observedAt: DateTime.Utc;
  readonly payload: Schema.Json;
}

/**
 * `Superseded` skips just this observation. `Gone` also removes the item from open lists.
 */
export type CurrentItem = Data.TaggedEnum<{
  Present: { readonly payload: Schema.JsonObject };
  Gone: {};
  Superseded: {};
  Unknown: { readonly reason: string };
}>;

export const CurrentItem = Data.taggedEnum<CurrentItem>();

/**
 * Why a source requires approval whatever the policy says: the instance's personal `identity`
 * makes the policy meaningless, or the policy can't be evaluated because of `error`.
 */
export type ApprovalHold =
  | { readonly basis: "identity" }
  | { readonly basis: "condition-error"; readonly error: string };

/** What a source adds to a loop's approval. */
export interface ApprovalNotes {
  /** Forces approval, without evaluating the policy. */
  readonly required: Option.Option<ApprovalHold>;
  /** The item's labels with a recorded history. */
  readonly labels: ReadonlyArray<ApprovalLabel>;
  /** The label of `labels` whose history the policy reads. */
  readonly askLabel: Option.Option<string>;
}

/** What a source tells about a pull request from its payload. */
export interface PullRequestReading {
  readonly size: PullRequestSize;
  /** The page of the newest submitted review, or `None` without one. */
  readonly latestReview: Option.Option<URL>;
  /** Where the head branch is; `unknown` when the payload doesn't tell. */
  readonly origin: CheckoutOrigin;
}

/** An unpaused loop on one of the source's streams, as the core reads it each cycle. */
export interface SubscribedLoop<Settings = unknown> {
  readonly name: LoopName;
  readonly stream: StreamName;
  /** The loop's trigger settings, decoded with the stream's settings schema. */
  readonly settings: Settings;
  /** Labels of which an item must have at least one; empty when the trigger reads no label. */
  readonly label: ReadonlyArray<GitHubLabelName>;
  /** Labels of which an item must have none. */
  readonly without: ReadonlyArray<GitHubLabelName>;
  /** The repositories the loop is selected for. */
  readonly repositories: ReadonlyArray<RepositoryName>;
  /** Changes when the loop's stream, `if`, `label`, `without`, `backfill`, or settings change. */
  readonly key: string;
  /** The loop's `backfill`, or the stream's default when the loop doesn't set it. */
  readonly backfill: boolean;
  /** When the loop last became subscribed: created, its trigger changed, or unpaused. */
  readonly since: DateTime.Utc;
}

/** A registered repository with the labels that the instance declares for it. */
export interface SubscribedRepository {
  readonly repository: RepositoryName;
  readonly labels: ReadonlyArray<DeclaredLabel>;
}

/** What a source reads its tool for in one cycle. */
export interface Subscriptions {
  readonly loops: ReadonlyArray<SubscribedLoop>;
  readonly repositories: ReadonlyArray<SubscribedRepository>;
}

/**
 * A Loop that couldn't evaluate an Item: the Item's labels didn't decode for the trigger's `label`
 * and `without`, its `if:` failed, or its prompt didn't render.
 */
export class LoopEvaluationFailure extends Schema.Class<
  LoopEvaluationFailure,
  Brand.Brand<"@usine/plugin/source/LoopEvaluationFailure">
>("@usine/plugin/LoopEvaluationFailure")({
  loop: LoopName,
  /** The failed part: the Item's labels, the trigger's `if:`, or a prompt interpolation. */
  stage: LoopEvaluationStage,
  expression: Schema.OptionFromNullOr(Source),
  errorTag: Schema.NonEmptyString,
  message: Schema.String,
}) {}

/** What the core did with one observation. */
export interface IntakeResult {
  readonly submissions: ReadonlyArray<SubmissionResult>;
  readonly revokedRuns: number;
  /** The loops that couldn't evaluate the item; the core reports each as a source failure. */
  readonly failures: ReadonlyArray<LoopEvaluationFailure>;
}

/** A pending cycle-budget reset of one of the source's items, to read again. */
export interface PendingReset {
  readonly item: ItemKey;
  readonly repository: Option.Option<RepositoryName>;
  readonly generation: CycleGeneration;
  /** The stream and payload the core stored for the item, or `None` if it never stored one. */
  readonly stored: Option.Option<{
    readonly stream: StreamName;
    readonly payload: Schema.JsonObject;
  }>;
}

/** One state of an item, or one tick, that a source hands to the core. */
export interface Observation {
  readonly stream: StreamName;
  readonly repository: Option.Option<RepositoryName>;
  readonly ordinal: number;
  readonly settledAt: Option.Option<DateTime.Utc>;
  readonly item: ItemKey;
  /** The generation that `TriggerIntake.generation` gave before the source fetched the item. */
  readonly cycleGeneration: CycleGeneration;
  readonly payload: Schema.JsonObject;
  /** When the item last changed in its tool; required on a `subject: "item"` stream. */
  readonly changedAt: Option.Option<DateTime.Utc>;
  /**
   * The same values for the same item state, such as `[repository, number, contentHash]`. The
   * dedup key and the Run ID are built from it, so a changed fingerprint opens a new run.
   */
  readonly fingerprint: Arr.NonEmptyReadonlyArray<string | number>;
  /** The revision an attempt checks out; `HEAD` when `None`. */
  readonly revision: Option.Option<RepositoryRevision>;
  /** The loops to evaluate; `None` means every subscribed loop. */
  readonly loops: Option.Option<ReadonlyArray<LoopName>>;
  readonly revokeScope: RevokeScope;
}

/** The core's side of a source: where the source hands what it observed. */
export interface TriggerIntake {
  /** The item's cycle generation, read before fetching the item. */
  readonly generation: (item: ItemKey) => Effect.Effect<CycleGeneration, PluginError>;
  /** Evaluates the observation for its loops and submits the matches. */
  readonly observe: (observation: Observation) => Effect.Effect<IntakeResult, PluginError>;
  /** Reports that an item no longer exists in its tool. */
  readonly gone: (
    stream: StreamName,
    repository: Option.Option<RepositoryName>,
    item: ItemKey,
  ) => Effect.Effect<void, PluginError>;
  /** The last payload this source stored for the item, including a settled item. */
  readonly previous: (
    item: ItemKey,
  ) => Effect.Effect<Option.Option<Schema.JsonObject>, PluginError>;
  /** Keys and stored payloads of the stream's open items in this repository. */
  readonly unsettled: (
    stream: StreamName,
    repository: Option.Option<RepositoryName>,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly itemKey: ItemKey; readonly payload: Schema.JsonObject }>,
    PluginError
  >;
  /**
   * The pending cycle-budget resets of the source's items that the core has finished its own work
   * on, such as admitting the CI fixes that a reset replayed. A reset that isn't returned yet is
   * returned by a later read.
   */
  readonly resets: Effect.Effect<ReadonlyArray<PendingReset>, PluginError>;
  /** Clears the resets whose items the source observed again, for their generation only. */
  readonly acknowledge: (resets: ReadonlyArray<PendingReset>) => Effect.Effect<void, PluginError>;
  /** Stores the labels that exist in a repository. */
  readonly labelCatalog: (
    repository: RepositoryName,
    labels: ReadonlyArray<RepositoryLabel>,
  ) => Effect.Effect<void, PluginError>;
  /** Records that a full read of the repository finished. */
  readonly completed: (repository: RepositoryName) => Effect.Effect<void>;
  /** Records that a delivery named the repository. */
  readonly signal: (repository: RepositoryName) => Effect.Effect<void>;
}

/** What the core gives a source's `run`. */
export interface SourceContext {
  /** The loops and repositories to read for, read again each cycle. */
  readonly subscriptions: Effect.Effect<Subscriptions, PluginError>;
  /**
   * Completes once the subscriptions may differ from the last `subscriptions` read, when the
   * instance's configuration is loaded again, so that a waiting source reads them again. Completes
   * at once before the first read.
   */
  readonly changed: Effect.Effect<void>;
  readonly intake: TriggerIntake;
}

/** The producer of a plugin's events, and the handlers the core calls about its items. */
export interface TriggerSource {
  /** Describes an item using only its key and the last stored observation. */
  readonly describe: (key: ItemKey, stream: StreamName, payload: Schema.Json) => ItemRef;
  /** The streams it produces, which its plugin declares. */
  readonly streams: ReadonlyArray<StreamName>;
  /** Reads the tool and hands observations to the intake, until interrupted. */
  readonly run: (context: SourceContext) => Effect.Effect<never, PluginError>;
  /** Reads an item's current state; required for a `subject: "item"` stream. */
  readonly current: Option.Option<(item: ObservedItem) => Effect.Effect<CurrentItem>>;
  /** Reads an item's labels from its payload; required for a `labels: true` stream. */
  readonly labels: Option.Option<
    (
      stream: StreamName,
      payload: Schema.Json,
    ) => Effect.Effect<ReadonlyArray<GitHubLabelName>, InvalidItemLabelsError>
  >;
  /** Adds the source's notes to a loop's approval; a pure function. */
  readonly approval: Option.Option<
    (loop: SubscribedLoop, policy: Source, payload: Schema.Json) => ApprovalNotes
  >;
  /**
   * Reads a pull request's size, newest review, and origin from its payload, or `None` for an item
   * that isn't a pull request; a pure function. Omitted by a source that reports none of them.
   */
  readonly pullRequest?: (
    stream: StreamName,
    payload: Schema.Json,
  ) => Option.Option<PullRequestReading>;
  /** Re-reads the hinted repository or item now. */
  readonly refresh: (hint: RefreshHint) => Effect.Effect<void>;
  /**
   * Takes a verified delivery to the plugin's webhook, within two seconds: it decodes what it
   * needs and queues a re-read. Required when the plugin declares a webhook.
   */
  readonly delivered: Option.Option<
    (delivery: WebhookDelivery) => Effect.Effect<void, DeliveryRefused>
  >;
}

/** The handler service of a plugin's source: a plugin provides at most one. */
export class Sources extends Context.Service<
  Sources,
  { readonly source: Option.Option<TriggerSource> }
>()("@usine/plugin/source/Sources") {
  /** For a plugin without a source. */
  static readonly none: Layer.Layer<Sources> = Layer.succeed(Sources, { source: Option.none() });
}
