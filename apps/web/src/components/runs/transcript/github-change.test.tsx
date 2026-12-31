import { GitHubLabelName } from "@usine/core/label";
import { ItemKey } from "@usine/core/item";
import { RepositoryName } from "@usine/core/repository";
import { LabelView } from "@usine/api/board";
import { LoopLabelsChangedView } from "@usine/api/run";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ReferenceScopeContext } from "~/components/references/scope";
import { LoopLabelsLine } from "./github-change";

const markup = (target: string) =>
  renderToStaticMarkup(
    <ReferenceScopeContext
      value={{
        project: undefined,
        repository: RepositoryName.make("basaltbytes/usine"),
        sources: [],
      }}
    >
      <LoopLabelsLine
        change={LoopLabelsChangedView.make({
          at: "2026-12-30T10:00:00.000Z",
          moment: "outcome",
          target,
          added: [
            LabelView.make({
              name: GitHubLabelName.make("ready-for-agent"),
              color: null,
              description: null,
            }),
          ],
          removed: [],
        })}
      />
    </ReferenceScopeContext>,
  );

const text = (html: string) => html.replaceAll(/<[^>]*>/gu, "");

// Catches a line that reads as a change on the run's own item when the labels are on another issue.
it("names the opened issue that usine labeled, and links to it", () => {
  const html = markup("42");
  expect(text(html)).toBe(
    "usine added ready-for-agent to #42 for the run&#x27;s outcome, as the loop declares",
  );
  expect(html).toContain('href="https://github.com/basaltbytes/usine/issues/42"');
});

it("names no issue for a change on the run's own item", () => {
  expect(text(markup(ItemKey.make('["github","basaltbytes/usine",42]')))).toBe(
    "usine added ready-for-agent for the run&#x27;s outcome, as the loop declares",
  );
});
