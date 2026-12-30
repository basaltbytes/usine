import { Message, MessageCode } from "@usine/core/message";
import { refused } from "@usine/core/can";
import { accessOf, adminGrants, sessionJsonOf, sessionOf } from "~/lib/testing/access";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { PermissionGrant, ProjectScope } from "@usine/core/access";
import { ProjectId } from "@usine/core/project";
import {
  ConfigurationCapabilitiesView,
  ConfigurationView,
  LoopFileView,
  StreamView,
} from "@usine/api/configuration";
import { StreamName } from "@usine/core/plugin";
import { ReadyOverview } from "@usine/api/overview";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import {
  dogfoodLoopFiles,
  dogfoodLoopNames,
  dogfoodLoopValue,
  dogfoodProjectJson,
  dogfoodProjectViewJson,
} from "~/features/configuration/lib/flow/fixture";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture, configurationJson } from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { AccessContext, sessionQuery } from "~/lib/permissions";
import { routeTree } from "~/route-tree.gen";
import type { EntityWrite, LoopFlowStore } from "./browser-fixture";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    loopFlowResponses: (store: LoopFlowStore) => Promise<void>;
    loopFlowWrites: () => Promise<
      ReadonlyArray<{ readonly loop: string; readonly value: unknown; readonly expected: number }>
    >;
    flowEntityWrites: () => Promise<ReadonlyArray<EntityWrite>>;
    reducedMotion: (reduce: boolean) => Promise<void>;
  }
}

const agents = {
  "usine/start-dev": "developer",
  "usine/review-pr": "reviewer",
  "usine/act-on-findings": "developer",
  "usine/rebase-pr": "finisher",
} as const;

export const loopView = (
  name: string,
  stream: "github.issue" | "github.pr" | "schedule" | "sentry.issue",
  agent: string,
) => ({
  name,
  file: `projects/usine/loops/${name.slice("usine/".length)}.md`,
  stream,
  condition: stream === "schedule" ? "true" : null,
  label: [],
  without: [],
  settings: stream === "schedule" ? { cron: "0 6 * * 1", tz: "UTC" } : {},
  backfill: null,
  selector: null,
  repositories: ["basaltbytes/usine"],
  approval: "none",
  maxCycles: 3,
  permissions: "write",
  priority: null,
  check: null,
  step: "run",
  agent,
  prompt: "Run the loop.",
  paused: false,
  undeclaredLabels: [],
  labels: null,
  undeclaredLabelChanges: [],
  can: { pause: { allowed: true }, unpause: { allowed: true } },
});

export const configuration = {
  ...configurationJson,
  projects: [dogfoodProjectViewJson],
  loops: [
    ...dogfoodLoopNames.map((name) =>
      loopView(name, name === "usine/start-dev" ? "github.issue" : "github.pr", agents[name]),
    ),
    loopView("usine/weekly-audit", "schedule", "developer"),
  ],
  quarantinedLoops: [
    {
      name: "triage",
      file: "projects/usine/loops/triage.md",
      error: {
        _tag: "ConfigFileError",
        file: "projects/usine/loops/triage.md",
        stage: "reference",
        message: 'Unknown agent "triager": agents/triager.md is missing or invalid.',
      },
    },
    {
      // An upgrade quarantines a stored loop under the store's own path.
      name: "close-stale",
      file: "loops/usine/close-stale.md",
      error: {
        _tag: "ConfigFileError",
        file: "loops/usine/close-stale.md",
        stage: "schema",
        message: "Expected labels.on_green on an item loop with a CI policy",
      },
    },
  ],
};

/** The configuration that the page reads, with any labels that its project declares. */
type ShownConfiguration = Omit<typeof configuration, "projects"> & {
  readonly projects: ReadonlyArray<
    typeof dogfoodProjectJson & {
      readonly labels: ReadonlyArray<{ readonly name: string; readonly color?: string }>;
    }
  >;
};

