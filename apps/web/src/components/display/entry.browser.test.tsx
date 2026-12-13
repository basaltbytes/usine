// @module-tag timing
import { Entry } from "@usine/core/display";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { ItemGroup } from "~/components/ui/item";
import { EntryLine } from "./entry";
import "~/index.css";

const decodeEntry = Schema.decodeUnknownSync(Schema.toCodecJson(Entry));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

it("draws an entry's state, label, summary, and link from the block alone", async () => {
  const entries = [
    decodeEntry({
      label: "Archived in Sentry",
      summary: "Issue <b>ACME-1</b> is archived.",
      link: { _tag: "Open", label: "Open the issue", url: "https://sentry.io/issues/1/" },
      state: "done",
    }),
    decodeEntry({ label: "Posted to the webhook", summary: null, link: null, state: "failed" }),
  ];
  flushSync(() =>
    root.render(
      <ItemGroup>
        {entries.map((entry) => (
          <EntryLine key={entry.label} entry={entry} />
        ))}
      </ItemGroup>,
    ),
  );
  const [done, failed] = page.getByRole("listitem").all();
  await expect
    .element(done!)
    .toHaveTextContent(
      "Done: Archived in SentryIssue <b>ACME-1</b> is archived.Open the issue(opens in a new tab)",
    );
  expect(host.querySelector("b")).toBeNull();
  await expect
    .element(done!.getByRole("link", { name: "Open the issue (opens in a new tab)" }))
    .toHaveAttribute("href", "https://sentry.io/issues/1/");
  await expect.element(failed!).toHaveTextContent("Failed: Posted to the webhook");
  expect(failed!.getByRole("link").all()).toHaveLength(0);
  const icons = [...host.querySelectorAll("[data-state] > svg")].map((icon) => icon.innerHTML);
  expect(new Set(icons).size).toBe(2);
});
