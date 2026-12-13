// @module-tag timing
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Notice } from "@usine/core/display";
import { Schema } from "effect";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { NoticeBlock } from "./notice";
import "~/index.css";

const decodeNotice = Schema.decodeUnknownSync(Schema.toCodecJson(Notice));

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

const render = (notices: ReadonlyArray<Notice>) =>
  flushSync(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        {notices.map((notice) => (
          <NoticeBlock key={notice.code} notice={notice} />
        ))}
      </QueryClientProvider>,
    ),
  );

/** A notice as the server sends it, of `severity`, whose code is `sentry.<severity>`. */
const noticeJson = (severity: string, message: string) => ({
  code: `sentry.${severity}`,
  data: {},
  severity,
  title: `Sentry ${severity}`,
  message,
  actions: [],
});

it("draws a notice of each severity with the severity's own icon and name", async () => {
  render(
    ["information", "warning", "error"].map((severity) =>
      decodeNotice(noticeJson(severity, `The **${severity}** sentence.`)),
    ),
  );
  await expect.element(page.getByRole("status").nth(2)).toBeVisible();
  const drawn = [...host.querySelectorAll("[data-severity]")];
  expect(drawn.map((notice) => notice.getAttribute("data-severity"))).toEqual([
    "information",
    "warning",
    "error",
  ]);
  // One icon per severity: each notice draws its own.
  const icons = drawn.map((notice) => notice.querySelector("svg")?.innerHTML);
  expect(icons.every((icon) => icon !== undefined && icon !== "")).toBe(true);
  expect(new Set(icons).size).toBe(3);
  for (const [index, name] of ["Information", "Warning", "Error"].entries()) {
    const notice = drawn[index];
    expect(notice?.textContent).toContain(`${name}: Sentry`);
  }
  // The sentence goes through the Markdown renderer.
  expect(host.querySelectorAll("strong")).toHaveLength(3);
});

it("shows a sentence that holds HTML as text, and creates no element from it", async () => {
  render([
    decodeNotice(
      noticeJson(
        "error",
        'Sentry said <script>window.pwned = true</script> and <b onclick="x">no</b>.',
      ),
    ),
  ]);
  await expect.element(page.getByRole("status")).toBeVisible();
  expect(host.textContent).toContain("Sentry said <script>window.pwned = true</script> and");
  expect(host.querySelector("script")).toBeNull();
  expect(host.querySelector("b")).toBeNull();
  expect("pwned" in window).toBe(false);
});

it("draws the title as plain text", async () => {
  render([decodeNotice({ ...noticeJson("warning", "Sentence."), title: "**Not bold** <i>x</i>" })]);
  await expect.element(page.getByRole("status")).toBeVisible();
  expect(host.textContent).toContain("Warning: **Not bold** <i>x</i>");
  expect(host.querySelector("i")).toBeNull();
});
