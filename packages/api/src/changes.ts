import { ChangeTarget } from "@usine/core/changes";
import { GitHubItemKey } from "@usine/core/item";
import { canonicalRepositoryName, RepositoryName } from "@usine/core/repository";
import { type Brand, Context, Option, Schema } from "effect";
import { HttpApi, type HttpApiGroup } from "effect/http-api";

/** A replayable invalidation notice. A reset requests a fresh read after a replay gap. */
export class ChangeNotice extends Schema.Class<
  ChangeNotice,
  Brand.Brand<"@usine/api/changes/ChangeNotice">
>("@usine/orchestrator/ChangeNotice")({
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  reset: Schema.Boolean,
  changes: Schema.Array(ChangeTarget),
}) {}

/** The kind of a change target, such as `run` or `configuration`. */
export type ChangeKind = ChangeTarget["kind"];

/**
 * A change that makes a read stale: any change of `kind`; the change of `kind` whose ID is the
 * read's path parameter `param`; or an item of the repository that the path parameters
 * `repository` name, as owner and name.
 */
export type StaleRule =
  | { readonly kind: ChangeKind }
  | { readonly kind: ChangeKind; readonly param: string }
  | { readonly kind: "item"; readonly repository: readonly [owner: string, name: string] };

/**
 * What makes a read stale. `"never"` is a read that no notice refreshes, not even a reset. A read
 * whose `on` is empty is refreshed by a reset only. `utcDayRollover` also makes it stale when the
 * UTC day changes.
 */
export type Staleness =
  | "never"
  | { readonly on: ReadonlyArray<StaleRule>; readonly utcDayRollover: boolean };

/** The staleness of a read whose answer depends on its `X-Usine-View` header, by view name. */
export interface ViewStaleness {
  readonly views: Readonly<Record<string, Staleness>>;
  /** The view whose entry a request without the header uses. */
  readonly withoutView: string;
}

/**
 * The annotation that declares what makes a GET endpoint's answer stale. Every GET endpoint of the
 * contract carries it, such as `endpoint.annotate(StaleOn, staleOn({ kind: "run", param: "runId" }))`.
 */
export class StaleOn extends Context.Service<StaleOn, Staleness | ViewStaleness>()(
  "@usine/api/changes/StaleOn",
) {}

/** Returns the staleness of a read that a change matching any of `rules` makes stale. */
export const staleOn = (...rules: ReadonlyArray<StaleRule>): Staleness => ({
  on: rules,
  utcDayRollover: false,
});

/** Returns the staleness of a read that `rules` or a change of the UTC day make stale. */
export const staleOnAndDaily = (...rules: ReadonlyArray<StaleRule>): Staleness => ({
  on: rules,
  utcDayRollover: true,
});

type GroupsOf<Api> = Api extends HttpApi.HttpApi<string, infer Groups> ? Groups : never;
type ReadIds<Group> =
  Group extends HttpApiGroup.HttpApiGroup<infer Id, infer Endpoints, infer TopLevel>
    ? Endpoints extends { readonly identifier: infer Name extends string; readonly method: "GET" }
      ? TopLevel extends true
        ? Name
        : `${Id}.${Name}`
      : never
    : never;

/**
 * The key of a read in {@link staleness}: the OpenAPI operation ID of a GET endpoint of `Api`,
 * such as `operator.detail`, or that ID and a view name, such as `operator.overview:shell`.
 */
export type ReadKey<Api> = ReadIds<GroupsOf<Api>> | `${ReadIds<GroupsOf<Api>>}:${string}`;

interface Read {
  readonly id: string;
  readonly annotation: Option.Option<Staleness | ViewStaleness>;
}

const reads = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
): ReadonlyArray<Read> => {
  const found: Array<Read> = [];
  HttpApi.reflect(api, {
    onGroup: () => undefined,
    onEndpoint: ({ group, endpoint }) => {
      if (endpoint.method !== "GET") return;
      found.push({
        id: group.topLevel ? endpoint.identifier : `${group.identifier}.${endpoint.identifier}`,
        annotation: Context.getOption(endpoint.annotations, StaleOn),
      });
    },
  });
  return found;
};

