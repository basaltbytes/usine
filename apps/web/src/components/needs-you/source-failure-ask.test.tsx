import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LoopName } from "@usine/core/loop";
import { OperationName, PluginName, SourceFailure } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { SourceFailureNeed } from "@usine/api/needs";
import { Option } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, describe, it } from "vitest";
import { SourceFailureAsk } from "~/components/needs-you/source-failure-ask";
import { completion } from "~/lib/needs-you/fixture";

const status = "https://status.example/pager";
const settings = "https://pager.example/settings";

/**
 * A failure of the `test` plugin with `severity`, two repairs that open an address, and one that
 * names an operation, with the notice the server writes for it: a button for each address.
 * `located` gives it a loop and a repository.
 */
const need = (severity: SourceFailure["severity"], located = true) => {
  const id = "source-failure:test:reach:pager.example";
  const title = "pager.example is unreachable";
  const message = "No answer from **pager.example** after 3 attempts\\.";
  return SourceFailureNeed.make({
    id,
    source: PluginName.make("test"),
    failure: SourceFailure.make({
      key: "reach:pager.example",
      code: "test.unreachable",
      data: { host: "pager.example", attempts: 3 },
      severity,
      title,
      message,
      repository: located ? Option.some(RepositoryName.make("acme/demo")) : Option.none(),
      loop: located ? Option.some(LoopName.make("pong")) : Option.none(),
      repairs: [
        { _tag: "Open", label: "Status page", url: new URL(status) },
        { _tag: "Operation", operation: OperationName.make("test.recheck"), parameters: {} },
        { _tag: "Open", label: "Settings", url: new URL(settings) },
      ],
      cause: Option.none(),
    }),
    ...completion(id, {
      code: "test.unreachable",
      severity,
      title,
      message,
      actions: [
        ["Status page", status],
        ["Settings", settings],
      ],
    }),
  });
};

const render = (severity: SourceFailure["severity"], located = true) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <SourceFailureAsk need={need(severity, located)} />
    </QueryClientProvider>,
  );

const text = (markup: string) => markup.replace(/<[^>]+>/gu, "");

describe("SourceFailureAsk", () => {
  it("shows the severity the plugin gave the failure, with its name for screen readers", () => {
    for (const [severity, label] of [
      ["information", "Information"],
      ["warning", "Warning"],
      ["error", "Error"],
    ] as const) {
      const markup = render(severity);
      assert.include(markup, `data-severity="${severity}"`);
      assert.strictEqual(markup.match(/data-severity=/gu)?.length, 1);
      assert.include(text(markup), `${label}pager.example is unreachable`);
    }
  });

  it("shows the title, the loop and repository, and one button per address in order", () => {
    const markup = render("warning");
    assert.include(text(markup), "pager.example is unreachable");
    assert.include(text(markup), "pong · acme/demo");
    const links = [...markup.matchAll(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gu)].map(
      ([, href, label]) => [href, text(label ?? "")],
    );
    assert.deepStrictEqual(links, [
      [status, "Status page(opens in a new tab)"],
      [settings, "Settings(opens in a new tab)"],
    ]);
  });

  it("shows the sentence as plain text on the row of a failure without a loop or repository", () => {
    assert.include(text(render("error", false)), "No answer from pager.example after 3 attempts.");
  });
});
