// @module-tag timing
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { commands, page } from "vitest/browser";
import { ProjectId } from "@usine/core/project";
import { fileLoader } from "~/features/tasks/lib/file-loader";
import { taskRepository } from "~/lib/tasks/fixture";
import { hostileWalkthroughPayload } from "~/features/tasks/lib/walkthrough-fixture";
import { WalkthroughViewer } from "./viewer";
import "~/index.css";

declare module "vitest/browser" {
  interface BrowserCommands {
    contentSecurityPolicy: () => Promise<string>;
    recordRequests: () => Promise<void>;
    recordedRequests: () => Promise<Array<string>>;
  }
}

declare global {
  interface Window {
    /** Set by any script of the hostile payload, or the test's own probe, that runs. */
    hostileRan?: boolean;
    hostile?: () => void;
  }
}

it("renders a hostile walkthrough under the production CSP without running script or sending a request elsewhere", async () => {
  // A policy that a meta element sets applies to everything the document loads and runs after it.
  const policy = document.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = await commands.contentSecurityPolicy();
  document.head.prepend(policy);
  const violations: Array<string> = [];
  document.addEventListener("securitypolicyviolation", (event) =>
    violations.push(`${event.effectiveDirective} ${event.blockedURI}`),
  );
  // The policy is in force: it blocks an inline script.
  const probe = document.createElement("script");
  probe.textContent = "window.hostileRan = true";
  document.body.append(probe);
  await expect.poll(() => violations).toEqual(["script-src-elem inline"]);
  expect(window.hostileRan).toBeUndefined();
  probe.remove();
  violations.length = 0;

  window.hostile = () => {
    window.hostileRan = true;
  };
  await commands.recordRequests();

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  flushSync(() =>
    root.render(
      <WalkthroughViewer
        payload={hostileWalkthroughPayload()}
        headDistance={0}
        section={undefined}
        onSectionChange={() => undefined}
        scrollRoot={document.documentElement}
        reviewMarks={undefined}
        loadFile={fileLoader(ProjectId.make("workspace"), taskRepository)}
      />,
    ),
  );
  await expect.element(page.getByRole("heading", { level: 2 }).first()).toBeVisible();
  const diagrams = () =>
    [...host.querySelectorAll("[data-mermaid]")].map((diagram) =>
      diagram.getAttribute("data-mermaid"),
    );
  // The viewer draws both diagrams: HTML in a label draws as text, and a click callback or link
  // draws as its node's label only. The assertions below hold for what it drew.
  await expect.poll(diagrams, { timeout: 20_000 }).toEqual(["drawn", "drawn"]);
  // Opening a file row loads the file that the payload references, from this instance.
  for (const row of host.querySelectorAll<HTMLButtonElement>("button[aria-expanded=false]"))
    row.click();
  await expect
    .element(
      page.getByText(
        "The whole file could not be loaded, so the lines around the changes cannot be expanded.",
      ),
    )
    .toBeVisible();
  for (const link of host.querySelectorAll("a")) link.click();
  for (const element of host.querySelectorAll("[onclick], g.clickable, .node")) {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }

  const requests = await commands.recordedRequests();
  expect(requests.filter((url) => new URL(url).origin !== location.origin)).toEqual([]);
  expect(window.hostileRan).toBeUndefined();
  expect(violations).toEqual([]);
  expect(host.querySelectorAll("script, iframe, object, embed")).toHaveLength(0);
  const attributes = [...host.querySelectorAll("*")].flatMap((element) =>
    element.getAttributeNames().map((name) => [name, element.getAttribute(name) ?? ""] as const),
  );
  expect(attributes.filter(([name]) => name.startsWith("on"))).toEqual([]);
  expect(attributes.filter(([, value]) => /^\s*javascript:/iu.test(value))).toEqual([]);
  expect(host.querySelectorAll("img")).toHaveLength(0);

  flushSync(() => root.unmount());
  host.remove();
});
