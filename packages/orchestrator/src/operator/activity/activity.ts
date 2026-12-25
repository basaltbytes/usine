import {
  ActivityItemView,
  ActivityPageView,
  type KnownActivityEntryView,
} from "@usine/api/activity";
import type { ActivityLogQuery } from "@usine/api/operator";
import type { LoadedInstance } from "@usine/config/instance";
import {
  InstanceScope,
  ProjectScope,
  RequestPermissions,
  permits,
  type PermissionGrant,
  requirePermission,
} from "@usine/core/access";
import { type ProjectId, qualifyingProject } from "@usine/core/project";
import type {
  ActivityCursor,
  ActivityEntry,
  ActivityLog,
  ActivityScope,
} from "@usine/engine/activity";
import { GitHubItemKey } from "@usine/github/item";
import { isGitHubStream, pullRequestStreamName } from "@usine/github/items";
import { DateTime, Effect, Option, Schema } from "effect";
import { jsonBytes, PAGE_BYTES, pageOf } from "../page.ts";
import { activitySummary } from "./summary.ts";

const DEFAULT_LIMIT = 50;
const itemKeyParts = Schema.decodeOption(GitHubItemKey);
const itemView = Schema.decodeUnknownOption(ActivityItemView);

/** The bytes of a page without its entries, for the longest cursor. */
const ENVELOPE_BYTES = jsonBytes({ entries: [], next: Number.MAX_SAFE_INTEGER });

/** An entry without a repository belongs to the instance, so only its readers see it. */
const readableScope = (
  instance: LoadedInstance,
  grants: ReadonlyArray<PermissionGrant>,
): ActivityScope =>
  permits(grants, "read", InstanceScope.make())
    ? { _tag: "Instance" }
    : {
        _tag: "Repositories",
        repositories: instance.config.projects
          .filter(({ id }) => permits(grants, "read", ProjectScope.make({ project: id })))
          .flatMap(({ repositories }) => repositories),
      };

const cursorOf = ({ before, after }: ActivityLogQuery): ActivityCursor =>
  before !== undefined
    ? { _tag: "Before", sequence: before }
    : after !== undefined
      ? { _tag: "After", sequence: after }
      : { _tag: "Latest" };

/** Returns the project of the entry's repository, or of its loop, as configured now. */
const projectOf = (
  instance: LoadedInstance,
  { repository, loop }: ActivityEntry,
): Option.Option<ProjectId> => {
  const { projects } = instance.config;
  const project = Option.match(repository, {
    onSome: (name) => projects.find((candidate) => candidate.includes(name)),
    onNone: () => {
      const qualifier = Option.flatMap(loop, qualifyingProject);
      return projects.find(({ id }) => Option.contains(qualifier, id));
    },
  });
  return Option.map(Option.fromUndefinedOr(project), ({ id }) => id);
};

/** Returns the entry's issue or pull request, or `None` when its title or URL isn't usable. */
const entryItem = (entry: ActivityEntry, number: Option.Option<number>) =>
  Option.gen(function* () {
    const itemKey = yield* entry.itemKey;
    const { stream, title, url } = yield* entry.item;
    if (!isGitHubStream(stream)) return yield* Option.none();
    const kind = stream === pullRequestStreamName ? "pr" : "issue";
    return yield* itemView({ itemKey, kind, number: yield* number, title, url });
  });

const entryView = (instance: LoadedInstance, entry: ActivityEntry): KnownActivityEntryView => {
  const number = entry.itemKey.pipe(
    Option.flatMap(itemKeyParts),
    Option.map(([, , itemNumber]) => itemNumber),
  );
  const run = Option.zipWith(entry.run, entry.loop, (id, loop) => ({ id, loop }));
  return {
    ...entry.event,
    sequence: entry.sequence,
    at: DateTime.formatIso(entry.at),
    category: entry.category,
    failed: entry.failed,
    actor: Option.getOrNull(entry.actor),
    project: Option.getOrNull(projectOf(instance, entry)),
    repository: Option.getOrNull(entry.repository),
    item: Option.getOrNull(entryItem(entry, number)),
    run: Option.getOrNull(run),
    loop: Option.getOrNull(entry.loop),
    summary: activitySummary(entry.event, { actor: entry.actor, loop: entry.loop, number }),
  };
};

/**
 * Reads the page of the log that `query` selects, with only the entries that the caller can read.
 * Returns `None` for a project that the instance doesn't have.
 */
export const readActivityPage = Effect.fn("Operator.activity")(function* (
  log: ActivityLog["Service"],
  instance: LoadedInstance,
  query: ActivityLogQuery,
) {
  yield* Effect.annotateCurrentSpan({
    before: query.before,
    after: query.after,
    project: query.project,
    item: query.item,
    runId: query.run,
  });
  if (query.project !== undefined)
    yield* requirePermission("read", ProjectScope.make({ project: query.project }));
  const project = instance.config.projects.find(({ id }) => id === query.project);
  if (query.project !== undefined && project === undefined) {
    yield* Effect.logInfo("Activity read refused; the instance has no such project", {
      project: query.project,
    });
    return Option.none<ActivityPageView>();
  }
  const grants = yield* RequestPermissions;
  const page = yield* log.page({
    cursor: cursorOf(query),
    limit: query.limit ?? DEFAULT_LIMIT,
    scope: readableScope(instance, grants),
    categories: Option.fromUndefinedOr(query.category),
    project: Option.map(Option.fromUndefinedOr(project), ({ id, repositories }) => ({
      name: id,
      repositories,
    })),
    itemKey: Option.fromUndefinedOr(query.item),
    run: Option.fromUndefinedOr(query.run),
    failed: Option.fromUndefinedOr(query.failed),
  });
  const views = page.entries.map((entry) => entryView(instance, entry));
  const unusable = page.entries.filter(
    ({ item }, index) =>
      Option.exists(item, ({ stream }) => isGitHubStream(stream)) && views[index]?.item === null,
  );
  if (unusable.length > 0)
    yield* Effect.logInfo(
      "Activity entries shown without their item; its title or URL is unusable",
      {
        items: [...new Set(unusable.flatMap(({ itemKey }) => Option.toArray(itemKey)))],
      },
    );
  // `pageOf` counts the brackets of the list itself.
  const { entries, nextOffset } = pageOf(views, 0, views.length, PAGE_BYTES - ENVELOPE_BYTES + 2);
  const last = entries.at(-1);
  const more = page.more || nextOffset !== null;
  yield* Effect.logDebug("Read the activity log", { entries: entries.length, more });
  return Option.some(
    ActivityPageView.make({ entries, next: more && last !== undefined ? last.sequence : null }),
  );
});
