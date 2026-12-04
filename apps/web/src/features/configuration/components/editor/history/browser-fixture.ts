import { Option, Schema } from "effect";
import type { Page } from "playwright";

/**
 * Answers the revisions API from the revisions in `json`, with its `before`, `limit`, entity, and
 * `project` filters. A project has no repositories other than the ones in its own changes.
 */
export const configurationHistoryResponses = async (
  { page }: { readonly page: Page },
  json: string,
) => {
  const { ConfigurationRevisionView } = await import("@usine/orchestrator/operator/http");
  const { projectChanges } = await import("@usine/config/configuration");
  const { ProjectId } = await import("@usine/core/project");
  const codec = Schema.toCodecJson(ConfigurationRevisionView);
  const revisions = Schema.decodeSync(codec.pipe(Schema.Array, Schema.fromJsonString))(json);
  await page.route("**/api/configuration/revisions**", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const url = new URL(route.request().url());
    if (url.pathname !== "/api/configuration/revisions") {
      const revision = revisions.find(
        ({ number }) => number === Number(url.pathname.split("/").at(-1)),
      );
      return route.fulfill({
        json: revision === undefined ? null : Schema.encodeSync(codec)(revision),
      });
    }
    const kind = url.searchParams.get("kind");
    const identifier = url.searchParams.get("identifier");
    const before = Number(url.searchParams.get("before") ?? Infinity);
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const project = url.searchParams.get("project");
    const selected = revisions.filter((revision) => {
      const keys =
        project === null
          ? revision.entities
          : projectChanges(
              revision.changes.map(({ key, before, after }) => ({
                key,
                before: Option.fromNullOr(before),
                after: Option.fromNullOr(after),
              })),
              ProjectId.make(project),
              [],
            ).map(({ key }) => key);
      return (
        revision.number < before &&
        (kind === null
          ? keys.length > 0
          : keys.some((key) => key.kind === kind && key.identifier === identifier))
      );
    });
    return route.fulfill({
      json: {
        revisions: selected.slice(0, limit).map((revision) => Schema.encodeSync(codec)(revision)),
        nextBefore: selected.length > limit ? (selected[limit - 1]?.number ?? null) : null,
      },
    });
  });
};
