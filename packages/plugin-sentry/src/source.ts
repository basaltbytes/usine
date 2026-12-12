import { CursorKey, PluginCursors, PluginFailures } from "@usine/plugin/host";
import {
  CurrentItem,
  ItemRef,
  sourceItemKey,
  type ItemKey,
  type SourceContext,
  type TriggerSource,
  type SubscribedLoop,
} from "@usine/plugin/source";
import { DeliveryRefused } from "@usine/plugin/webhook";
import { Context, Layer, DateTime, Effect, Option, Queue, Ref, Schema, Semaphore } from "effect";
import { SentryClient } from "./client.ts";
import { failure, projectFailures } from "./messages.ts";
import { IssueId, Issue, payloadOf, sentry, stream } from "./model.ts";

const Episode = Schema.Struct({
  episode: Schema.Int,
  substatus: Issue.fields.substatus,
  since: Schema.DateTimeUtcFromString,
});
const savedEpisode = Schema.decodeUnknownOption(
  Schema.Struct({
    episode: Episode.fields.episode,
    substatus: Episode.fields.substatus,
  }),
);
const comeback = (issue: Issue) =>
  issue.status === "unresolved" &&
  (issue.substatus === "regressed" || issue.substatus === "escalating");
const deliveryId = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ data: Schema.Struct({ issue: Schema.Struct({ id: IssueId }) }) }),
  ),
);
const decodeKey = Schema.decodeOption(
  Schema.fromJsonString(Schema.Tuple([Schema.Literal("sentry"), Schema.String, IssueId])),
);
const catchupKey = (loop: SubscribedLoop) => CursorKey.make("backfill:" + loop.name);
const subscription = (loop: SubscribedLoop) => DateTime.formatIso(loop.since);

