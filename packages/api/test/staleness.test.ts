import { RepositoryName } from "@usine/core/repository";
import { describe, expect, it } from "@effect/vitest";
import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { UsineApi } from "../src/api.ts";
import {
  isStale,
  isStaleAfter,
  StaleOn,
  staleOn,
  staleness,
  unannotatedReads,
} from "../src/changes.ts";

const table = staleness(UsineApi);
const entry = (key: Parameters<typeof table.get>[0]) => {
  const found = table.get(key);
  if (found === undefined) throw new Error(`No staleness for ${key}`);
  return found;
};

describe("staleness", () => {
  it("is declared by every GET endpoint of the contract", () => {
    expect(unannotatedReads(UsineApi)).toEqual([]);
  });

  it("finds a GET endpoint without StaleOn, and no write", () => {
    const api = HttpApi.make("Example").add(
      HttpApiGroup.make("example")
        .add(HttpApiEndpoint.get("declared", "/declared").annotate(StaleOn, "never"))
        .add(HttpApiEndpoint.get("forgotten", "/forgotten"))
        .add(HttpApiEndpoint.post("write", "/write")),
    );
    expect(unannotatedReads(api)).toEqual(["example.forgotten"]);
    expect([...staleness(api).keys()]).toEqual(["example.declared"]);
  });

  it("annotates each view with the entry of the read it replaces, and keys no read by view", () => {
    expect(entry("views.navigation")).toEqual(
      staleOn({ kind: "navigation" }, { kind: "configuration" }),
    );
    expect(entry("views.attention")).toEqual(staleOn({ kind: "attention" }));
    expect(entry("views.overview")).toEqual(entry("operator.overview"));
    expect(entry("views.project")).toEqual(entry("operator.project"));
    expect(entry("views.projectBoard")).toEqual(entry("operator.project"));
    expect(entry("views.taskPage")).toEqual(entry("operator.task"));
    expect(entry("views.taskHistory")).toEqual(entry("operator.task"));
    expect(entry("views.pullRequestFiles")).toEqual(entry("operator.pullRequestFiles"));
    expect(entry("views.run")).toEqual(entry("operator.detail"));
    expect(entry("views.configuration")).toEqual(entry("operator.configuration"));
    expect(entry("views.desk")).toEqual(entry("operator.desk"));
    expect([...table.keys()].filter((key) => key.includes(":"))).toEqual([]);
  });

  it("makes the activity log alone stale on a new entry, and only on one", () => {
    const added = { kind: "activity-entry", id: "12" } as const;
    const stale = [...table].filter(([, read]) => isStale(read, {}, added)).map(([key]) => key);
    expect(stale).toEqual(["operator.activity"]);
    const run = { kind: "run", id: "run-a" } as const;
    expect(isStale(entry("operator.activity"), {}, run)).toBe(false);
  });

  it("never makes the checks of a commit stale, since usine doesn't learn when they change", () => {
    expect(entry("operator.commitChecks")).toBe("never");
  });

  it("makes a run page stale on a change of its own run only", () => {
    const detail = entry("operator.detail");
    expect(isStale(detail, { runId: "run-a" }, { kind: "run", id: "run-b" })).toBe(false);
    expect(isStale(detail, { runId: "run-a" }, { kind: "run", id: "run-a" })).toBe(true);
    expect(isStale(detail, { runId: "run-a" }, { kind: "configuration", id: "x" })).toBe(true);
  });

  it("makes a task stale on an item of its repository, whatever the case of its name", () => {
    const task = entry("operator.task");
    const params = { owner: "Acme", repository: "API", item: "7" };
    expect(
      isStale(task, params, {
        kind: "item",
        id: "opaque",
        repository: RepositoryName.make("acme/api"),
      }),
    ).toBe(true);
    expect(
      isStale(task, params, {
        kind: "item",
        id: "opaque",
        repository: RepositoryName.make("acme/web"),
      }),
    ).toBe(false);
    expect(isStale(task, params, { kind: "item", id: "not a key" })).toBe(false);
  });

  it("makes every read but the never ones stale on a reset, the session included", () => {
    const reset = { reset: true, changes: [] };
    expect(isStaleAfter(entry("authentication.session"), {}, reset)).toBe(true);
    expect(isStaleAfter(entry("operator.configurationCapabilities"), {}, reset)).toBe(false);
    expect(
      isStaleAfter(
        entry("authentication.session"),
        {},
        { reset: false, changes: [{ kind: "run", id: "a" }] },
      ),
    ).toBe(false);
  });

  it("makes every read but the never ones stale on a change of a kind it doesn't know", () => {
    const lane = { kind: "Unknown", tag: "lane", id: "done" } as const;
    expect(isStale(entry("operator.detail"), { runId: "run-a" }, lane)).toBe(true);
    expect(isStale(entry("authentication.session"), {}, lane)).toBe(true);
    expect(isStale(entry("operator.configurationCapabilities"), {}, lane)).toBe(false);
    expect(isStaleAfter(entry("views.desk"), {}, { reset: false, changes: [lane] })).toBe(true);
  });

  it("makes the session stale on a configuration change, which can add a grantable project", () => {
    expect(
      isStale(entry("authentication.session"), {}, { kind: "configuration", id: "workspace" }),
    ).toBe(true);
  });

  it("refreshes the statistics when the UTC day changes", () => {
    const statistics = entry("operator.statistics");
    expect(statistics !== "never" && statistics.utcDayRollover).toBe(true);
    const detail = entry("operator.detail");
    expect(detail !== "never" && detail.utcDayRollover).toBe(false);
  });

  it("has an entry that encodes to JSON", () => {
    expect(Schema.is(Schema.Json)(Object.fromEntries(table))).toBe(true);
  });
});
