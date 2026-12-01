import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HarnessPresentation } from "@usine/agents/harness";
import { Harness } from "@usine/core/agent/brain";
import { MarkPath } from "@usine/core/agent/mark";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, describe, it } from "vitest";
import { HarnessName } from "~/components/harness-name";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";

/** A harness with a mark and one without, which only these tests define. */
const harnessDetails = [
  HarnessPresentation.make({
    id: Harness.make("marked"),
    label: "Marked harness",
    handoff: null,
    ownTools: null,
    mark: {
      light: {
        viewBox: [0, 0, 24, 24],
        paths: [MarkPath.make({ d: "M0 0H24V24H0Z", fill: "#111111" })],
      },
      dark: "light",
    },
  }),
  HarnessPresentation.make({
    id: Harness.make("plain"),
    label: "Plain harness",
    handoff: null,
    ownTools: null,
  }),
];

/** Renders `harness`'s name, with the capabilities loaded unless `loaded` is false. */
const render = (harness: string, loaded = true) => {
  const queryClient = new QueryClient();
  if (loaded)
    queryClient.setQueryData(capabilitiesQuery().queryKey, {
      ...capabilitiesFixture(),
      harnessDetails,
    });
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <HarnessName harness={Harness.make(harness)} />
    </QueryClientProvider>,
  );
};

const text = (markup: string) => markup.replace(/<[^>]+>/gu, "");

describe("HarnessName", () => {
  it("shows the harness's mark before its label", () => {
    const markup = render("marked");
    const mark = markup.indexOf('data-slot="brand-mark"');
    assert.isAtLeast(mark, 0);
    assert.include(markup, '<path d="M0 0H24V24H0Z" fill="#111111"');
    assert.isBelow(mark, markup.indexOf("Marked harness"));
    assert.strictEqual(text(markup), "Marked harness");
  });

  it("shows the label alone for a harness without a mark", () => {
    const markup = render("plain");
    assert.notInclude(markup, "<svg");
    assert.strictEqual(text(markup), "Plain harness");
  });

  it("shows the ID alone until the capabilities load, and for a harness they don't list", () => {
    for (const markup of [render("marked", false), render("removed")]) {
      assert.notInclude(markup, "<svg");
    }
    assert.strictEqual(text(render("marked", false)), "marked");
    assert.strictEqual(text(render("removed")), "removed");
  });
});