const makeSource = Effect.gen(function* () {
  const client = yield* SentryClient;
  const cursors = yield* PluginCursors;
  const failures = yield* PluginFailures;
  const hints = yield* Queue.sliding<string>(1024);
  const lock = yield* Semaphore.make(1);
  const running = yield* Ref.make(Option.none<SourceContext>());
  const { settings } = client;
  const { organization } = settings;
  const key = (id: string) => sourceItemKey(sentry, [organization, id]);
  const idOf = (item: ItemKey) =>
    Option.map(
      Option.filter(decodeKey(item), ([, org]) => org === organization),
      ([, , id]) => id,
    );
  const watermark = CursorKey.make("lastSeen:" + organization);
  const active = CursorKey.make("active:" + organization);
  const episodeKey = (id: string) => CursorKey.make("episode:" + organization + ":" + id);
  const episodeOf = Effect.fn("Sentry.episode")(function* (
    issue: Issue,
    baseline: boolean,
    now: DateTime.Utc,
    intake: SourceContext["intake"],
  ) {
    const { id, substatus } = issue;
    const cursor = episodeKey(id);
    const stored = yield* cursors.read(cursor, Episode);
    const lastEpisode = Option.getOrUndefined(stored);
    const previous =
      lastEpisode ??
      (yield* intake
        .previous(key(id))
        .pipe(Effect.map(Option.flatMap(savedEpisode)), Effect.map(Option.getOrUndefined)));
    const transition = !baseline && comeback(issue) && previous?.substatus !== substatus;
    const episode = previous === undefined ? 0 : previous.episode + Number(transition);
    const since = transition ? now : (lastEpisode?.since ?? DateTime.makeUnsafe(issue.firstSeen));
    yield* Effect.annotateCurrentSpan({ id, episode, transition, baseline });
    if (issue.status === "unresolved")
      yield* cursors.write(cursor, Episode, { episode, since, substatus });
    return { episode, since };
  });
  const lookup = Effect.fn("Sentry.lookup")(function* (id: string, retry: boolean) {
    yield* Effect.annotateCurrentSpan({ id });
    return yield* client.read(id, retry).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error._tag === "SentryError" && error.status === 404,
        () => Effect.succeedNone,
      ),
    );
  });
  const cycle = Effect.fn("Sentry.cycle")(function* (
    context: SourceContext,
    ids: ReadonlyArray<string>,
  ) {
    const { loops } = yield* context.subscriptions;
    if (loops.length === 0) {
      yield* Effect.logInfo("No Sentry subscriptions", { organization });
      yield* cursors.remove(active);
      return false;
    }
    const watching = yield* cursors.read(active, Schema.Boolean);
    const baseline = Option.isNone(watching);
    const catchup = new Set<SubscribedLoop>();
    for (const loop of loops) {
      if (!loop.backfill) {
        yield* cursors.remove(catchupKey(loop));
        continue;
      }
      const seen = yield* cursors.read(catchupKey(loop), Schema.String);
      if (!Option.contains(seen, subscription(loop))) catchup.add(loop);
    }
    const full = baseline || catchup.size > 0;
    yield* Effect.annotateCurrentSpan({
      organization,
      baseline,
      catchup: catchup.size,
      hints: ids.length,
    });
    const { intake } = context;
    const observe = Effect.fn("Sentry.observe")(function* (issue: Issue) {
      const now = yield* DateTime.now;
      const { episode, since } = yield* episodeOf(issue, baseline, now, intake);
      const item = key(issue.id);
      const targets = loops.filter(
        (loop) => DateTime.isGreaterThan(since, loop.since) || catchup.has(loop),
      );
      yield* intake.observe({
        item,
        stream,
        repository: Option.none(),
        ordinal: DateTime.toEpochMillis(now),
        cycleGeneration: yield* intake.generation(item),
        fingerprint: [organization, issue.id, episode],
        settledAt: issue.status === "unresolved" ? Option.none() : Option.some(now),
        changedAt: Option.some(since),
        loops: Option.some(targets.map((loop) => loop.name)),
        payload: payloadOf(issue, episode),
        revision: Option.none(),
        revokeScope: "all",
      });
      if (issue.status !== "unresolved") {
        yield* cursors.remove(episodeKey(issue.id));
        yield* Effect.logInfo("Removed a settled Sentry episode", {
          organization,
          id: issue.id,
          episode,
        });
      }
    });
    const refresh = Effect.fn("Sentry.refresh")(
      function* (id: string) {
        const issue = yield* lookup(id, true);
        if (Option.isNone(issue)) {
          yield* cursors.remove(episodeKey(id));
          return yield* intake.gone(stream, Option.none(), key(id));
        }
        yield* observe(issue.value);
      },
      Effect.catchTag("InvalidIssue", ({ id }) =>
        Effect.logWarning("Skipping an unsupported Sentry issue", { organization, id }),
      ),
    );
    for (const id of new Set(ids)) yield* refresh(id);
    if (!full && ids.length > 0) return false;
    const saved = yield* cursors.read(watermark, Schema.Finite);
    const last = Option.getOrElse(saved, () => 0);
    let highest = last;
    let cursor: string | undefined;
    pages: do {
      const page = yield* client.page(cursor);
      for (const issue of page.issues) {
        const seen = Date.parse(issue.lastSeen);
        if (!full && seen < last) break pages;
        highest = Math.max(highest, seen);
        yield* observe(issue);
      }
      cursor = page.next;
    } while (cursor !== undefined);
    const unsettled = yield* intake.unsettled(stream, Option.none());
    for (const { itemKey: item } of unsettled.slice(0, 50)) {
      const id = idOf(item);
      if (Option.isSome(id)) yield* refresh(id.value);
    }
    yield* cursors.write(watermark, Schema.Finite, highest);
    for (const loop of catchup)
      yield* cursors.write(catchupKey(loop), Schema.String, subscription(loop));
    yield* cursors.write(active, Schema.Boolean, true);
    yield* Effect.logDebug("Sentry read complete", { organization, highest, baseline });
    return true;
  });
  const read = (context: SourceContext, ids: ReadonlyArray<string>, checked = false) =>
    cycle(context, ids).pipe(
      Effect.matchEffect({
        onSuccess: (complete) => (complete || checked ? failures.replace([]) : Effect.void),
        onFailure: Effect.fn("Sentry.report")(function* (error) {
          yield* Effect.logWarning("Sentry read failed", { message: error.message });
          if (error._tag === "PluginError") return yield* error;
          const problems =
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 401 &&
            error.status !== 429
              ? yield* projectFailures(client)
              : [];
          yield* failures.replace(problems.length > 0 ? problems : [failure(settings, error)]);
        }),
      }),
      lock.withPermits(1),
    );
  const source: TriggerSource = {
    streams: [stream],
    labels: Option.none(),
    approval: Option.none(),
    describe: (item, stream, payload) => {
      const info = Schema.decodeUnknownOption(
        Schema.Struct({ shortId: Schema.String, title: Schema.String, url: Schema.URLFromString }),
      )(payload);
      return ItemRef.make({
        source: sentry,
        stream,
        key: item,
        label: Option.match(info, {
          onNone: () => item,
          onSome: (value) => value.shortId + " " + value.title,
        }),
        url: Option.map(info, (value) => value.url),
      });
    },
    current: Option.some(({ item, payload }) =>
      Effect.gen(function* () {
        const id = idOf(item);
        if (Option.isNone(id)) return CurrentItem.Gone();
        const issue = yield* lookup(id.value, false);
        if (Option.isNone(issue)) return CurrentItem.Gone();
        const queued = Option.getOrUndefined(savedEpisode(payload));
        const stored = yield* cursors.read(episodeKey(id.value), Episode);
        const latest = Option.getOrUndefined(stored);
        const episode = queued?.episode ?? latest?.episode ?? 0;
        if (
          (latest !== undefined && latest.episode > episode) ||
          (comeback(issue.value) && latest?.substatus !== issue.value.substatus)
        )
          return CurrentItem.Superseded();
        return CurrentItem.Present({ payload: payloadOf(issue.value, episode) });
      }).pipe(
        Effect.catch((error) => Effect.succeed(CurrentItem.Unknown({ reason: error.message }))),
      ),
    ),
    delivered: Option.some(({ body, headers }) => {
      if (headers["sentry-hook-resource"] !== "issue")
        return Effect.logInfo("Ignoring a non-issue Sentry delivery", {
          organization,
          resource: headers["sentry-hook-resource"],
        });
      const parsed = deliveryId(new TextDecoder().decode(body));
      return Option.isNone(parsed)
        ? Effect.fail(DeliveryRefused.make({ message: "Expected data.issue.id" }))
        : Queue.offer(hints, parsed.value.data.issue.id).pipe(Effect.asVoid);
    }),
    refresh: (hint) =>
      hint._tag === "Item"
        ? Option.match(idOf(hint.item), {
            onSome: (id) => Queue.offer(hints, id).pipe(Effect.asVoid),
            onNone: () => Effect.void,
          })
        : Effect.void,
    run: (context) =>
      Ref.set(running, Option.some(context)).pipe(
        Effect.andThen(
          Effect.all(
            [
              Effect.forever(
                read(context, []).pipe(
                  Effect.andThen(
                    Effect.timeoutOption(context.changed, settings.pollMinutes * 60000),
                  ),
                ),
              ),
              Effect.forever(
                Queue.takeAll(hints).pipe(Effect.flatMap((ids) => read(context, ids))),
              ),
            ],
            { concurrency: "unbounded" },
          ),
        ),
        Effect.andThen(Effect.never),
      ),
  };
  return {
    source,
    recheck: Effect.flatMap(
      Ref.get(running),
      Option.match({
        onNone: () => failures.replace([]),
        onSome: (context) => read(context, [], true),
      }),
    ),
  };
});
export class SentrySource extends Context.Service<
  SentrySource,
  Effect.Success<typeof makeSource>
>()("@usine/plugin-sentry/source/SentrySource") {
  static readonly layer = Layer.effect(SentrySource, makeSource);
}
