import { type Brand, Effect, FileSystem, Option, Path, Schema } from "effect";
import type { Page, Route } from "playwright";
import { readDrafts, storedValues, templateValues } from "./draft-fixture.ts";
import { quarantinedLoopMessage, quarantinedLoopText } from "./quarantined-fixture.ts";

class ConfigurationEditorScreenshotError extends Schema.TaggedError<
  ConfigurationEditorScreenshotError,
  Brand.Brand<"@usine/web/features/configuration/components/editor/browser-fixture/ConfigurationEditorScreenshotError">
>(
  "@usine/web/features/configuration/components/editor/browser-fixture/ConfigurationEditorScreenshotError",
)("ConfigurationEditorScreenshotError", { path: Schema.String, cause: Schema.Defect() }) {}

interface WriteRequest {
  readonly method: string;
  readonly url: string;
  readonly payload: unknown;
}
/** The agents of the mocked configuration view. */
const ConfigurationAgents = Schema.fromJsonString(
  Schema.Struct({ agents: Schema.Array(Schema.JsonObject) }),
);
const FormWrite = Schema.Struct({ value: Schema.JsonObject });
const lookups = new WeakMap<Page, Map<string, Promise<Route>>>();

const allowed = { allowed: true };
const refused = {
  allowed: false,
  reason: {
    code: "access.denied",
    data: { needs: "admin" },
    message: "You need the admin permission on the instance.",
  },
};
/** The actions on an entity that the mocked API allows, by the member's permission. */
const entityCan = {
  admin: { replaceConfigurationEntity: allowed, deleteConfigurationEntity: allowed },
  read: { replaceConfigurationEntity: refused, deleteConfigurationEntity: refused },
};

export const delayConfigurationLookup = async (
  { page }: { readonly page: Page },
  identifier: string,
) => {
  let receive: (route: Route) => void;
  const request = new Promise<Route>((resolve) => {
    receive = resolve;
  });
  const pending = lookups.get(page) ?? new Map<string, Promise<Route>>();
  pending.set(identifier, request);
  lookups.set(page, pending);
  await page.route(`**/api/configuration/entities/agent/${identifier}`, (route) => receive(route));
};

export const releaseConfigurationLookup = async (
  { page }: { readonly page: Page },
  identifier: string,
) => {
  const request = lookups.get(page)?.get(identifier);
  if (request === undefined) throw new Error(`No delayed lookup for ${identifier}`);
  const route = await request;
  await route.fallback();
  await page.unroute(`**/api/configuration/entities/agent/${identifier}`);
  lookups.get(page)?.delete(identifier);
};

const saves = new WeakMap<Page, Promise<Route>>();

const SaveRequest = Schema.Struct({ save: Schema.String });

/**
 * Holds the next save of worker `local` until `releaseConfigurationSave`, and lists it as a
 * running save at `step`, after another save on the same revision at `worker-preflight`.
 */
export const delayConfigurationSave = async ({ page }: { readonly page: Page }, step: string) => {
  let receive: (route: Route) => void;
  const held = new Promise<Route>((resolve) => {
    receive = resolve;
  });
  saves.set(page, held);
  await page.route("**/api/configuration/writes", async (route) => {
    const { save } = Schema.decodeUnknownSync(SaveRequest)((await held).request().postDataJSON());
    await route.fulfill({
      json: [
        { save: "another-tab-save", expected: 2, step: "worker-preflight" },
        { save, expected: 2, step },
      ],
    });
  });
  await page.route("**/api/configuration/entities/worker/local", (route) =>
    route.request().method() === "PUT" ? receive(route) : route.fallback(),
  );
};

export const releaseConfigurationSave = async ({ page }: { readonly page: Page }) => {
  const save = saves.get(page);
  if (save === undefined) throw new Error("No delayed save");
  const route = await save;
  await route.fallback();
  await page.unroute("**/api/configuration/entities/worker/local");
  saves.delete(page);
};

const requests = new WeakMap<Page, WriteRequest[]>();

/** A draft answer that a test sets: the problems of `value`, sent after `delayMs`. */
const DraftAnswer = Schema.Struct({
  value: Schema.JsonObject,
  problems: Schema.Array(
    Schema.Struct({
      path: Schema.Array(Schema.Union([Schema.String, Schema.Finite])),
      message: Schema.String,
    }),
  ),
  delayMs: Schema.optionalKey(Schema.Finite),
});
type DraftAnswer = typeof DraftAnswer.Type;

const answers = new WeakMap<Page, DraftAnswer[]>();
const draftRequests = new WeakMap<Page, Schema.Json[]>();

