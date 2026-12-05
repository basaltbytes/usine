import { describe, expect, it } from "vitest";
import { showsView } from "./use-web-pages";

describe("showsView", () => {
  it("shows the conversations with every page, and with the essential pages once the supervisor is ready", () => {
    expect([
      showsView("all", "conversations", false),
      showsView("all", "conversations", true),
      showsView("essential", "conversations", false),
      showsView("essential", "conversations", true),
    ]).toEqual([true, true, false, true]);
  });

  it("keeps the other hidden views hidden with the essential pages whatever the supervisor", () => {
    for (const view of ["configuration", "project-configuration", "members", "tokens"] as const) {
      expect(showsView("essential", view, true), view).toBe(false);
      expect(showsView("all", view, false), view).toBe(true);
    }
    expect(showsView("essential", "board", false)).toBe(true);
  });

  it("shows a project's Loops pages with the essential pages", () => {
    expect(showsView("essential", "loops", false)).toBe(true);
  });
});
