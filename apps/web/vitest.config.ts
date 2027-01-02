import { testTags } from "../../tooling/test/tags.mts";
import { configurationHistoryResponses } from "./src/features/configuration/components/editor/history/browser-fixture.ts";
import { bindingEditorResponses } from "./src/features/configuration/components/forms/binding/browser-fixture.ts";
import { accessResponses } from "./src/features/members/browser-fixture.ts";
import {
  workerPreflightResponses,
  finishWorkerPreflight,
} from "./src/features/configuration/components/workers/browser-fixture.ts";
import { emptyDeskJson } from "./src/lib/desk/browser-fixture.ts";
import { signInResponses } from "./src/features/sign-in/browser-fixture.ts";
import { loopEditorResponses } from "./src/features/configuration/components/forms/loop/browser-fixture.ts";
import {
  flowEntityWrites,
  loopFlowResponses,
  loopFlowWrites,
  releaseLabelDrafts,
  releaseLoopSaves,
} from "./src/features/configuration/components/loops/flow/browser-fixture.ts";
import {
  delayConfigurationLookup,
  delayConfigurationSave,
  releaseConfigurationLookup,
  releaseConfigurationSave,
  configurationEditorResponses,
  configurationEditorScreenshot,
  configurationEditorRequests,
  configurationDraftAnswers,
  configurationDraftRequests,
} from "./src/features/configuration/components/editor/browser-fixture.ts";
import { playwright } from "@vitest/browser-playwright";
import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";
import { configDefaults, defineConfig, mergeConfig } from "vitest/config";
import type { Page, Request, Route } from "playwright";
import vite from "./vite.config.ts";
import { webSecurityHeaders } from "./security.ts";

// Set on Workers from infra/hetzner/cloud-init.yaml, which use Debian's Chromium, not Playwright's.
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const browserOptions = executablePath === undefined ? {} : { launchOptions: { executablePath } };
// These tests get their own touch context. Turning touch emulation off again in a page that test
// files share leaves it without a mouse on a machine that has none, so `hover: hover` stops matching.
const touchTests = "src/**/*.touch.browser.test.tsx";
const boardMoveRequests = new WeakMap<Page, Array<{ url: string; body: unknown }>>();
/** Stops the request recording that `recordRequests` started, and returns the recorded URLs. */
const requestRecorders = new WeakMap<Page, () => Promise<Array<string>>>();
/** Every URL outside the test server. */
const EXTERNAL = /^(?!https?:\/\/(localhost|127\.0\.0\.1)[:/])/u;
const boardHistoryRequests = new WeakMap<Page, Array<string>>();
const delayedMoves = new WeakMap<Page, Promise<Route>>();
const delayedRunAgains = new WeakMap<Page, Promise<Route>>();
const interventionRequests = new WeakMap<
  Page,
  Array<{ url: string; body: unknown; headers: Array<string> }>
>();

/** Answers the interventions that `interventionResponses` holds. */
const interventionReleases = new WeakMap<Page, () => void>();

/** The approve request that `approvalResponses` delays until `answerApproval`, and the requests after it. */
interface ApprovalExchange {
  readonly request: Promise<Route>;
  /** Whether the approve request was answered; if so, the stubs serve the approved state. */
  answered: boolean;
  /** The number of overview requests received after the approve request was answered. */
  lateOverviews: number;
}
const approvals = new WeakMap<Page, ApprovalExchange>();
/** The calls of the operations route that `operationResponses` answers. */
interface OperationExchange {
  /** The operation and payload of each call, in arrival order. */
  readonly calls: Array<{ readonly operation: string; readonly payload: unknown }>;
  /** The calls that wait for `releaseOperations`. */
  readonly held: Array<Route>;
  readonly status: number;
  readonly body: string;
}
const operationExchanges = new WeakMap<Page, OperationExchange>();

/**
 * Answers an operation call with `status` and `body`. A successful call answers the approval that
 * `approvalResponses` stubs too, so the reads after it serve the approved state.
 */