/** Sets the problems that the draft endpoint answers for each value of `json`, a `DraftAnswer` list. */
export const configurationDraftAnswers = ({ page }: { readonly page: Page }, json: string) => {
  answers.set(page, [
    ...Schema.decodeSync(DraftAnswer.pipe(Schema.Array, Schema.fromJsonString))(json),
  ]);
};

/** The payloads that the configuration editor sent to the draft endpoint, oldest first. */
export const configurationDraftRequests = ({ page }: { readonly page: Page }) =>
  draftRequests.get(page) ?? [];

/** A text with the form JSON that the server reads from it. */
type ReadDraft = { readonly text: string; readonly value: Schema.JsonObject };

const isObject = Schema.is(Schema.JsonObject);
const isList = Schema.is(Schema.Array(Schema.Json));
const isString = Schema.is(Schema.String);

/** Returns `value` with every object's keys in order, to compare JSON values. */
const sorted = (value: Schema.Json): Schema.Json =>
  isList(value)
    ? value.map(sorted)
    : isObject(value)
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, field]) => [key, sorted(field)]),
        )
      : value;
const same = (left: Schema.Json, right: Schema.Json) =>
  JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));

const scalar = (value: Schema.Json) =>
  isString(value) && /^[A-Za-z/_.][\w./ -]*$/u.test(value) && !/^(true|false|null)$/u.test(value)
    ? value
    : JSON.stringify(value);

/**
 * Writes a JSON object as block YAML for the tests' texts: nested objects as blocks, lists in
 * flow style. The server writes the real text; this only has to read back as the same value here.
 */
const yamlText = (value: Schema.JsonObject, indent = ""): string =>
  Object.entries(value)
    .map(([key, field]) =>
      isObject(field)
        ? `${indent}${key}:\n${yamlText(field, `${indent}  `)}`
        : `${indent}${key}: ${isList(field) ? JSON.stringify(field) : scalar(field)}\n`,
    )
    .join("");

/** Returns the form JSON that a new entity of `kind` named `identifier` starts from. */
const templateValue = (kind: string, identifier: string): Schema.JsonObject | null => {
  switch (kind) {
    case "worker":
      return { name: identifier, kind: "local", max_concurrent_attempts: 1 };
    case "project":
      return { id: identifier, name: identifier, repositories: [], lanes: [] };
    case "repository":
      return { name: identifier };
    case "binding":
      return { name: identifier, role: "viewer" };
    case "loop":
      return { ...templateValues.loop, name: identifier };
    case "agent":
      return { ...templateValues.agent, name: identifier.slice(identifier.indexOf("/") + 1) };
    default:
      return null;
  }
};

/** Returns the stored value of the entity of `kind` that the mocked API serves. */
const storedValue = (kind: string): Schema.JsonObject =>
  Object.entries(storedValues).find(([entry]) => entry === kind)?.[1] ?? {};

export const configurationEditorRequests = ({ page }: { readonly page: Page }) =>
  requests.get(page) ?? [];

