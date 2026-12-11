import { Schema } from "effect";
import type { Page } from "playwright";

const Key = Schema.Struct({ kind: Schema.String, identifier: Schema.String });

const LoggedChange = Schema.Struct({
  key: Key,
  before: Schema.Json,
  after: Schema.Json,
  beforeText: Schema.String,
  afterText: Schema.String,
  /** The projects that the server's `project` filter counts the change to; none when absent. */
  projects: Schema.String.pipe(Schema.Array, Schema.optionalKey),
});

const LoggedRevision = Schema.Struct({
  number: Schema.Finite,
  actor: Schema.NullOr(Schema.String),
  time: Schema.String,
  message: Schema.NullOr(Schema.String),
  entities: Schema.Array(Key),
  changes: Schema.Array(LoggedChange),
  /** What the reader may do with the revision, as the server answers it. */
  can: Schema.optionalKey(Schema.Json),
});

/** Returns `revision` as the revision API answers it, without the test's `projects`. */
const detail = (
  revision: typeof LoggedRevision.Type,
  changes: ReadonlyArray<typeof LoggedChange.Type>,
) => ({
  can: { revertConfigurationRevision: { allowed: true } },
  ...revision,
  changes: changes.map(({ projects: _projects, ...change }) => change),
});

/**
 * Answers the revisions API from the revisions in `json`, with its `before`, `limit`, entity, and
 * `project` filters. Each change lists the projects that it is to in `projects`.
 */
export const configurationHistoryResponses = async (
  { page }: { readonly page: Page },
  json: string,
) => {
  const revisions = Schema.decodeSync(LoggedRevision.pipe(Schema.Array, Schema.fromJsonString))(
    json,
  );
  await page.route("**/api/configuration/revisions**", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const url = new URL(route.request().url());
    const project = url.searchParams.get("project");
    const ofProject = (revision: typeof LoggedRevision.Type) =>
      project === null
        ? revision.changes
        : revision.changes.filter(({ projects }) => projects?.includes(project) === true);
    if (url.pathname !== "/api/configuration/revisions") {
      const revision = revisions.find(
        ({ number }) => number === Number(url.pathname.split("/").at(-1)),
      );
      if (revision === undefined) return route.fulfill({ json: null });
      const changes = ofProject(revision);
      return route.fulfill({
        json: detail(revision, changes.length === 0 ? revision.changes : changes),
      });
    }
    const kind = url.searchParams.get("kind");
    const identifier = url.searchParams.get("identifier");
    const before = Number(url.searchParams.get("before") ?? Infinity);
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const selected = revisions.filter((revision) => {
      const keys = ofProject(revision).map(({ key }) => key);
      return (
        revision.number < before &&
        (kind === null
          ? keys.length > 0
          : keys.some((key) => key.kind === kind && key.identifier === identifier))
      );
    });
    return route.fulfill({
      json: {
        revisions: selected.slice(0, limit).map(({ number, actor, time, message, entities }) => ({
          number,
          actor,
          time,
          message,
          entities,
        })),
        nextBefore: selected.length > limit ? (selected[limit - 1]?.number ?? null) : null,
      },
    });
  });
};