/** Returns the OpenAPI operation ID of each GET endpoint of `api` that has no `StaleOn`. */
export const unannotatedReads = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
): ReadonlyArray<string> =>
  reads(api).flatMap(({ id, annotation }) => (Option.isNone(annotation) ? [id] : []));

/**
 * Returns the `StaleOn` annotation of each GET endpoint of `api` that has one, by OpenAPI
 * operation ID, as the OpenAPI document publishes it in `x-usine-stale-on`.
 */
export const declaredStaleness = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
): ReadonlyMap<string, Staleness | ViewStaleness> =>
  new Map(
    reads(api).flatMap(({ id, annotation }) =>
      Option.match(annotation, { onNone: () => [], onSome: (entry) => [[id, entry] as const] }),
    ),
  );

const entries = (
  id: string,
  entry: Staleness | ViewStaleness,
): ReadonlyArray<readonly [string, Staleness]> => {
  if (entry === "never" || "on" in entry) return [[id, entry]];
  const views = Object.entries(entry.views).map(
    ([view, staleness]) => [`${id}:${view}`, staleness] as const,
  );
  const withoutView = entry.views[entry.withoutView];
  return withoutView === undefined ? views : [...views, [id, withoutView]];
};

/**
 * Returns what makes each read of `api` stale, by {@link ReadKey}. A read whose answer depends on
 * its view has one entry per view, keyed `<operation ID>:<view>`, and one under its operation ID
 * for a request without the header. A GET endpoint without `StaleOn` has no entry.
 */
export const staleness = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
): ReadonlyMap<ReadKey<HttpApi.HttpApi<Id, Groups>>, Staleness> =>
  // SAFETY: each key is the operation ID of a GET endpoint of `api`, as `reads` builds it the way
  // the OpenAPI document does, or that ID and a view name, which is what `ReadKey` spells.
  new Map([...declaredStaleness(api)].flatMap(([id, entry]) => entries(id, entry))) as ReadonlyMap<
    ReadKey<HttpApi.HttpApi<Id, Groups>>,
    Staleness
  >;

const decodeItemKey = Schema.decodeUnknownOption(GitHubItemKey);
const decodeRepository = Schema.decodeUnknownOption(RepositoryName);

const ruleMatches = (
  rule: StaleRule,
  params: Readonly<Record<string, string>>,
  target: ChangeTarget,
): boolean => {
  if (rule.kind !== target.kind) return false;
  if ("param" in rule) return params[rule.param] === target.id;
  if (!("repository" in rule)) return true;
  // Until item keys are opaque (#1636), the item's repository is read from its key.
  const [owner, name] = rule.repository;
  const item = decodeItemKey(target.id);
  const repository = decodeRepository(`${params[owner]}/${params[name]}`);
  return (
    Option.isSome(item) &&
    Option.isSome(repository) &&
    canonicalRepositoryName(item.value[1]) === canonicalRepositoryName(repository.value)
  );
};

/**
 * Returns whether the change `target` makes stale the read that `entry` declares, whose path
 * parameters are `params`.
 */
export const isStale = (
  entry: Staleness,
  params: Readonly<Record<string, string>>,
  target: ChangeTarget,
): boolean => entry !== "never" && entry.on.some((rule) => ruleMatches(rule, params, target));

/**
 * Returns whether `notice` makes stale the read that `entry` declares, whose path parameters are
 * `params`. A reset makes every read stale except the `"never"` ones.
 */
export const isStaleAfter = (
  entry: Staleness,
  params: Readonly<Record<string, string>>,
  notice: Pick<ChangeNotice, "reset" | "changes">,
): boolean =>
  entry !== "never" &&
  (notice.reset || notice.changes.some((target) => isStale(entry, params, target)));
