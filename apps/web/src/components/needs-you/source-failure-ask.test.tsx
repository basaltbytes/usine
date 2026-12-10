import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LoopName } from "@usine/core/loop";
import { OperationName, PluginName, SourceFailure } from "@usine/core/plugin";
import { RepositoryName } from "@usine/core/repository";
import { SourceFailureNeed } from "@usine/api/needs";
import { Option } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, describe, it } from "vitest";
import { SourceFailureAsk } from "~/components/needs-you/source-failure-ask";

/**
 * A failure of the `test` plugin with `severity`, two repairs that open an address, and one that
 * names an operation.
 */
const need = (severity: SourceFailure["severity"]) =>
  SourceFailureNeed.make({
    id: "source-failure:test:reach:pager.example",
    source: PluginName.make("test"),
    failure: SourceFailure.make({
      key: "reach:pager.example",
      code: "test.unreachable",
      data: { host: "pager.example", attempts: 3 },
      severity,
      title: "pager.example is unreachable",
      message: "usine couldn't reach pager.example after 3 attempts.",
      repository: Option.some(RepositoryName.make("acme/demo")),
      loop: Option.some(LoopName.make("pong")),
      repairs: [
        { _tag: "Open", label: "Status page", url: new URL("https://status.example/pager") },
        { _tag: "Operation", operation: OperationName.make("test.recheck"), parameters: {} },
        { _tag: "Open", label: "Settings", url: new URL("https://pager.example/settings") },
      ],
      cause: Option.none(),
    }),
  });

const render = (severity: SourceFailure["severity"]) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <SourceFailureAsk need={need(severity)} />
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
      ["https://status.example/pager", "Status page(opens in a new tab)"],
      ["https://pager.example/settings", "Settings(opens in a new tab)"],
    ]);
  });
});
