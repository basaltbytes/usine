import { expect, it } from "vitest";
import { ConfigurationView } from "@usine/api/configuration";
import { Schema } from "effect";
import { configurationFixture, configurationJson } from "~/lib/configuration/fixture";
import {
  entityHref,
  entityKey,
  entityReferences,
  inProject,
} from "~/features/configuration/lib/entities";

const configuration = configurationFixture();

it("counts a label named project/label as an entity of that project", () => {
  expect(inProject(configuration, "usine", entityKey("label", "usine/ready"))).toBe(true);
  expect(inProject(configuration, "usine", entityKey("label", "other/ready"))).toBe(false);
  // A label of an earlier version names no project.
  expect(inProject(configuration, "usine", entityKey("label", "ready"))).toBe(false);
});

it("opens a label's history in its project's Settings", () => {
  expect(entityHref(entityKey("label", "usine/area/ui"), configuration)).toBe(
    "/projects/usine/history?kind=label&identifier=usine%2Farea%2Fui",
  );
  expect(entityHref(entityKey("label", "ready"), configuration)).toBe(
    "/configuration/history?kind=label&identifier=ready",
  );
});

it("lists the repositories of a label's project as what it changes", () => {
  expect(entityReferences(entityKey("label", "usine/ready"), configuration)).toEqual([
    "project basaltbytes/usine",
  ]);
});

it("lists the agents and loops that name a worker as what deleting it changes", () => {
  const targeted = Schema.decodeUnknownSync(ConfigurationView)({
    ...configurationJson,
    agents: configurationJson.agents.map((agent) =>
      agent.name === "developer" ? { ...agent, workers: ["eu-1", "local"] } : agent,
    ),
    loops: configurationJson.loops.map((loop) =>
      loop.name === "review-pr" ? { ...loop, workers: ["local"] } : loop,
    ),
  });
  expect(entityReferences(entityKey("worker", "local"), targeted)).toEqual([
    "agent developer",
    "loop review-pr",
    "project basaltbytes/usine",
    "project basaltbytes/site",
  ]);
  expect(entityReferences(entityKey("worker", "eu-2"), targeted)).toEqual([
    "project basaltbytes/usine",
    "project basaltbytes/site",
  ]);
});
