import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { Environment, TypeReference, Variable } from "@usine/core/expression";
import { StreamName } from "@usine/core/plugin";
import { StreamView } from "@usine/api/configuration";
import type { Schema } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture, configurationFixture } from "~/lib/configuration/fixture";
import { configurationQuery } from "~/lib/configuration/queries";
import { LoopFields } from "./fields";

/** A stream that a test plugin declares, which no file of the web names. */
const ping = StreamView.make({
  name: StreamName.make("test.ping"),
  label: "ping",
  settingFields: [{ key: "every", label: "Every", default: 60 }],
  environment: Environment.make({
    types: [],
    variables: [Variable.make({ name: "item", type: TypeReference.make("string") })],
  }),
  condition: "required",
  repository: "source",
  subject: "none",
  labels: false,
  pullRequest: false,
  backfill: false,
  loopKeys: [],
});

/** Renders the loop editor of `value`, with the bundled streams and `ping` in the capabilities. */
const render = async (value: Schema.JsonObject): Promise<string> => {
  const queryClient = new QueryClient();
  const capabilities = capabilitiesFixture();
  queryClient.setQueryData(capabilitiesQuery().queryKey, {
    ...capabilities,
    streams: [...capabilities.streams, ping],
  });
  queryClient.setQueryData(configurationQuery().queryKey, configurationFixture());
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <LoopFields name="usine/ping" value={value} onChange={() => {}} problems={[]} />
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
};

it("lists a stream that the capabilities add, with its label and its settings", async () => {
  const markup = await render({
    trigger: { on: "test.ping", if: "true", every: 60 },
    agent: "developer",
    body: "Ping.",
  });
  expect(markup).toContain('<option value="github.issue">Issue</option>');
  expect(markup).toContain('<option value="github.pr">Pull request</option>');
  expect(markup).toMatch(/<option value="test\.ping" selected="">Ping<\/option>/u);
  expect(markup).toContain(">Every</label>");
  // Its items carry no labels and its loops post no check run.
  expect(markup).not.toContain("Labels: at least one");
  expect(markup).not.toContain("Check run");
  expect(markup).not.toContain("Item access");
});

it("shows the label and check run fields on a stream whose flags allow them", async () => {
  const markup = await render({
    trigger: { on: "github.pr", label: ["ready"] },
    agent: "developer",
    body: "Review.",
  });
  expect(markup).toMatch(/<option value="github\.pr" selected="">Pull request<\/option>/u);
  expect(markup).toContain("Labels: at least one");
  expect(markup).toContain("Check run");
  expect(markup).toContain("Item access");
  expect(markup).toContain("Workers");
  expect(markup).toContain("Leave empty to run on any configured worker.");
});
