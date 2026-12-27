import { Schema } from "effect";
import type { Page } from "playwright";

/** What the store does with the loops of a Flow view test, beyond keeping each saved value. */
export type LoopFlowStore = {
  /** The configuration view JSON that `GET /api/views/configuration` returns. */
  readonly configuration: string;
  /** The JSON body of the signed-in member's session read. */
  readonly session: string;
  /** Each loop's form JSON and text, by loop name. */
  readonly loops: Readonly<Record<string, { readonly value: unknown; readonly text: string }>>;
  /**
   * Loops that another member changes after the page read them, just before the page saves: the
   * cycle limit, a new outcome `approved-elsewhere`, and a blocked change that adds `needs-design`.
   */
  readonly changedElsewhere?: ReadonlyArray<string>;
  /**
   * Labels, as `project/label`, that another member recolors after the page read them, just
   * before the page saves.
   */
  readonly labelsChangedElsewhere?: ReadonlyArray<string>;
  /** Problems that the loop check returns for a loop, by loop name, whatever its value. */
  readonly checks?: Readonly<
    Record<
      string,
      ReadonlyArray<{ readonly path: ReadonlyArray<string>; readonly message: string }>
    >
  >;
  /**
   * The first matching `when` returns `problems` or a failure with `status`. Other drafts pass.
   */
  readonly labelDrafts?: ReadonlyArray<{
    readonly when: Readonly<Record<string, string>>;
    readonly problems?: ReadonlyArray<{
      readonly path: ReadonlyArray<string>;
      readonly message: string;
    }>;
    readonly status?: number;
    readonly delayMs?: number;
    /** Waits for `releaseLabelDrafts` before answering. */
    readonly hold?: boolean;
  }>;
  /** Whether each save of a loop waits for `releaseLoopSaves`. */
  readonly holdSaves?: boolean;
  /**
   * Validation problems that the store returns for a save of a loop, by loop name. A problem names
   * the saved loop unless it names another loop in `loop`.
   */
  readonly invalid?: Readonly<
    Record<
      string,
      ReadonlyArray<{
        readonly loop?: string;
        readonly path: ReadonlyArray<string>;
        readonly message: string;
      }>
    >
  >;
};

/** A write of a configuration entity; a deletion has no value. */
export type EntityWrite = {
  readonly kind: string;
  readonly identifier: string;
  readonly value: unknown;
  readonly expected: number;
};

const writes = new WeakMap<Page, Array<EntityWrite>>();

/** Returns how a test holds the responses to its page's `requests` back, and how it releases them. */
const heldResponses = (requests: string) => {
  const releases = new WeakMap<Page, () => void>();
  return {
    /** Returns a promise that settles once the test releases the responses of `page`. */
    hold: (page: Page) => new Promise<void>((resolve) => releases.set(page, resolve)),
    release: ({ page }: { readonly page: Page }) => {
      const release = releases.get(page);
      if (release === undefined) throw new Error(`No ${requests} responses configured`);
      release();
      releases.delete(page);
    },
  };
};

const labelDrafts = heldResponses("label draft");
const loopSaves = heldResponses("loop save");

export const releaseLabelDrafts = labelDrafts.release;
export const releaseLoopSaves = loopSaves.release;

const Replacement = Schema.Struct({ value: Schema.Unknown, expected: Schema.Finite });
const Deletion = Schema.Struct({ expected: Schema.Finite });
const JsonRecord = Schema.Record(Schema.String, Schema.Unknown);
const ShownConfiguration = Schema.Struct({
  projects: Schema.Array(
    Schema.StructWithRest(Schema.Struct({ id: Schema.String, labels: Schema.Array(JsonRecord) }), [
      JsonRecord,
    ]),
  ),
});
const DeclaredLabels = Schema.Struct({ value: JsonRecord });

/** Returns the form JSON of `loop` after the other member's revision. */
const changedElsewhere = (loop: typeof JsonRecord.Type) => {
  const labels = Schema.decodeUnknownSync(DeclaredLabels)(loop.labels).value;
  return {
    ...loop,
    maxCycles: 5,
    labels: {
      _tag: "Some",
      value: {
        ...labels,
        onBlocked: { add: ["needs-design"], remove: [] },
        outcomes: {
          ...Schema.decodeUnknownSync(JsonRecord)(labels.outcomes ?? {}),
          "approved-elsewhere": { when: "A maintainer approved it.", add: [], remove: [] },
        },
      },
    },
  };
};

/**
 * Serves the configuration and loops of a Flow view test from an in-memory store with one revision
 * number for the whole configuration, as the real store has: a write must expect the current one.
 */