const answerOperation = async (page: Page, route: Route, status: number, body: string) => {
  const approval = approvals.get(page);
  if (approval !== undefined && status < 300) approval.answered = true;
  await route.fulfill({ status, contentType: "application/json", body });
};
/** The `window` of each task and run statistics request, in arrival order. */
interface StatisticsRequests {
  readonly tasks: Array<string | null>;
  readonly runs: Array<string | null>;
}
interface TranscriptExchange {
  readonly earlier: Promise<Route>;
  readonly earlierBody: string;
  readonly requests: Array<{ after: string | null; before: string | null; attempt: string | null }>;
}
const transcriptExchanges = new WeakMap<Page, TranscriptExchange>();
const delayedStatistics = new WeakMap<Page, { window: string; releases: Array<() => void> }>();
const statisticsWindows = new WeakMap<Page, StatisticsRequests>();
// The overview response delay after approval, as on a busy instance (#463).
const SLOW_OVERVIEW_MS = 5_000;

/** The views group's reads of navigation, the attention entries, and the whole overview. */
const OVERVIEW_READS = "**/api/views/{navigation,attention,overview}";

/**
 * Answers a views group read with the view that the server derives from `overview`, the JSON of a
 * `FactoryOverview`, or answers 404 for a project that it doesn't have.
 */
const overviewAnswer = async (route: Route, overview: string) => {
  const { FactoryOverview } = await import("@usine/api/overview");
  const { overviewViewAnswer } = await import("./src/lib/testing/views.ts");
  const { Schema } = await import("effect");
  const view = Schema.decodeSync(Schema.fromJsonString(FactoryOverview))(overview);
  const path = new URL(route.request().url()).pathname;
  const answer = overviewViewAnswer(view, path);
  if (answer !== undefined) return route.fulfill({ json: answer });
  const project = path.split("/")[4];
  return route.fulfill({
    status: 404,
    json: {
      code: "usine.project_not_found",
      data: { project },
      message: `Project ${project} was not found.`,
    },
  });
};

/** Answers each project's board page and whole project from the overview that `overview` returns. */
const projectResponses = async (page: Page, overview: () => string) => {
  await page.unroute("**/api/views/projects/*");
  await page.unroute("**/api/views/projects/*/board");
  await page.route("**/api/views/projects/*", (route) => overviewAnswer(route, overview()));
  await page.route("**/api/views/projects/*/board", (route) => overviewAnswer(route, overview()));
};

// An unstubbed API request must stay on the test server.
const { proxy: _proxy, ...server } = vite.server ?? {};