export const store = (
  overrides: Partial<LoopFlowStore> = {},
  shown: ShownConfiguration = configuration,
): LoopFlowStore => ({
  configuration: JSON.stringify(shown),
  session: sessionJsonOf(JSON.stringify(adminGrants)),
  loops: Object.fromEntries(
    dogfoodLoopNames.map((name) => [
      name,
      { value: dogfoodLoopValue(name), text: dogfoodLoopFiles[name] },
    ]),
  ),
  ...overrides,
});

export const viewer = [
  PermissionGrant.make({
    permission: "read",
    scope: ProjectScope.make({ project: ProjectId.make("usine") }),
  }),
];

export const maintainer = [
  ...viewer,
  PermissionGrant.make({
    permission: "maintain",
    scope: ProjectScope.make({ project: ProjectId.make("usine") }),
  }),
];

/** The streams of the fixture, and one of a plugin whose items have no labels. */
const capabilities = () => {
  const fixture = capabilitiesFixture();
  return ConfigurationCapabilitiesView.make({
    ...fixture,
    streams: fixture.streams.flatMap((stream) =>
      stream.name === "github.issue"
        ? [
            stream,
            StreamView.make({
              ...stream,
              name: StreamName.make("sentry.issue"),
              label: "Sentry issue",
              labels: false,
            }),
          ]
        : [stream],
    ),
  });
};

/**
 * Gives each test of the file a page of its own. `open` renders the Loops page of a store, and
 * `mount` also waits for the canvas. `seedViews` puts the overview in the views that the page reads.
 */
export const flowPage = (seedViews: (client: QueryClient, overview: ReadyOverview) => void) => {
  let host: HTMLDivElement;
  let root: Root;
  let client: QueryClient;

  beforeEach(() => {
    document.documentElement.classList.add("dark");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  });

  const open = async (
    flowStore: LoopFlowStore = store(),
    permissions: ReadonlyArray<PermissionGrant> = adminGrants,
    width = 1440,
    webPages: "all" | "essential" = "all",
  ) => {
    await page.viewport(width, 900);
    // The pointer stays where the last test left it. Park it in the corner, off the canvas, so that
    // no node or line is hovered when the canvas mounts.
    await userEvent.hover(page.elementLocator(document.body), { position: { x: 0, y: 0 } });
    await commands.loopFlowResponses({
      ...flowStore,
      session: sessionJsonOf(JSON.stringify(permissions)),
    });
    const overview = ReadyOverview.make({ projects: [], loops: [], needsYou: [], webPages });
    client.setQueryData(capabilitiesQuery().queryKey, capabilities());
    seedViews(client, overview);
    client.setQueryData(sessionQuery().queryKey, sessionOf(permissions));
    const configuration = Schema.decodeUnknownSync(ConfigurationView)(
      JSON.parse(flowStore.configuration),
    );
    // As the server answers: pausing a loop needs operate, which only the admin here has.
    const operates = permissions.some(({ permission }) => permission === "admin");
    const pauseRefused = refused(
      Message.make({
        code: MessageCode.make("access.denied"),
        data: { needs: "operate" },
        message: "You need the operate permission on usine.",
      }),
    );
    client.setQueryData(
      configurationQuery().queryKey,
      ConfigurationView.make({
        ...configuration,
        loops: configuration.loops.map((loop) =>
          LoopFileView.make({
            ...loop,
            can: operates ? loop.can : { pause: pauseRefused, unpause: pauseRefused },
          }),
        ),
      }),
    );
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/projects/usine/loops"] }),
      context: { queryClient: client },
    });
    await router.load();
    flushSync(() =>
      root.render(
        <AccessContext.Provider value={accessOf(permissions)}>
          <QueryClientProvider client={client}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </AccessContext.Provider>,
      ),
    );
  };

  /** Opens the page and waits for the canvas. */
  const mount = async (...shown: Parameters<typeof open>) => {
    await open(...shown);
    await expect.element(page.getByRole("button", { name: /^review-pr/ })).toBeVisible();
  };

  return { client: () => client, mount, open };
};