export const loopFlowResponses = async (
  { page }: { readonly page: Page },
  store: LoopFlowStore,
) => {
  const values = new Map(Object.entries(store.loops));
  const pending = new Set(store.changedElsewhere ?? []);
  const pendingLabels = new Set(store.labelsChangedElsewhere ?? []);
  const log: Array<EntityWrite> = [];
  writes.set(page, log);
  let head = 7;
  const shown = Schema.decodeUnknownSync(ShownConfiguration)(JSON.parse(store.configuration));
  // A label is an entity named `project/label`, and the project entity has no labels.
  const labels = new Map<string, unknown>(
    shown.projects.flatMap(({ id, labels }) =>
      labels.map((label) => [`${id}/${String(label.name)}`, label] as const),
    ),
  );
  const projects = new Map<string, unknown>(
    shown.projects.map(({ labels: _labels, ...project }) => [project.id, project]),
  );
  // As the server personalizes reads: a member who maintains no project here may change none.
  const { permissions } = Schema.decodeUnknownSync(
    Schema.Struct({ permissions: Schema.Array(Schema.Struct({ permission: Schema.String })) }),
  )(JSON.parse(store.session));
  const readOnly = !permissions.some(
    ({ permission }) => permission === "admin" || permission === "maintain",
  );
  const refusedEntry = {
    allowed: false,
    reason: { code: "access.denied", data: {}, message: "You need the maintain permission." },
  };
  const parsed = Schema.decodeUnknownSync(JsonRecord)(JSON.parse(store.configuration));
  const loops = Schema.decodeUnknownSync(Schema.Array(JsonRecord))(parsed["loops"] ?? []);
  const loopCan = readOnly
    ? { pause: refusedEntry, unpause: refusedEntry }
    : { pause: { allowed: true }, unpause: { allowed: true } };
  const entityCan = readOnly
    ? { replaceConfigurationEntity: refusedEntry, deleteConfigurationEntity: refusedEntry }
    : {
        replaceConfigurationEntity: { allowed: true },
        deleteConfigurationEntity: { allowed: true },
      };
  /** The configuration view, with the projects that the store has now, each with its labels. */
  const configuration = () =>
    JSON.stringify({
      ...parsed,
      loops: loops.map((loop) => ({ ...loop, can: loopCan })),
      projects: [...projects].map(([id, project]) => ({
        ...Schema.decodeUnknownSync(JsonRecord)(project),
        labels: [...labels].flatMap(([key, label]) => (key.startsWith(`${id}/`) ? [label] : [])),
      })),
    });
  const revision = (kind: string, identifier: string) => ({
    number: head,
    actor: "operator",
    time: "2026-12-04T10:00:00.000Z",
    message: null,
    entities: [{ kind, identifier }],
    changes: [],
  });
  const stale = (expected: number) => ({
    status: 409,
    json: {
      code: "configuration.stale_revision",
      data: { expected, current: head },
      message: "The configuration changed. Read it again before saving.",
    },
  });
  const notFound = {
    status: 404,
    json: {
      code: "configuration.not_found",
      data: { detail: "Entity not found" },
      message: 'Not found: "Entity not found"',
    },
  };
  /** Serves the reads and writes of the labels or projects in `entities`, by identifier. */
  const entityRoutes = (kind: "label" | "project", entities: Map<string, unknown>) =>
    page.route(`**/api/configuration/entities/${kind}/*`, async (route) => {
      const request = route.request();
      const identifier = decodeURIComponent(
        new URL(request.url()).pathname.split("/").at(-1) ?? "",
      );
      const found = entities.get(identifier);
      if (request.method() === "GET") {
        await route.fulfill(
          found === undefined
            ? notFound
            : {
                json: {
                  key: { kind, identifier },
                  value: found,
                  text: "",
                  number: head,
                  can: entityCan,
                },
              },
        );
        return;
      }
      if (kind === "label" && pendingLabels.delete(identifier) && found !== undefined) {
        entities.set(identifier, {
          ...Schema.decodeUnknownSync(JsonRecord)(found),
          color: "000000",
        });
        head += 1;
      }
      const removing = request.method() === "DELETE";
      const { expected } = Schema.decodeUnknownSync(Deletion)(request.postDataJSON());
      const value = removing
        ? null
        : Schema.decodeUnknownSync(Replacement)(request.postDataJSON()).value;
      log.push({ kind, identifier, value, expected });
      if (expected !== head) {
        await route.fulfill(stale(expected));
        return;
      }
      if (removing) entities.delete(identifier);
      else entities.set(identifier, value);
      head += 1;
      await route.fulfill({ json: revision(kind, identifier) });
    });
  const entity = (loop: string) => {
    const stored = values.get(loop);
    return stored === undefined
      ? null
      : {
          key: { kind: "loop", identifier: loop },
          value: stored.value,
          text: stored.text,
          number: head,
          can: entityCan,
        };
  };
  // Registered first, so every route below takes precedence: no request leaves the test. It matches
  // the path, not a `**/api/**` glob, which would also catch module URLs such as
  // `/@fs/…/packages/api/dist/…` and fail the imports of later test files on this page.
  await page.route(
    (url) => url.pathname.startsWith("/api/"),
    (route) =>
      route.fulfill({ status: 404, json: { error: "NotFound", message: "Not in this test" } }),
  );
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: store.session,
    }),
  );
  await page.route("**/api/views/navigation", (route) =>
    route.fulfill({
      json: { _tag: "Ready", identities: [], projects: [], loops: [], webPages: "all" },
    }),
  );
  await page.route("**/api/views/attention", (route) =>
    route.fulfill({ json: { needsYou: [], dismissedNeeds: [] } }),
  );
  await page.route("**/api/views/configuration", (route) =>
    route.fulfill({ contentType: "application/json", body: configuration() }),
  );
  await page.route("**/api/configuration/head", (route) =>
    route.fulfill({ json: { number: head } }),
  );
  await entityRoutes("label", labels);
  await entityRoutes("project", projects);
  const draftsReleased = labelDrafts.hold(page);
  // A label draft is a dry run: it answers with the test's answer for the draft, and saves nothing.
  await page.route("**/api/configuration/entities/label/*/draft", async (route) => {
    const request = route.request();
    const identifier = decodeURIComponent(request.url().split("/").at(-2) ?? "");
    const { value } = Schema.decodeUnknownSync(DeclaredLabels)(request.postDataJSON());
    const answer = store.labelDrafts?.find(({ when }) =>
      Object.entries(when).every(([field, expected]) => value[field] === expected),
    );
    if (answer?.hold === true) await draftsReleased;
    if (answer?.delayMs !== undefined)
      await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
    await route
      .fulfill(
        answer?.status === undefined
          ? {
              json: {
                key: { kind: "label", identifier },
                value: null,
                text: "",
                problems: answer?.problems ?? [],
              },
            }
          : {
              status: answer.status,
              json: {
                code: "usine.store_failed",
                data: { store: "configuration", operation: "check draft" },
                message:
                  "usine couldn't use its configuration store. Try again; the server log has the cause.",
              },
            },
      )
      // The page cancels the request of a draft that changed since.
      .catch(() => undefined);
  });
  const savesReleased = loopSaves.hold(page);
  // The loop check is a dry run: it answers with the test's problems for the loop and saves nothing.
  await page.route("**/api/configuration/loops/check", (route) => {
    const { name } = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String }))(
      route.request().postDataJSON(),
    );
    return route.fulfill({ json: { problems: store.checks?.[name] ?? [] } });
  });
  await page.route("**/api/configuration/entities/loop/*", async (route) => {
    const request = route.request();
    const loop = decodeURIComponent(new URL(request.url()).pathname.split("/").at(-1) ?? "");
    if (request.method() === "GET") {
      const found = entity(loop);
      await route.fulfill(found === null ? notFound : { json: found });
      return;
    }
    const { value, expected } = Schema.decodeUnknownSync(Replacement)(request.postDataJSON());
    log.push({ kind: "loop", identifier: loop, value, expected });
    if (store.holdSaves === true) await savesReleased;
    const before = values.get(loop);
    if (pending.delete(loop) && before !== undefined) {
      values.set(loop, {
        value: changedElsewhere(Schema.decodeUnknownSync(JsonRecord)(before.value)),
        text: before.text.replace("---\n", "---\nmax_cycles: 5\n"),
      });
      head += 1;
    }
    const problems = store.invalid?.[loop];
    if (problems !== undefined) {
      await route.fulfill({
        status: 422,
        json: {
          code: "configuration.invalid",
          data: {
            problems: problems.map((problem) => ({
              entity: { kind: "loop", identifier: problem.loop ?? loop },
              path: problem.path,
              message: problem.message,
            })),
          },
          message: "The configuration is invalid.",
        },
      });
      return;
    }
    if (expected !== head) {
      await route.fulfill(stale(expected));
      return;
    }
    const stored = values.get(loop);
    values.set(loop, { value, text: stored?.text ?? "" });
    head += 1;
    await route.fulfill({
      json: {
        number: head,
        actor: "operator",
        time: "2026-12-04T10:00:00.000Z",
        message: null,
        entities: [{ kind: "loop", identifier: loop }],
        changes: [{ key: { kind: "loop", identifier: loop }, before: stored?.value, after: value }],
      },
    });
  });
};

/** Returns the loop saves that the store received, in order. */
export const loopFlowWrites = ({ page }: { readonly page: Page }) =>
  (writes.get(page) ?? [])
    .filter(({ kind }) => kind === "loop")
    .map(({ identifier, value, expected }) => ({ loop: identifier, value, expected }));

/** Returns every entity write that the store received, in order. */
export const flowEntityWrites = ({ page }: { readonly page: Page }) => writes.get(page) ?? [];
