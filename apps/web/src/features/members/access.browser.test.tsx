// @module-tag timing
import { rawItemRef } from "@usine/core/item";
import { refused } from "@usine/core/can";
import { Message, MessageCode } from "@usine/core/message";
import { adminGrants, adminSession, sessionJsonOf, sessionOf } from "~/lib/testing/access";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture, configurationFixture } from "~/lib/configuration/fixture";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import {
  GitHubUserId,
  InstanceScope,
  PermissionGrant,
  ProjectScope,
  RoleBinding,
} from "@usine/core/access";
import { RunId } from "@usine/core/run";
import { LoopName } from "@usine/core/loop";
import { ProjectId } from "@usine/core/project";
import {
  RunSummaryView,
  AttemptSummaryView,
  RunDetailView,
  RunView,
  AttemptView,
} from "@usine/api/run";
import { ConfigurationView } from "@usine/api/configuration";
import { FactoryOverview, ProjectView, ReadyOverview } from "@usine/api/overview";
import { AttemptTask } from "@usine/core/attempt";
import { Record, Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { taskOverview, fullTask } from "~/lib/tasks/fixture";
import { sessionQuery } from "~/lib/permissions";
import { routeTree } from "~/route-tree.gen";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    accessResponses: (configuration: string, session: string) => Promise<void>;
  }
}

