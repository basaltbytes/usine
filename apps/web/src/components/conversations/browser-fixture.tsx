import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import type { FactoryOverview } from "@usine/api/overview";
import { modelCatalog } from "@usine/core/agent/model-catalog";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { Locator } from "vitest/browser";
import { capabilitiesJson } from "~/lib/configuration/capabilities-json";
import {
  ada,
  conversationOperator,
  conversationServer,
  encodedResponse,
} from "~/lib/conversations/fixture";
import { type Session, sessionQuery } from "~/lib/permissions";
import { taskOverview } from "~/lib/tasks/fixture";
import { sessionOf } from "~/lib/testing/access";
import { overviewViewAnswer } from "~/lib/testing/views";
import { routeTree } from "~/route-tree.gen";

type Answer = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

type Visit = {
  readonly path: string;
  readonly session: Session;
  /** The overview that the server answers. Cache its views first to skip the loading state. */
  readonly overview: FactoryOverview;
};

/**
 * Returns a browser for one test, whose requests a new fake conversation server answers. It
 * replaces the global `fetch` until `close`.
 */
export const conversationBrowser = () => {
  let overview: FactoryOverview = taskOverview();
  const { server, fetch } = conversationServer(async (url) => {
    if (url.pathname === "/api/configuration/capabilities") return Response.json(capabilitiesJson);
    if (url.pathname === "/api/configuration/models") return Response.json(modelCatalog);
    const read = overviewViewAnswer(overview, url.pathname);
    return read === undefined
      ? encodedResponse(Schema.Array(Schema.Never), [])
      : Response.json(read);
  });
  let answer: Answer = fetch;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => answer(input, init);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div");
  document.body.append(host);
  let root: Root | undefined;
  /** Unmounts the page and empties its cache. The server keeps its state for the next visit. */
  const leave = () => {
    flushSync(() => root?.unmount());
    root = undefined;
    queryClient.clear();
  };
  return {
    server,
    queryClient,
    /** Answers later requests with what `wrap` makes of the current answers. */
    intercept: (wrap: (next: Answer) => Answer) => {
      answer = wrap(answer);
    },
    /** Renders the app at `path` and returns its router. */
    visit: async ({ path, session, overview: visited }: Visit) => {
      overview = visited;
      queryClient.setQueryData(sessionQuery().queryKey, session);
      const router = createRouter({
        routeTree,
        history: createMemoryHistory({ initialEntries: [path] }),
        context: { queryClient },
        defaultPendingMs: 0,
        defaultPendingMinMs: 0,
      });
      const mounted = createRoot(host);
      root = mounted;
      const loaded = router.load();
      flushSync(() =>
        mounted.render(
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>,
        ),
      );
      await loaded;
      return router;
    },
    leave,
    /** Leaves the page, removes it from the document, and restores the previous `fetch`. */
    close: () => {
      leave();
      host.remove();
      globalThis.fetch = previousFetch;
    },
  };
};

export type ConversationBrowser = ReturnType<typeof conversationBrowser>;

/** Visits `path` as `ada`, an operator. The server answers the views of the task overview. */
export const visitAsOperator = (browser: ConversationBrowser, path: string) =>
  browser.visit({
    path,
    session: sessionOf(conversationOperator, ada),
    overview: taskOverview(),
  });

/** Pastes `file` into the message box `box`. */
export const pasteFile = (box: Locator, file: File) => {
  const clipboardData = new DataTransfer();
  clipboardData.items.add(file);
  box.element().dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData }));
};

/** Returns the IDs of the conversations that the inbox lists, in order. */
export const inboxRows = () =>
  [...document.querySelectorAll<HTMLElement>("[data-inbox-row]")].map(
    ({ dataset }) => dataset.inboxRow,
  );
