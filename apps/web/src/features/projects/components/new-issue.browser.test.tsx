// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProjectId } from "@usine/core/project";
import { RepositoryName } from "@usine/core/repository";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { page } from "vitest/browser";
import { NewIssue } from "./new-issue";
import { boardOverview } from "~/lib/projects/fixture";
import "~/index.css";

it("publishes the full text to the selected repository and only offers writable lanes", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = new QueryClient();
  const requests: Array<Request> = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json({
      repository: "acme/api",
      number: 42,
      url: "https://github.com/acme/api/issues/42",
    });
  };
  try {
    const lanes = boardOverview().projects.flatMap(({ board }) => board.lanes);
    flushSync(() =>
      root.render(
        <QueryClientProvider client={client}>
          <NewIssue
            project={ProjectId.make("tools")}
            repositories={[RepositoryName.make("acme/ui"), RepositoryName.make("acme/api")]}
            lanes={lanes}
          />
        </QueryClientProvider>,
      ),
    );
    await page.getByRole("button", { name: "New issue" }).click();
    await page.getByLabelText("Repository").selectOptions("acme/api");
    await page.getByLabelText("Title").fill("Backups");
    await page.getByLabelText("Body").fill("Line one\nLine two");
    const lane = page.getByLabelText("Destination lane");
    expect(lane.getByRole("option", { name: "Unmapped" }).elements()).toHaveLength(0);
    await lane.selectOptions("In progress");
    await page.getByRole("button", { name: "Create issue" }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toMatch(/\/api\/projects\/tools\/issues$/);
    expect(await requests[0]?.json()).toEqual({
      repository: "acme/api",
      title: "Backups",
      body: "Line one\nLine two",
      toLane: "authored:in-progress",
    });
  } finally {
    globalThis.fetch = original;
    flushSync(() => root.unmount());
    client.clear();
    host.remove();
  }
});
