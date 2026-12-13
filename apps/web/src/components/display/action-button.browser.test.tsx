// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Action } from "@usine/core/display";
import { Message, MessageCode } from "@usine/core/message";
import { Option, Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { CallOperation } from "~/hooks/use-call-operation";
import { ActionButton } from "./action-button";
import "~/index.css";

const decodeAction = Schema.decodeUnknownSync(Schema.toCodecJson(Action));

const outcome = Message.make({
  code: MessageCode.make("operation.completed"),
  data: { operation: "sentry.recheck", label: "Check again now" },
  message: "Done.",
});

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  queryClient = new QueryClient();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  queryClient.clear();
  host.remove();
});

const render = (action: Action, call: CallOperation) =>
  flushSync(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <ActionButton action={action} variant="outline" call={call} />
      </QueryClientProvider>,
    ),
  );

/** An operation action as the server sends it, with `fields` replacing the defaults. */
const operationJson = (fields: Readonly<Record<string, Schema.Json>>) => ({
  _tag: "Operation",
  label: "Check again now",
  operation: "sentry.recheck",
  parameters: { project: "acme", attempt: 2 },
  repository: "acme/api",
  confirm: false,
  can: { allowed: true },
  ...fields,
});

it("draws an open action as a link to its address in a new tab", async () => {
  const call = vi.fn<CallOperation>();
  render(
    decodeAction({
      _tag: "Open",
      label: "Open the token page in Sentry",
      url: "https://sentry.io/settings/tokens/",
    }),
    call,
  );
  const link = page.getByRole("link", {
    name: "Open the token page in Sentry (opens in a new tab)",
  });
  await expect.element(link).toHaveAttribute("href", "https://sentry.io/settings/tokens/");
  await expect.element(link).toHaveAttribute("target", "_blank");
  expect(call).not.toHaveBeenCalled();
});

it("disables an operation that the member may not call, with the reason's sentence", async () => {
  const call = vi.fn<CallOperation>();
  render(
    decodeAction(
      operationJson({
        can: {
          allowed: false,
          reason: {
            code: "access.denied",
            data: {},
            message: "You can't change the settings of acme\\_api.",
          },
        },
      }),
    ),
    call,
  );
  const button = page.getByRole("button", { name: "Check again now" });
  await expect.element(button).toBeDisabled();
  await expect
    .element(button)
    .toHaveAccessibleDescription("You can't change the settings of acme_api.");
  expect(call).not.toHaveBeenCalled();
});

it("calls the operation with its fields as the block gives them, disabled until the answer", async () => {
  let answer = (_outcome: Message) => {};
  const call = vi.fn<CallOperation>(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  render(decodeAction(operationJson({})), call);
  const button = page.getByRole("button", { name: "Check again now" });
  await button.click();
  expect(call).toHaveBeenCalledExactlyOnceWith({
    operation: "sentry.recheck",
    parameters: { project: "acme", attempt: 2 },
    repository: Option.some("acme/api"),
  });
  await expect.element(button).toBeDisabled();
  answer(outcome);
  await expect.element(button).toBeEnabled();
});

it("shows a refused call's sentence", async () => {
  const call = vi.fn<CallOperation>(() => Promise.reject(new Error("Sentry is unreachable.")));
  render(decodeAction(operationJson({ repository: null })), call);
  await page.getByRole("button", { name: "Check again now" }).click();
  expect(call).toHaveBeenCalledWith(expect.objectContaining({ repository: Option.none() }));
  await expect.element(page.getByRole("alert")).toHaveTextContent("Sentry is unreachable.");
});

it("calls an operation that asks to confirm only after the person confirms", async () => {
  const call = vi.fn<CallOperation>(() => Promise.resolve(outcome));
  render(decodeAction(operationJson({ label: "Discard leftovers", confirm: true })), call);
  await page.getByRole("button", { name: "Discard leftovers" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect.element(dialog).toBeVisible();
  expect(call).not.toHaveBeenCalled();
  await dialog.getByRole("button", { name: "Go back" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  expect(call).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Discard leftovers" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Discard leftovers" }).click();
  expect(call).toHaveBeenCalledExactlyOnceWith({
    operation: "sentry.recheck",
    parameters: { project: "acme", attempt: 2 },
    repository: Option.some("acme/api"),
  });
});