export const configurationEditorResponses = async (
  { page }: { readonly page: Page },
  rejections: readonly { readonly status: number; readonly body: string }[],
  configuration: string,
  permission: keyof typeof entityCan = "admin",
) => {
  const can = entityCan[permission];
  await page.route("**/api/views/navigation", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        _tag: "Ready",
        identities: [],
        projects: [],
        loops: [],
        webPages: "all",
      }),
    }),
  );
  await page.route("**/api/views/attention", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ needsYou: [], dismissedNeeds: [] }),
    }),
  );
  await page.route("**/api/upgrade", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        running: "1.0.0",
        channel: "latest",
        mode: "off",
        supported: false,
        available: null,
        phase: "idle",
        message: null,
        outcome: null,
      }),
    }),
  );
  const writes: WriteRequest[] = [];
  requests.set(page, writes);
  let number = 2;
  let text = "name: local\nkind: local\nmax_concurrent_attempts: 2\n";
  let slots = 2;
  draftRequests.set(page, []);
  answers.set(page, []);
  // Texts that the mocked server read or wrote, with their value.
  const known: Array<ReadDraft> = [...readDrafts];
  let exists = true;
  // What the last form saves of the agent `developer` and of a loop wrote, which later reads return.
  let savedAgent: Schema.JsonObject | undefined;
  let savedLoop = storedValue("loop");
  // The value that the last form save of a repository or a worker wrote, by kind.
  const saved = new Map<string, Schema.JsonObject>();
  const key = { kind: "worker", identifier: "local" };
  const revision = (number: number) => ({
    number,
    actor: "operator",
    time: "2026-10-28T10:00:00.000Z",
    message: "Increase worker slots",
    entities: [key],
    changes: [
      {
        key,
        before: { name: "local", kind: "local", max_concurrent_attempts: 1 },
        after: { name: "local", kind: "local", max_concurrent_attempts: 2 },
      },
    ],
  });
  const entityText = new Map([
    ["binding", "name: instance-admin\nmember: 1\nrole: admin\nscope: { _tag: Instance }\n"],
    [
      "project",
      "id: usine\nname: Usine\nrepositories: [basaltbytes/usine]\nlanes:\n  - name: Ready\n    sources: [{ label: ready }]\n  - name: Review\n    sources: [{ label: review }]\n",
    ],
    [
      "settings",
      "version: 1\nsettings:\n  ci_poll_interval: 60\n  max_children: 4\n  upgrade_channel: latest\n  upgrade_mode: propose\n",
    ],
    [
      "repository",
      "name: basaltbytes/usine\ntags: []\nlanes:\n  - name: Ready\n    sources: [{ label: ready }]\n  - name: Review\n    sources: [{ label: review }]\n",
    ],
    [
      "loop",
      '---\ntrigger: { on: issue, if: "true" }\nagent: developer\n---\nImplement {{ item.title }}.\n',
    ],
    ["label", 'name: ready\ncolor: "0e8a16"\ndescription: Ready for work\n'],
    ["agent", "---\nharness: codex\nmodel: gpt-6.1-sol\neffort: high\n---\nImplement.\n"],
  ]);
  await page.route("**/api/views/configuration", (route) => {
    const view = Schema.decodeSync(ConfigurationAgents)(configuration);
    const agents = view.agents.map((agent) => {
      if (agent.name !== "developer" || savedAgent === undefined) return agent;
      const { effort, ...saved } = savedAgent;
      const option = { id: "effort", label: "Effort", value: effort, valueLabel: effort };
      return { ...agent, ...saved, options: effort === undefined ? [] : [option] };
    });
    return route.fulfill({ json: { ...JSON.parse(configuration), agents } });
  });
  await page.route("**/api/workers", (route) =>
    route.fulfill({ contentType: "application/json", body: configuration }),
  );
  await page.route("**/api/configuration/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const parts = url.pathname.split("/");
    const last = decodeURIComponent(parts.at(-1) ?? "");
    // Loop checks and previews are dry runs, not writes. `loopEditorResponses` answers them, and a
    // late one from the previous test can arrive before that test's routes are registered again.
    if (url.pathname.startsWith("/api/configuration/loops/")) {
      await route.fallback();
      return;
    }
    const kind = parts.at(-2);
    if (url.pathname.endsWith("/draft")) {
      const payload = Schema.decodeUnknownSync(Schema.JsonObject)(request.postDataJSON());
      draftRequests.get(page)?.push(payload);
      const entity = { kind: parts.at(-3), identifier: decodeURIComponent(parts.at(-2) ?? "") };
      const value = payload.value;
      if (Schema.is(Schema.JsonObject)(value)) {
        const answer = answers.get(page)?.find((entry) => same(entry.value, value));
        if (answer?.delayMs !== undefined)
          await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
        const found = known.find((entry) => same(entry.value, value));
        const written = found?.text ?? yamlText(value);
        if (found === undefined) known.push({ text: written, value });
        await route
          .fulfill({
            json: { key: entity, value, text: written, problems: answer?.problems ?? [] },
          })
          // The page cancels the request of a draft that changed since.
          .catch(() => undefined);
        return;
      }
      const found = known.find((entry) => entry.text === payload.text);
      await route.fulfill({
        json: { key: entity, value: found?.value ?? null, text: payload.text, problems: [] },
      });
      return;
    }
    if (url.pathname.startsWith("/api/configuration/templates/")) {
      const identifier = decodeURIComponent(last);
      const value = templateValue(kind ?? "", identifier);
      const written = value === null ? "" : yamlText(value);
      if (value !== null && kind !== "loop" && kind !== "agent")
        known.push({ text: written, value });
      await route.fulfill({
        json: { key: { kind, identifier }, value, text: written, problems: [] },
      });
      return;
    }
    if (request.method() !== "GET") {
      writes.push({ method: request.method(), url: url.pathname, payload: request.postDataJSON() });
      const refusal = rejections[writes.length - 1];
      if (refusal !== undefined) {
        if (refusal.status === 409) {
          number++;
          text = "name: local\nkind: local\nmax_concurrent_attempts: 4\n";
          slots = 4;
        }
        await route.fulfill({
          status: refusal.status,
          contentType: "application/json",
          body: refusal.body,
        });
        return;
      }
      number++;
      if (request.method() === "DELETE") exists = false;
      if (request.method() === "PUT" && kind === "agent")
        savedAgent = Option.match(Schema.decodeUnknownOption(FormWrite)(request.postDataJSON()), {
          onNone: () => savedAgent,
          onSome: ({ value }) => value,
        });
      if (request.method() === "PUT" && kind === "loop")
        savedLoop = Option.match(Schema.decodeUnknownOption(FormWrite)(request.postDataJSON()), {
          onNone: () => savedLoop,
          onSome: ({ value }) => value,
        });
      if (request.method() === "PUT" && (kind === "repository" || kind === "worker"))
        Option.map(Schema.decodeUnknownOption(FormWrite)(request.postDataJSON()), ({ value }) =>
          saved.set(kind, value),
        );
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(revision(number)),
      });
      return;
    }
    if (last === "head") {
      await route.fulfill({ json: { number } });
      return;
    }
    if (url.pathname === "/api/configuration/repositories") {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(["basaltbytes/usine", "basaltbytes/new-project"]),
      });
      return;
    }
    if (url.pathname.startsWith("/api/configuration/labels/")) {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify([
          { name: "ready", color: "00ff00", description: "Ready for work" },
          { name: "review", color: "aabbcc", description: null },
        ]),
      });
      return;
    }
    if (last === "revisions") {
      const before = url.searchParams.get("before");
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          revisions:
            url.searchParams.has("kind") &&
            (url.searchParams.get("kind") !== "worker" ||
              url.searchParams.get("identifier") !== "local")
              ? []
              : [revision(before === null ? number : 1)],
          nextBefore:
            before === null &&
            (!url.searchParams.has("kind") ||
              (url.searchParams.get("kind") === "worker" &&
                url.searchParams.get("identifier") === "local"))
              ? 2
              : null,
        }),
      });
      return;
    }
    if (parts.includes("revisions")) {
      const detail = revision(Number(last));
      await route.fulfill({
        json: {
          ...detail,
          can: { revertConfigurationRevision: { allowed: true } },
          changes: detail.changes.map((change) => ({
            ...change,
            beforeText: "name: local\nkind: local\nmax_concurrent_attempts: 1\n",
            afterText: "name: local\nkind: local\nmax_concurrent_attempts: 2\n",
          })),
        },
      });
      return;
    }
    if (last === "ghost") {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          key: { kind: "loop", identifier: "ghost" },
          value: {},
          text: quarantinedLoopText,
          number,
          can,
          quarantine: {
            _tag: "ConfigFileError",
            file: "loops/ghost.md",
            stage: "schema",
            message: quarantinedLoopMessage,
          },
        }),
      });
      return;
    }
    const stored = [
      "instance",
      "usine",
      "local",
      "start-dev",
      "usine/start-dev",
      "developer",
      "basaltbytes/usine",
      "ready",
      "instance-admin",
    ].includes(last);
    if (!stored || (last === "local" && !exists)) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({
          code: "configuration.not_found",
          data: { detail: "Entity not found" },
          message: 'Not found: "Entity not found"',
        }),
      });
      return;
    }
    const written = saved.get(kind ?? "");
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        key: { kind, identifier: last },
        value:
          written !== undefined
            ? written
            : kind === "worker"
              ? { ...storedValues.worker, max_concurrent_attempts: slots }
              : kind === "agent"
                ? (savedAgent ?? storedValues.agent)
                : kind === "loop"
                  ? savedLoop
                  : storedValue(kind ?? ""),
        text: written === undefined ? (entityText.get(kind ?? "") ?? text) : yamlText(written),
        number,
        can,
      }),
    });
  });
};

export const configurationEditorScreenshot = Effect.fn("configurationEditorScreenshot")(function* (
  { page }: { readonly page: Page },
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const output = path.resolve(`../../.impeccable/review/${name}.png`);
  yield* Effect.annotateCurrentSpan({ screenshot: name, path: output });
  yield* fs.makeDirectory(path.dirname(output), { recursive: true });
  yield* Effect.tryPromise({
    try: async () => {
      await page.mouse.move(0, 0);
      return page.screenshot({ path: output, fullPage: true, animations: "disabled" });
    },
    catch: (cause) => ConfigurationEditorScreenshotError.make({ path: output, cause }),
  });
  yield* Effect.logDebug("Configuration editor screenshot saved", {
    screenshot: name,
    path: output,
  });
});
