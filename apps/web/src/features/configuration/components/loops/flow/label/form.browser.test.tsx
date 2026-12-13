// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { GitHubLabelName } from "@usine/core/label";
import { ProjectId } from "@usine/core/project";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands, page } from "vitest/browser";
import { TextTooltipProvider } from "~/components/text-tooltip";
import type { FlowLabel } from "~/features/configuration/lib/flow/graph";
import { flowCopy } from "~/features/configuration/strings";
import { adminGrants, sessionJsonOf } from "~/lib/testing/access";
import type { LoopFlowStore } from "~/features/configuration/components/loops/flow/browser-fixture";
import {
  FlowContext,
  type FlowState,
  type LabelEditor,
} from "~/features/configuration/components/loops/flow/context";
import { LabelForm } from "./form";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    loopFlowResponses: (store: LoopFlowStore) => Promise<void>;
  }
}

const copy = flowCopy.label;

const label: FlowLabel = {
  name: GitHubLabelName.make("needs-design"),
  lane: null,
  color: "d4c5f9",
  accent: "d4c5f9",
  description: null,
};

const longDescription = "d".repeat(101);
const failingDescription = "Waits for a designer";
const slowDescription = "Waits for a slow check";

/** How long the fixture holds a delayed draft check answer. */
const CHECK_DELAY_MS = 1_000;
/** Lets a wait for a delayed answer outlast the delay on a busy runner. */
const delayedAnswer = { timeout: CHECK_DELAY_MS + 5_000 };

/**
 * Refuses the color b60205 and a description over 100 characters, fails the check of one
 * description, and passes another after `CHECK_DELAY_MS`.
 */
const labelDrafts: LoopFlowStore["labelDrafts"] = [
  {
    when: { color: "b60205" },
    problems: [{ path: ["color"], message: "Expected six hex digits" }],
    // Done comes well before this answer.
    delayMs: CHECK_DELAY_MS,
  },
  {
    when: { description: longDescription },
    problems: [{ path: ["description"], message: "Expected at most 100 characters" }],
    delayMs: CHECK_DELAY_MS,
  },
  { when: { description: failingDescription }, status: 500 },
  { when: { description: slowDescription }, delayMs: CHECK_DELAY_MS },
];

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;
let apply: ReturnType<typeof vi.fn<LabelEditor["apply"]>>;
let close: ReturnType<typeof vi.fn<() => void>>;

beforeEach(async () => {
  await commands.loopFlowResponses({
    configuration: JSON.stringify({ projects: [{ id: "usine", labels: [label] }] }),
    session: sessionJsonOf(JSON.stringify(adminGrants)),
    loops: {},
    labelDrafts,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  apply = vi.fn<LabelEditor["apply"]>();
  close = vi.fn<() => void>();
  const editor: LabelEditor = {
    project: ProjectId.make("usine"),
    stored: [label],
    declared: [label],
    lanes: [],
    loops: [],
    apply,
    remove: () => undefined,
  };
  const flow: FlowState = {
    editable: true,
    labelEditor: editor,
    creating: false,
    setCreating: () => undefined,
    declared: [label.name],
    labels: [label],
    lit: null,
    selected: null,
    failures: new Map(),
    open: null,
    setOpen: () => undefined,
    select: () => undefined,
    hover: () => undefined,
    edit: () => undefined,
    setField: () => undefined,
  };
  flushSync(() =>
    root.render(
      <QueryClientProvider client={client}>
        <TextTooltipProvider>
          <FlowContext value={flow}>
            <LabelForm label={label} editor={editor} close={close} />
          </FlowContext>
        </TextTooltipProvider>
      </QueryClientProvider>,
    ),
  );
});

afterEach(async () => {
  await expect.poll(() => client.isFetching(), delayedAnswer).toBe(0);
  flushSync(() => root.unmount());
  client.clear();
  host.remove();
});

const done = page.getByRole("button", { name: copy.done });
const description = page.getByRole("textbox", { name: copy.description });

it("keeps a color that the server refuses when Done comes before the check answers", async () => {
  await page.getByRole("button", { name: "#b60205" }).click();
  await done.click();
  await expect.element(page.getByText(copy.problems.color), delayedAnswer).toBeVisible();
  await expect
    .element(page.getByLabelText(copy.customColor))
    .toHaveAttribute("aria-invalid", "true");
  expect(apply).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "#0e8a16" }).click();
  await done.click();
  await expect.poll(() => close).toHaveBeenCalled();
  expect(apply).toHaveBeenCalledWith(
    label.name,
    { name: label.name, color: "0e8a16", description: null },
    [],
  );
});

it("keeps a description that the server refuses when Done comes before the check answers", async () => {
  await description.fill(longDescription);
  await done.click();
  await expect
    .element(description, delayedAnswer)
    .toHaveAccessibleDescription(copy.problems.description);
  await expect.element(description).toHaveAttribute("aria-invalid", "true");
  expect(apply).not.toHaveBeenCalled();
  await description.fill("Waits for design");
  await done.click();
  await expect.poll(() => close).toHaveBeenCalled();
  expect(apply).toHaveBeenCalledWith(
    label.name,
    { name: label.name, color: label.color, description: "Waits for design" },
    [],
  );
});

it("shows a failed check and applies nothing until a check answers", async () => {
  await description.fill(failingDescription);
  await done.click();
  await expect.element(page.getByRole("alert")).toBeVisible();
  expect(apply).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  await description.fill("Waits for design");
  await expect.element(page.getByRole("alert")).not.toBeInTheDocument();
  await done.click();
  await expect.poll(() => close).toHaveBeenCalled();
  expect(apply).toHaveBeenCalledOnce();
});

it("applies nothing when Cancel comes before the check answers", async () => {
  await description.fill(slowDescription);
  await done.click();
  await page.getByRole("button", { name: copy.cancel }).click();
  expect(close).toHaveBeenCalledOnce();
  await expect.poll(() => client.isFetching(), delayedAnswer).toBe(0);
  expect(apply).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