export default mergeConfig(
  { ...vite, server },
  defineConfig({
    // Return 404 for unmatched paths instead of serving index.html with status 200.
    appType: "mpa",
    test: {
      tags: testTags,
      // Limits browser test workers so they do not oversubscribe the monorepo test run.
      maxWorkers: 2,
      attachmentsDir: "./node_modules/.cache/vitest/attachments",
      projects: [
        {
          extends: true,
          test: {
            name: "unit",
            include: ["src/**/*.test.{ts,tsx}", "react-compiler.test.ts"],
            exclude: [...configDefaults.exclude, "**/*.browser.test.tsx"],
          },
        },
        {
          extends: true,
          // A dependency cache from an earlier tree can pass the hash check without a dependency
          // these tests import; bundling it mid-run reloads the page under the tests.
          optimizeDeps: { force: true },
          test: {
            name: "browser",
            setupFiles: ["./src/lib/testing/session.ts"],
            include: ["src/**/*.browser.test.tsx"],
            // Locator actions wait up to the test timeout; Chromium is slow on a busy machine.
            testTimeout: 30_000,
            expect: { poll: { timeout: 10_000 } },
            // Hooks that render a page load its route code, which is as slow.
            hookTimeout: 30_000,
            browser: {
              enabled: true,
              headless: true,
              screenshotDirectory: "./node_modules/.cache/vitest/screenshots",
              provider: playwright(browserOptions),
              commands: {
                contentSecurityPolicy: async () => webSecurityHeaders()["content-security-policy"],
                // Records every request of the page until `recordedRequests`, and fails those that
                // would leave the test server, so that no test reaches the network.
                recordRequests: async ({ page }) => {
                  const requests: Array<string> = [];
                  const record = (request: Request) => requests.push(request.url());
                  const abort = (route: Route) => route.abort();
                  page.on("request", record);
                  await page.route(EXTERNAL, abort);
                  requestRecorders.set(page, async () => {
                    page.off("request", record);
                    await page.unroute(EXTERNAL, abort);
                    return requests;
                  });
                },
                // Stops recording, and returns the URLs that the page requested, in order.
                recordedRequests: async ({ page }) => {
                  const stop = requestRecorders.get(page);
                  requestRecorders.delete(page);
                  return stop === undefined ? [] : stop();
                },
                // Answers `GET /api/versions` for an instance at `release`, before v1.
                versionsResponse: async ({ page }, release: string) => {
                  await page.unroute("**/api/versions");
                  await page.route("**/api/versions", (route) =>
                    route.fulfill({
                      json: {
                        release,
                        api: "0.1.0",
                        major: null,
                        revision: null,
                        minimumClientRevision: null,
                      },
                    }),
                  );
                },
                // Refuses every views read as an instance at `server` refuses a client at `client`.
                versionMismatchResponses: async ({ page }, server: string, client: string) => {
                  await page.unroute("**/api/views/**");
                  await page.route("**/api/views/**", (route) =>
                    route.fulfill({
                      status: 426,
                      json: {
                        code: "api.version_mismatch",
                        data: { server, client },
                        message: `This app (${client}) and this instance (usine ${server}) must have the same version.`,
                      },
                    }),
                  );
                },
                accessResponses,
                bindingEditorResponses,
                sessionPermissions: async ({ page }) => {
                  const { adminSessionJson } = await import("./src/lib/testing/access.ts");
                  await page.route("**/api/auth/session", (route) =>
                    route.fulfill({ contentType: "application/json", body: adminSessionJson() }),
                  );
                },
                workerPreflightResponses,
                finishWorkerPreflight,
                signInResponses,
                loopEditorResponses,
                delayConfigurationLookup,
                releaseConfigurationLookup,
                delayConfigurationSave,
                releaseConfigurationSave,
                configurationEditorResponses,
                configurationHistoryResponses,
                configurationEditorRequests,
                configurationDraftAnswers,
                configurationDraftRequests,
                loopFlowResponses,
                loopFlowWrites,
                releaseLabelDrafts,
                releaseLoopSaves,
                flowEntityWrites,
                configurationEditorScreenshot: (context, name: string) =>
                  configurationEditorScreenshot(context, name).pipe(
                    Effect.provide(NodeServices.layer),
                    Effect.runPromise,
                  ),
                // Taps an element with a finger. `userEvent.click` moves a mouse there first.
                tap: async ({ iframe }, selector: string) => {
                  // `force`, because Playwright waits for an `aria-disabled` button to be enabled.
                  await iframe.locator(selector).tap({ force: true });
                },
                reducedMotion: async ({ page }, reduce: boolean) => {
                  await page.emulateMedia({ reducedMotion: reduce ? "reduce" : "no-preference" });
                },
                taskListAvatarResponse: async ({ page }) => {
                  await page.unroute("https://github.com/board-test.png?*");
                  await page.route("https://github.com/board-test.png?*", (route) =>
                    route.fulfill({ status: 404, body: "" }),
                  );
                },
                attentionResponses: async ({ page }, before: string, after: string) => {
                  let dismissed = false;
                  await page.route(OVERVIEW_READS, (route) =>
                    overviewAnswer(route, dismissed ? after : before),
                  );
                  await page.route("**/api/attention/*", (route) => {
                    dismissed = route.request().url().endsWith("/dismiss");
                    return route.fulfill({ contentType: "application/json", body: '{"ok":true}' });
                  });
                },
                loaderTranscriptResponses: async (
                  { page },
                  bodies: Readonly<
                    Record<"cold" | "tail" | "empty" | "earlier" | "oldest", string>
                  >,
                ) => {
                  let receive: (route: Route) => void;
                  const exchange: TranscriptExchange = {
                    earlier: new Promise<Route>((resolve) => {
                      receive = resolve;
                    }),
                    earlierBody: bodies.earlier,
                    requests: [],
                  };
                  transcriptExchanges.set(page, exchange);
                  await page.route("**/api/runs/loader-run/github-changes", (route) =>
                    route.fulfill({ contentType: "application/json", body: '{"attempts":[]}' }),
                  );
                  await page.route("**/api/views/runs/loader-run?*", async (route) => {
                    const url = new URL(route.request().url());
                    const after = url.searchParams.get("after");
                    const before = url.searchParams.get("before");
                    exchange.requests.push({
                      after,
                      before,
                      attempt: url.searchParams.get("attempt"),
                    });
                    if (before === "3") return receive(route);
                    const body =
                      before === "2" ? bodies.oldest : after === "4" ? bodies.tail : bodies.empty;
                    await route.fulfill({ contentType: "application/json", body });
                  });
                  await page.route("**/api/views/runs/loader-run", (route) => {
                    exchange.requests.push({ after: null, before: null, attempt: null });
                    return route.fulfill({ contentType: "application/json", body: bodies.cold });
                  });
                },
                releaseEarlierTranscript: async ({ page }) => {
                  const exchange = transcriptExchanges.get(page);
                  if (exchange === undefined)
                    throw new Error("No earlier transcript request configured");
                  const route = await exchange.earlier;
                  await route.fulfill({
                    contentType: "application/json",
                    body: exchange.earlierBody,
                  });
                },
                loaderTranscriptRequests: async ({ page }) =>
                  transcriptExchanges.get(page)?.requests ?? [],
                failureResolutionResponses: async (
                  { page },
                  before: string,
                  after: string,
                  detailBefore: string,
                  detailAfter: string,
                  attemptId: string,
                ) => {
                  let resolved = false;
                  await projectResponses(page, () => (resolved ? after : before));
                  await page.route("**/api/views/desk", (route) =>
                    route.fulfill({
                      contentType: "application/json",
                      body: emptyDeskJson,
                    }),
                  );
                  await page.route(OVERVIEW_READS, (route) =>
                    overviewAnswer(route, resolved ? after : before),
                  );
                  await page.route("**/api/views/runs/resolution-run", (route) =>
                    route.fulfill({
                      contentType: "application/json",
                      body: resolved ? detailAfter : detailBefore,
                    }),
                  );
                  await page.route("**/api/runs/resolution-run/resolve-failure", (route) => {
                    if (route.request().postDataJSON().attemptId !== attemptId)
                      return route.fulfill({ status: 409 });
                    resolved = true;
                    return route.fulfill({ contentType: "application/json", body: '{"ok":true}' });
                  });
                  await page.route("**/api/views/tasks/resolution/project/**", (route) =>
                    route.fulfill({
                      status: 404,
                      contentType: "application/json",
                      body: JSON.stringify({
                        code: "usine.item_not_found",
                        data: { repository: "resolution/project", item: 1 },
                        message: "Item resolution/project#1 isn't on the board.",
                      }),
                    }),
                  );
                  await page.route("**/api/runs/resolution-run/retry", (route) =>
                    route.fulfill({
                      status: 409,
                      contentType: "application/json",
                      body: JSON.stringify({
                        code: "run.retry_blocked",
                        data: {
                          runId: "resolution-run",
                          openRunId: "newer-run",
                          openLoop: "merge-base",
                        },
                        message:
                          "Run resolution-run can't run again while run newer-run of loop merge-base is open on the same item. Cancel run newer-run, or try again after it closes.",
                      }),
                    }),
                  );
                },
                upgradeResponses: async (
                  { page },
                  initial: string,
                  after: string,
                  timing: string,
                  rejection: string,
                ) => {
                  let current = initial;
                  await page.unroute("**/api/upgrade");
                  await page.unroute("**/api/upgrade/check");
                  await page.route("**/api/upgrade/check", (route) => {
                    const accepted =
                      timing === "check" && route.request().method() === "POST" && rejection === "";
                    if (accepted) current = after;
                    return accepted
                      ? route.fulfill({ contentType: "application/json", body: after })
                      : route.fulfill({
                          status: 409,
                          json: {
                            code: "usine.upgrade_refused",
                            data: { detail: rejection },
                            message: `Upgrade request failed. ${rejection}`,
                          },
                        });
                  });
                  await page.route("**/api/upgrade", (route) => {
                    if (route.request().method() === "GET")
                      return route.fulfill({ contentType: "application/json", body: current });
                    const accepted =
                      (timing === "cancel"
                        ? route.request().method() === "DELETE"
                        : route.request().postDataJSON().timing === timing) && rejection === "";
                    if (accepted) current = after;
                    return route.fulfill({
                      status: accepted ? 200 : 409,
                      contentType: "application/json",
                      body: accepted
                        ? '{"ok":true}'
                        : JSON.stringify({
                            code: "usine.upgrade_refused",
                            data: { detail: rejection || "Unexpected upgrade timing" },
                            message: `Upgrade request failed. ${rejection || "Unexpected upgrade timing"}`,
                          }),
                    });
                  });
                },
                // Answers each intervention with `status` and records it: at once, or after
                // `releaseInterventions` when `mode` is `deferred`.
                interventionResponses: async (
                  { page },
                  status: 200 | 503,
                  mode: "immediate" | "deferred" = "immediate",
                ) => {
                  interventionRequests.set(page, []);
                  const released = new Promise<void>((resolve) => {
                    if (mode === "immediate") resolve();
                    interventionReleases.set(page, resolve);
                  });
                  await page.unroute("**/api/agents");
                  await page.unroute("**/api/runs/intervention-test/*");
                  await page.route("**/api/agents", (route) =>
                    route.fulfill({
                      contentType: "application/json",
                      body: '["developer","reviewer"]',
                    }),
                  );
                  await page.route("**/api/runs/intervention-test/*", async (route) => {
                    interventionRequests.get(page)?.push({
                      url: route.request().url(),
                      body: route.request().postDataJSON(),
                      headers: Object.keys(await route.request().allHeaders()),
                    });
                    await released;
                    await route.fulfill({
                      status,
                      contentType: "application/json",
                      body: JSON.stringify(
                        status === 200
                          ? { ok: true }
                          : {
                              code: "usine.unavailable",
                              data: { feature: "operator_actions" },
                              message:
                                "GitHub isn't connected. Finish setup to use operator actions.",
                            },
                      ),
                    });
                  });
                },
                // Answers the interventions that `interventionResponses` holds.
                releaseInterventions: async ({ page }) => interventionReleases.get(page)?.(),
                // Replaces the run-again route that `interventionResponses` registers.
                runAgainResponse: async ({ page }, body: string, status: 200 | 409 = 200) => {
                  await page.unroute("**/api/runs/intervention-test/run-again");
                  await page.route("**/api/runs/intervention-test/run-again", async (route) => {
                    interventionRequests.get(page)?.push({
                      url: route.request().url(),
                      body: route.request().postDataJSON(),
                      headers: Object.keys(await route.request().allHeaders()),
                    });
                    await route.fulfill({ status, contentType: "application/json", body });
                  });
                },
                recordedInterventions: async ({ page }) => interventionRequests.get(page) ?? [],
                // Serves Run `approval-run` waiting for approval: `before` and `detailBefore` until
                // `answerApproval` answers the delayed approve request, then `detailAfter` and
                // `after`, with the overview delayed by 5 s.
                approvalResponses: async (
                  { page },
                  before: string,
                  after: string,
                  detailBefore: string,
                  detailAfter: string,
                ) => {
                  let receive: (route: Route) => void;
                  const exchange: ApprovalExchange = {
                    request: new Promise<Route>((resolve) => {
                      receive = resolve;
                    }),
                    answered: false,
                    lateOverviews: 0,
                  };
                  approvals.set(page, exchange);
                  await projectResponses(page, () => (exchange.answered ? after : before));
                  await page.unroute("**/api/views/desk");
                  await page.unroute(OVERVIEW_READS);
                  await page.unroute("**/api/views/runs/approval-run");
                  await page.unroute("**/api/runs/approval-run/approve");
                  await page.route("**/api/views/desk", (route) =>
                    route.fulfill({
                      contentType: "application/json",
                      body: emptyDeskJson,
                    }),
                  );
                  await page.route(OVERVIEW_READS, async (route) => {
                    if (!exchange.answered) return overviewAnswer(route, before);
                    exchange.lateOverviews += 1;
                    await new Promise((resolve) => setTimeout(resolve, SLOW_OVERVIEW_MS));
                    return overviewAnswer(route, after);
                  });
                  await page.route("**/api/views/runs/approval-run", (route) =>
                    route.fulfill({
                      contentType: "application/json",
                      body: exchange.answered ? detailAfter : detailBefore,
                    }),
                  );
                  await page.route("**/api/runs/approval-run/approve", (route) => receive(route));
                },
                // Answers the delayed approve request with `status` and `body`.
                answerApproval: async ({ page }, status: 200 | 409, body: string) => {
                  const exchange = approvals.get(page);
                  if (exchange === undefined) throw new Error("No approval stubbed");
                  const route = await exchange.request;
                  exchange.answered = true;
                  await route.fulfill({ status, contentType: "application/json", body });
                },
                lateOverviewRequests: async ({ page }) => approvals.get(page)?.lateOverviews ?? 0,
                // Answers each call of the operations route with `status` and `body`, after
                // `releaseOperations` when `hold` is set, and records its operation and payload.
                operationResponses: async (
                  { page },
                  status: number,
                  body: string,
                  hold: boolean,
                ) => {
                  const exchange: OperationExchange = { calls: [], held: [], status, body };
                  operationExchanges.set(page, exchange);
                  await page.unroute("**/api/operations/*");
                  await page.route("**/api/operations/*", async (route) => {
                    const path = new URL(route.request().url()).pathname;
                    exchange.calls.push({
                      operation: decodeURIComponent(path.slice(path.lastIndexOf("/") + 1)),
                      payload: route.request().postDataJSON(),
                    });
                    if (hold) exchange.held.push(route);
                    else await answerOperation(page, route, status, body);
                  });
                },
                // Answers the calls that `operationResponses` holds.
                releaseOperations: async ({ page }) => {
                  const exchange = operationExchanges.get(page);
                  if (exchange === undefined) throw new Error("No operation stubbed");
                  for (const route of exchange.held.splice(0))
                    await answerOperation(page, route, exchange.status, exchange.body);
                },
                // Returns the operation and payload of each call, in arrival order.
                recordedOperations: async ({ page }) => operationExchanges.get(page)?.calls ?? [],
                githubChangesResponse: async ({ page }, body: string) => {
                  await page.unroute("**/api/runs/*/github-changes");
                  await page.route("**/api/runs/*/github-changes", (route) =>
                    route.fulfill({ contentType: "application/json", body }),
                  );
                },
                delayBoardMove: async ({ page }) => {
                  let receive: (route: Route) => void;
                  const request = new Promise<Route>((resolve) => {
                    receive = resolve;
                  });
                  delayedMoves.set(page, request);
                  await page.unroute("**/api/projects/board-test/*/items/*/lane");
                  await page.route("**/api/projects/board-test/repo/items/*/lane", (route) =>
                    receive(route),
                  );
                },
                releaseBoardMove: async ({ page }) => {
                  const request = delayedMoves.get(page);
                  if (request === undefined) throw new Error("No delayed Board move");
                  const route = await request;
                  await route.fulfill({ contentType: "application/json", body: '{"ok":true}' });
                  delayedMoves.delete(page);
                },
                // Delays the next Run again request of any Run until `releaseRunAgain`.
                delayRunAgain: async ({ page }, detail: string) => {
                  await page.unroute("**/api/views/runs/run-dropped");
                  await page.route("**/api/views/runs/run-dropped", (route) =>
                    route.fulfill({ contentType: "application/json", body: detail }),
                  );
                  let receive: (route: Route) => void;
                  const request = new Promise<Route>((resolve) => {
                    receive = resolve;
                  });
                  delayedRunAgains.set(page, request);
                  await page.unroute("**/api/runs/*/run-again");
                  await page.route("**/api/runs/*/run-again", (route) => receive(route));
                },
                // Answers the delayed request with `status` and `body`, returning path and payload.
                releaseRunAgain: async ({ page }, status: 200 | 409, body: string) => {
                  const request = delayedRunAgains.get(page);
                  if (request === undefined) throw new Error("No delayed Run again");
                  const route = await request;
                  await route.fulfill({ status, contentType: "application/json", body });
                  delayedRunAgains.delete(page);
                  await page.unroute("**/api/runs/*/run-again");
                  return {
                    path: new URL(route.request().url()).pathname,
                    body: route.request().postDataJSON(),
                  };
                },
                // Serves the overview, the desk, and the task and run statistics of each window,
                // and records the `window` of each statistics request.
                statisticsResponses: async (
                  { page },
                  overview: string,
                  desk: string,
                  statistics: Readonly<Record<"7d" | "30d" | "all", string>>,
                  runStatistics: Readonly<Record<"7d" | "30d" | "all", string>>,
                ) => {
                  const requests: StatisticsRequests = { tasks: [], runs: [] };
                  statisticsWindows.set(page, requests);
                  await page.unroute(OVERVIEW_READS);
                  await page.unroute("**/api/views/desk");
                  await page.unroute("**/api/statistics*");
                  await page.unroute("**/api/statistics/runs*");
                  await page.route(OVERVIEW_READS, (route) => overviewAnswer(route, overview));
                  await page.route("**/api/views/desk", (route) =>
                    route.fulfill({ contentType: "application/json", body: desk }),
                  );
                  const serve =
                    (
                      bodies: Readonly<Record<"7d" | "30d" | "all", string>>,
                      windows: Array<string | null>,
                    ) =>
                    async (route: Route) => {
                      const window = new URL(route.request().url()).searchParams.get("window");
                      windows.push(window);
                      const delayed = delayedStatistics.get(page);
                      if (delayed !== undefined && delayed.window === window) {
                        await new Promise<void>((resolve) => delayed.releases.push(resolve));
                      }
                      return route.fulfill(
                        window === "7d" || window === "30d" || window === "all"
                          ? { contentType: "application/json", body: bodies[window] }
                          : { status: 400 },
                      );
                    };
                  await page.route("**/api/statistics*", serve(statistics, requests.tasks));
                  await page.route("**/api/statistics/runs*", serve(runStatistics, requests.runs));
                },
                delayStatistics: async ({ page }, window: string) => {
                  delayedStatistics.set(page, { window, releases: [] });
                },
                releaseStatistics: async ({ page }) => {
                  const delayed = delayedStatistics.get(page);
                  delayedStatistics.delete(page);
                  for (const release of delayed?.releases ?? []) release();
                },
                statisticsRequests: async ({ page }) =>
                  statisticsWindows.get(page) ?? { tasks: [], runs: [] },
                boardMoveRequests: async ({ page }) => boardMoveRequests.get(page) ?? [],
                boardLaneItemsResponse: async ({ page }, body: string) => {
                  await page.route("**/api/projects/*/lanes/*/items?*", (route) =>
                    route.fulfill({ contentType: "application/json", body }),
                  );
                },
                boardRunHistoryResponse: async ({ page }, body: string) => {
                  const requests: Array<string> = [];
                  boardHistoryRequests.set(page, requests);
                  await page.route("**/api/views/tasks/board-test/*/*/history", (route) => {
                    requests.push(new URL(route.request().url()).pathname);
                    return route.fulfill({ contentType: "application/json", body });
                  });
                },
                boardRunHistoryRequests: async ({ page }) => boardHistoryRequests.get(page) ?? [],
                boardResponses: async ({ page }, overview: string, moveStatus: 200 | 503) => {
                  await projectResponses(page, () => overview);
                  await page.unroute(OVERVIEW_READS);
                  await page.unroute("**/api/projects/board-test/*/items/*/lane");
                  await page.route(OVERVIEW_READS, (route) => overviewAnswer(route, overview));
                  const requests: Array<{ url: string; body: unknown }> = [];
                  boardMoveRequests.set(page, requests);
                  await page.route("**/api/projects/board-test/*/items/*/lane", (route) => {
                    requests.push({
                      url: route.request().url(),
                      body: route.request().postDataJSON(),
                    });
                    return route.fulfill({
                      status: moveStatus,
                      contentType: "application/json",
                      body: JSON.stringify(
                        moveStatus === 200
                          ? { ok: true }
                          : {
                              code: "usine.unavailable",
                              data: { feature: "operator_actions" },
                              message:
                                "GitHub isn't connected. Finish setup to use operator actions.",
                            },
                      ),
                    });
                  });
                },
              },
              instances: [
                { browser: "chromium", exclude: [...configDefaults.exclude, touchTests] },
                {
                  browser: "chromium",
                  name: "browser (touch)",
                  include: [touchTests],
                  provider: playwright({ ...browserOptions, contextOptions: { hasTouch: true } }),
                },
              ],
            },
          },
        },
      ],
    },
  }),
);
