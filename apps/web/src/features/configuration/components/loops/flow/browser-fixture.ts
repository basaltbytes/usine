import { Schema } from "effect";
import type { Page } from "playwright";

/** What the store does with the loops of a Flow view test, beyond keeping each saved value. */
export type LoopFlowStore = {
  /** The configuration view JSON that `GET /api/configuration` returns. */
  readonly configuration: string;
  /** The JSON of the signed-in member's permission grants. */
  readonly permissions: string;
  /** Each loop's form JSON and text, by loop name. */
  readonly loops: Readonly<Record<string, { readonly value: unknown; readonly text: string }>>;
  /**
   * Loops that another member changes after the page read them, just before the page saves: the
   * cycle limit, a new outcome `approved-elsewhere`, and a blocked change that adds `needs-design`.
   */
  readonly changedElsewhere?: ReadonlyArray<string>;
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

type Write = { readonly loop: string; readonly value: unknown; readonly expected: number };

const writes = new WeakMap<Page, Array<Write>>();

const Replacement = Schema.Struct({ value: Schema.Unknown, expected: Schema.Finite });
const JsonRecord = Schema.Record(Schema.String, Schema.Unknown);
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
  const log: Array<Write> = [];
  writes.set(page, log);
  let head = 7;
  const entity = (loop: string) => {
    const stored = values.get(loop);
    return stored === undefined
      ? null
      : {
          key: { kind: "loop", identifier: loop },
          value: stored.value,
          text: stored.text,
          number: head,
        };
  };
  // Registered first, so every route below takes precedence: no request leaves the test.
  await page.route("**/api/**", (route) =>
    route.fulfill({ status: 404, json: { error: "NotFound", message: "Not in this test" } }),
  );
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: `{"permissions":${store.permissions}}`,
    }),
  );
  await page.route("**/api/overview", (route) =>
    route.fulfill({
      json: { _tag: "Ready", projects: [], loops: [], needsYou: [], dismissedNeeds: [] },
    }),
  );
  await page.route("**/api/configuration", (route) =>
    route.fulfill({ contentType: "application/json", body: store.configuration }),
  );
  await page.route("**/api/configuration/entities/loop/*", async (route) => {
    const request = route.request();
    const loop = decodeURIComponent(new URL(request.url()).pathname.split("/").at(-1) ?? "");
    if (request.method() === "GET") {
      const found = entity(loop);
      await route.fulfill(
        found === null
          ? { status: 404, json: { error: "ConfigurationNotFound", message: "Entity not found" } }
          : { json: found },
      );
      return;
    }
    const { value, expected } = Schema.decodeUnknownSync(Replacement)(request.postDataJSON());
    log.push({ loop, value, expected });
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
          error: "ConfigurationInvalid",
          message: "The configuration is invalid.",
          problems: problems.map((problem) => ({
            entity: { kind: "loop", identifier: problem.loop ?? loop },
            path: problem.path,
            message: problem.message,
          })),
        },
      });
      return;
    }
    if (expected !== head) {
      await route.fulfill({
        status: 409,
        json: {
          error: "StaleRevision",
          message: "The configuration changed since this editor read it.",
          expected,
          current: head,
        },
      });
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
export const loopFlowWrites = ({ page }: { readonly page: Page }) => writes.get(page) ?? [];