it.each([390])(
  "shows role bindings and token scopes and hides viewer actions at %i pixels",
  async (width) => {
    await page.viewport(width, width === 390 ? 844 : 900);
    await commands.reducedMotion(true);
    const bindings = [
      RoleBinding.make({
        name: "instance-admin",
        member: GitHubUserId.make(1),
        role: "admin",
        scope: InstanceScope.make(),
      }),
      RoleBinding.make({
        name: "project-operator",
        member: GitHubUserId.make(2),
        role: "operator",
        scope: ProjectScope.make({ project: ProjectId.make("usine") }),
      }),
      RoleBinding.make({
        name: "project-viewer",
        member: GitHubUserId.make(3),
        role: "viewer",
        scope: ProjectScope.make({ project: ProjectId.make("usine") }),
      }),
    ];
    const configuration = ConfigurationView.make({ ...configurationFixture(), bindings });
    const configurationJson = JSON.stringify(Schema.encodeSync(ConfigurationView)(configuration));
    await commands.configurationEditorResponses([], configurationJson);
    await commands.accessResponses(configurationJson, sessionJsonOf(JSON.stringify(adminGrants)));
    const template = fullTask().runs[0];
    if (template === undefined) throw new Error("Missing waiting run fixture");
    const run = RunView.make({
      item: rawItemRef(template.itemKey),
      ...template,
      id: RunId.make("approval-run"),
      loop: LoopName.make("usine/fix-ci"),
      task: "Do the work.",
      resultMessage: null,
      attempts: template.attempts.map((attempt) =>
        AttemptView.make({ ...attempt, task: AttemptTask.make("Do the work.") }),
      ),
    });
    const overview = ReadyOverview.make({
      ...taskOverview(),
      projects: taskOverview().projects.map((project) =>
        ProjectView.make({
          ...project,
          id: ProjectId.make("usine"),
          runs: [
            RunSummaryView.make({
              ...run,
              attempts: run.attempts.map((attempt) => AttemptSummaryView.make(attempt)),
            }),
          ],
        }),
      ),
      needsYou: [],
    });
    const overviewJson = JSON.stringify(Schema.encodeSync(FactoryOverview)(overview));
    const detail = RunDetailView.make({
      run,
      agentDefinitionChanged: false,
      eventDedupKey: "roles-capture",
      eventPayload: {},
      transcript: [],
      sessionState: [],
      earlierTranscript: [],
    });
    const detailJson = JSON.stringify(Schema.encodeSync(RunDetailView)(detail));
    // A viewer reads the same run with every action refused, as the server personalizes it.
    const denied = refused(
      Message.make({
        code: MessageCode.make("access.denied"),
        data: { needs: "operate", project: "usine" },
        message: "You need the operate permission on usine.",
      }),
    );
    const viewerDetailJson = JSON.stringify(
      Schema.encodeSync(RunDetailView)(
        RunDetailView.make({
          ...detail,
          run: RunView.make({ ...run, can: Record.map(run.can, () => denied) }),
        }),
      ),
    );
    const viewerOverviewJson = JSON.stringify(
      Schema.encodeSync(FactoryOverview)(
        ReadyOverview.make({
          ...overview,
          projects: overview.projects.map((project) =>
            ProjectView.make({
              ...project,
              runs: (project.runs ?? []).map((summary) =>
                RunSummaryView.make({ ...summary, can: Record.map(summary.can, () => denied) }),
              ),
            }),
          ),
        }),
      ),
    );
    await commands.approvalResponses(overviewJson, overviewJson, detailJson, detailJson);
    await commands.githubChangesResponse('{"attempts":[]}');
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
    const router = createRouter({
      routeTree,
      context: { queryClient: client },
      history: createMemoryHistory({ initialEntries: ["/members"] }),
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const device = width === 390 ? "phone" : "desktop";
    try {
      await router.load();
      flushSync(() =>
        root.render(
          <QueryClientProvider client={client}>
            <RouterProvider router={router} />
          </QueryClientProvider>,
        ),
      );
      for (const theme of ["dark", "light"]) {
        document.documentElement.classList.toggle("dark", theme === "dark");
        // An admin may give a token admin, or any permission on each project.
        const session = {
          ...adminSession,
          csrf: "",
          grantable: [
            ...adminGrants,
            ...(["read", "operate", "maintain"] as const).map((permission) =>
              PermissionGrant.make({
                permission,
                scope: ProjectScope.make({ project: ProjectId.make("usine") }),
              }),
            ),
          ],
        };
        await commands.accessResponses(configurationJson, JSON.stringify(session));
        client.setQueryData(sessionQuery().queryKey, session);
        // The admin reads the run again after the viewer of the previous theme.
        await commands.approvalResponses(overviewJson, overviewJson, detailJson, detailJson);
        await client.resetQueries({
          predicate: ({ queryKey }) =>
            JSON.stringify(queryKey).includes(run.id) ||
            JSON.stringify(queryKey).includes("overview"),
        });
        await router.navigate({ to: "/members" });
        await expect.element(page.getByRole("columnheader", { name: "Bindings" })).toBeVisible();
        for (const [role, href] of [
          ["admin · Instance", "/configuration/access/instance-admin"],
          ["operator · usine", "/projects/usine/access/project-operator"],
          ["viewer · usine", "/projects/usine/access/project-viewer"],
        ] as const) {
          await expect
            .element(page.getByRole("link", { name: role, exact: true }))
            .toHaveAttribute("href", href);
        }
        await expect.element(page.getByText("No bindings", { exact: true })).toBeVisible();
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
        await commands.configurationEditorScreenshot(`776-members-${device}-${theme}`);
        for (const binding of bindings) {
          await router.navigate(
            binding.scope._tag === "Project"
              ? {
                  to: "/projects/$project/access/$binding",
                  params: { project: binding.scope.project, binding: binding.name },
                }
              : { to: "/configuration/access/$binding", params: { binding: binding.name } },
          );
          await page.getByRole("button", { name: "Edit as text", exact: true }).click();
          const source = page.getByRole("textbox", { name: "Configuration text", exact: true });
          await expect
            .element(source)
            .toHaveValue(expect.stringContaining(`role: ${binding.role}`));
          await commands.configurationEditorScreenshot(`776-${binding.name}-${device}-${theme}`);
        }
        await router.navigate({ to: "/tokens" });
        await page.getByLabelText("Token name").fill("Project automation");
        await page.getByRole("checkbox", { name: "Read · usine", exact: true }).click();
        await page.getByRole("checkbox", { name: "Operate · usine", exact: true }).click();
        await expect
          .element(page.getByRole("button", { name: "Create token", exact: true }))
          .toBeVisible();
        await commands.configurationEditorScreenshot(`776-tokens-${device}-${theme}`);
        await expect
          .element(page.getByRole("checkbox", { name: "Read · usine", exact: true }))
          .toBeChecked();
        await expect
          .element(page.getByRole("checkbox", { name: "Operate · usine", exact: true }))
          .toBeChecked();
        await router.navigate({
          to: "/projects/$project/runs/$run",
          params: { project: "usine", run: run.id },
        });
        await expect
          .element(page.getByRole("button", { name: "Approve", exact: true }))
          .toBeVisible();
        await page.getByRole("button", { name: "More actions", exact: true }).click();
        await expect
          .element(page.getByRole("menuitem", { name: "Cancel run", exact: true }))
          .toBeVisible();
        await userEvent.keyboard("{Escape}");
        const viewer = bindings[2];
        if (viewer === undefined) throw new Error("Missing viewer fixture");
        await commands.accessResponses(
          configurationJson,
          sessionJsonOf(JSON.stringify(viewer.permissions)),
        );
        client.setQueryData(sessionQuery().queryKey, sessionOf(viewer.permissions));
        await commands.approvalResponses(
          viewerOverviewJson,
          viewerOverviewJson,
          viewerDetailJson,
          viewerDetailJson,
        );
        await client.resetQueries({
          predicate: ({ queryKey }) =>
            JSON.stringify(queryKey).includes(run.id) ||
            JSON.stringify(queryKey).includes("overview"),
        });
        await router.navigate({
          to: "/projects/$project/runs/$run",
          params: { project: "usine", run: run.id },
        });
        await expect
          .element(page.getByText("Waiting for approval", { exact: true }).first())
          .toBeVisible();
        await expect
          .element(page.getByRole("button", { name: "Approve", exact: true }))
          .not.toBeInTheDocument();
        // The menu keeps what a viewer may do: the links and the run ID.
        await page.getByRole("button", { name: "More actions", exact: true }).click();
        await expect.element(page.getByRole("menuitem", { name: /^Copy run ID/u })).toBeVisible();
        await expect
          .element(page.getByRole("menuitem", { name: "Cancel run", exact: true }))
          .not.toBeInTheDocument();
        await userEvent.keyboard("{Escape}");
        await expect.element(page.getByRole("menu")).not.toBeInTheDocument();
        await commands.configurationEditorScreenshot(`776-viewer-run-${device}-${theme}`);
      }
    } finally {
      flushSync(() => root.unmount());
      client.clear();
      host.remove();
      document.documentElement.classList.remove("dark");
      await commands.reducedMotion(false);
    }
  },
);
