import { QueryClient } from "@tanstack/react-query";
import { createMemoryHistory, createRouter } from "@tanstack/react-router";
import { WebRoutes } from "@usine/api/web";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { expect, it } from "vitest";
import { routeTree } from "~/route-tree.gen";

it("matches every URL the server opens in the web router", () => {
  const router = createRouter({
    routeTree,
    history: createMemoryHistory(),
    context: { queryClient: new QueryClient() },
  });
  for (const href of [
    WebRoutes.home(),
    WebRoutes.signIn({ link: "abc", error: "try again" }),
    WebRoutes.setup({ error: "failed" }),
    WebRoutes.taskPage(
      {
        project: ProjectId.make("example"),
        repository: RepositoryName.make("org/repo"),
        number: 7,
      },
      "walkthrough",
    ),
  ]) {
    const url = new URL(href, "https://app.example.test");
    const [, params, route] = router.getMatchedRoutes(url.pathname);
    expect(route, href).toBeDefined();
    expect(params["**"], href).toBeUndefined();
  }
});
