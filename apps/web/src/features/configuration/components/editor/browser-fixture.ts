import { type Brand, Effect, FileSystem, Path, Schema } from "effect";
import type { Page, Route } from "playwright";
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
const lookups = new WeakMap<Page, Map<string, Promise<Route>>>();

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

export const configurationEditorRequests = ({ page }: { readonly page: Page }) =>
  requests.get(page) ?? [];

export const configurationEditorResponses = async (
  { page }: { readonly page: Page },
  rejections: readonly { readonly status: number; readonly body: string }[],
  configuration: string,
) => {
  const { EFFORTS } = await import("@usine/core/agent/brain");
  const { catalog, harnessPresentations } = await import("@usine/agents/harness");
  const { supervisorHarnesses } = await import("@usine/config/instance");
  const { StreamView } = await import("@usine/api/configuration");
  const { streamView } = await import("@usine/orchestrator/operator");
  const { bundledStreams } = await import("@usine/orchestrator/plugins/bundled");
  await page.route("**/api/overview", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        _tag: "Ready",
        projects: [],
        loops: [],
        needsYou: [],
        dismissedNeeds: [],
      }),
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
  let exists = true;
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
      "version: 1\nsettings:\n  poll_interval: 60\n  max_children: 4\n  upgrade_channel: latest\n  upgrade_mode: propose\nwebhooks: { mode: off }\n",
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
  await page.route("**/api/configuration", (route) =>
    route.fulfill({ contentType: "application/json", body: configuration }),
  );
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
    if (request.method() !== "GET") {
      writes.push({ method: request.method(), url: url.pathname, payload: request.postDataJSON() });
      const refusal = rejections[writes.length - 1];
      if (refusal !== undefined) {
        if (refusal.status === 409) {
          number++;
          text = "name: local\nkind: local\nmax_concurrent_attempts: 4\n";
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
    if (last === "capabilities") {
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          harnesses: catalog.ids,
          harnessDetails: harnessPresentations,
          supervisorHarnesses: supervisorHarnesses(catalog),
          efforts: EFFORTS,
          pools: catalog.pools,
          streams: Schema.encodeSync(Schema.Array(StreamView))(bundledStreams.map(streamView)),
        }),
      });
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
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(revision(Number(last))),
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
    const kind = parts.at(-2);
    const known = [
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
    if (!known || (last === "local" && !exists)) {
      await route.fulfill({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: "ConfigurationNotFound", message: "Entity not found" }),
      });
      return;
    }
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        key: { kind, identifier: last },
        value: {},
        text: entityText.get(kind ?? "") ?? text,
        number,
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
