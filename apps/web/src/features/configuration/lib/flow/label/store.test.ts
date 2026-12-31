import { allowed } from "@usine/core/can";
import { ConfigurationRevisionNumber } from "@usine/core/configuration";
import { GitHubLabelName } from "@usine/core/label";
import { ProjectId } from "@usine/core/project";
import { ConfigurationView } from "@usine/api/configuration";
import { ConfigurationEntityView } from "@usine/api/configuration";
import { StaleRevisionRefusal } from "@usine/api/errors";
import { apiError } from "@usine/api/messages";
import { Option, Schema } from "effect";
import { expect, it } from "vitest";
import { entityKey } from "~/features/configuration/lib/entities";
import { configurationJson } from "~/lib/configuration/fixture";
import { editDraft, type LoopDraft } from "~/features/configuration/lib/flow/drafts";
import {
  dogfoodLoopNames,
  dogfoodLoopValue,
  dogfoodProjectJson,
  dogfoodProjectViewJson,
  flowLoopOf,
  flowStreams,
  triageErrorsValue,
} from "~/features/configuration/lib/flow/fixture";
import type { LabelFields } from "~/features/configuration/lib/flow/graph";
import { editLabel, editLanes, type LabelDrafts } from "./drafts";
import { flowSaves, labelAfterSave, lanesAfterSave, readDeclarations } from "./store";
import { readLanes, renameLaneLabel, withLaneLabel } from "~/features/configuration/lib/flow/lanes";
import {
  saveEntities,
  type EntityStore,
  type SaveResult,
} from "~/features/configuration/lib/flow/save";

const label = GitHubLabelName.make;

const fields = (name: string, color: string | null = null): LabelFields => ({
  name: label(name),
  color,
  description: null,
});

const read: ReadonlyArray<LabelFields> = [
  fields("ready-for-agent", "1f883d"),
  fields("needs-design", "c5def5"),
];

const usine = ProjectId.make("usine");

const none: LabelDrafts = new Map();

const project = ConfigurationEntityView.make({
  key: entityKey("project", "usine"),
  value: dogfoodProjectJson,
  text: "",
  number: ConfigurationRevisionNumber.make(7),
  can: { replaceConfigurationEntity: allowed, deleteConfigurationEntity: allowed },
});

const projectLanes = Option.getOrThrow(readLanes(dogfoodProjectJson));

const written = (saves: ReturnType<typeof flowSaves>) =>
  saves.map(({ key, value }) => `${value === null ? "-" : ""}${key.key}`);

const revision = ConfigurationRevisionNumber.make(7);

/**
 * A store of `values` by entity key that lists what it wrote. An entity in `stale` reads as another
 * member's value, and a write of it is refused as stale.
 */
const memoryStore = (values: Map<string, Schema.Json>, stale: ReadonlyArray<string> = []) => {
  const writes: Array<string> = [];
  const refuse = (key: string) => {
    if (stale.includes(key))
      throw apiError(StaleRevisionRefusal, {
        expected: revision,
        current: ConfigurationRevisionNumber.make(8),
      });
  };
  const store: EntityStore = {
    replace: async (key, value) => {
      refuse(key.key);
      values.set(key.key, value);
      writes.push(key.key);
    },
    remove: async (key) => {
      refuse(key.key);
      values.delete(key.key);
      writes.push(`-${key.key}`);
    },
    read: async (key) => ({
      value: stale.includes(key.key) ? { changed: true } : (values.get(key.key) ?? null),
      number: revision,
    }),
  };
  return { store, writes, values };
};

/** Saves `drafts` to `store`, and returns the label drafts that the save leaves. */
const save = async (
  drafts: LabelDrafts,
  store: EntityStore,
  loops: ReadonlyArray<LoopDraft> = [],
): Promise<LabelDrafts> => {
  const results = await saveEntities(flowSaves(usine, drafts, null, loops, flowStreams), store);
  return new Map(
    [...drafts].flatMap(([key, draft]) => {
      const next = labelAfterSave(key, draft, results);
      return next === null ? [] : [[key, next] as const];
    }),
  );
};

const stored = () =>
  new Map<string, Schema.Json>([
    ["label:usine/ready-for-agent", { name: "ready-for-agent", color: "1f883d" }],
    ["label:usine/needs-design", { name: "needs-design", color: "c5def5" }],
  ]);

it("reads the label declarations of the project", () => {
  const configuration = Schema.decodeUnknownSync(ConfigurationView)({
    ...configurationJson,
    projects: [
      dogfoodProjectViewJson,
      { id: "other", name: "Other", repositories: ["acme/other"], labels: [{ name: "elsewhere" }] },
    ],
  });
  const [project, other] = configuration.projects;
  if (project === undefined || other === undefined) throw new Error("Expected two projects");
  expect(readDeclarations(project).at(-1)).toEqual({
    name: "needs-design",
    color: "c5def5",
    description: "Waits for a design decision",
  });
  expect(readDeclarations(project).find(({ name }) => name === "review-passed")).toEqual(
    fields("review-passed"),
  );
  expect(readDeclarations(other)).toEqual([fields("elsewhere")]);
});

/** Returns the draft of the loop with the stored `value` after label `from` is named `to`. */
const renamedValue = (value: Schema.JsonObject, from: string, to: string) => {
  const loop = flowLoopOf(value);
  const draft = editDraft(
    undefined,
    {
      read: ConfigurationEntityView.make({
        key: entityKey("loop", loop.name),
        value,
        text: "",
        number: ConfigurationRevisionNumber.make(7),
        can: { replaceConfigurationEntity: allowed, deleteConfigurationEntity: allowed },
      }),
      loop,
    },
    { _tag: "Labels", edit: { _tag: "RenameLabel", from: label(from), to: label(to) } },
    flowStreams,
  );
  if (draft === null) throw new Error(`${loop.name} doesn't use ${from}`);
  return draft;
};

/** Returns the draft of the dogfood loop `name` with label `from` named `to`. */
const renamedLoop = (name: (typeof dogfoodLoopNames)[number], from: string, to: string) =>
  renamedValue(dogfoodLoopValue(name), from, to);

it("saves new and changed labels first, then the lanes and the loops, and deletes last", () => {
  const drafts = editLabel(
    editLabel(none, read, "ready-for-agent", fields("ready-for-dev", "1f883d"), "new:0"),
    read,
    null,
    { ...fields("needs-triage"), description: "Not looked at yet" },
    "new:1",
  );
  const lanes = editLanes(
    null,
    project,
    withLaneLabel(
      renameLaneLabel(projectLanes, "ready-for-agent", label("ready-for-dev")),
      label("needs-triage"),
      "Triage",
    ),
  );
  const loops: ReadonlyArray<LoopDraft> = [
    renamedLoop("usine/start-dev", "ready-for-agent", "ready-for-dev"),
    // This loop doesn't use the renamed label: the delete doesn't wait for it.
    renamedLoop("usine/review-pr", "ready-for-review", "review-me"),
  ];
  const saves = flowSaves(usine, drafts, lanes, loops, flowStreams);
  expect(written(saves)).toEqual([
    "label:usine/ready-for-dev",
    "label:usine/needs-triage",
    "project:usine",
    "loop:usine/start-dev",
    "loop:usine/review-pr",
    "-label:usine/ready-for-agent",
  ]);
  // A label entity leaves out a color or a description it hasn't.
  expect(saves[1]?.value).toEqual({ name: "needs-triage", description: "Not looked at yet" });
  // A label is read again before its write.
  expect(saves[0]?.base).toEqual({ value: null, number: null });
  expect(saves.at(-1)?.base).toEqual({
    value: { name: "ready-for-agent", color: "1f883d" },
    number: null,
  });
  // The old label is deleted once the new one exists and nothing that used the old name is left.
  expect(saves.at(-1)?.after).toEqual([saves[0]?.id, saves[2]?.id, saves[3]?.id]);
  expect(saves[2]?.base.number).toBe(7);
  expect(saves[3]?.value).toMatchObject({ trigger: { label: ["ready-for-dev"] } });
  expect(new Set(saves.map(({ id }) => id)).size).toBe(saves.length);
});

it("deletes a label without waiting for the loops that keep using it", () => {
  const drafts = editLabel(none, read, "ready-for-agent", null, "new:0");
  const saves = flowSaves(
    usine,
    drafts,
    null,
    [renamedLoop("usine/review-pr", "ready-for-review", "review-me")],
    flowStreams,
  );
  expect(written(saves)).toEqual(["loop:usine/review-pr", "-label:usine/ready-for-agent"]);
  expect(saves[1]?.after).toEqual([]);
});

it("deletes a label before it creates one whose name differs only in case", () => {
  const drafts = editLabel(none, read, "needs-design", fields("Needs-Design", "c5def5"), "new:0");
  const saves = flowSaves(usine, drafts, null, [], flowStreams);
  expect(written(saves)).toEqual(["-label:usine/needs-design", "label:usine/Needs-Design"]);
  expect(saves[1]?.after).toEqual([saves[0]?.id]);
  expect(saves[0]?.after).toEqual([]);
});

// The effect case catches a delete that doesn't wait for a loop on a stream without an item to label.
it.each([
  ["an issue loop", dogfoodLoopValue("usine/start-dev")],
  ["an effect of a plugin's loop", triageErrorsValue],
])("keeps the old label of a rename while %s that uses it isn't saved", async (_, value) => {
  const drafts = editLabel(none, read, "ready-for-agent", fields("ready-for-dev", "1f883d"), "k");
  const loop = renamedValue(value, "ready-for-agent", "ready-for-dev");
  const key = loop.read.key.key;
  const values = stored().set(key, loop.read.value);
  const { store, writes } = memoryStore(values, [key]);
  const left = await save(drafts, store, [loop]);
  expect(writes).toEqual(["label:usine/ready-for-dev"]);
  // The new label exists; the draft still deletes the old one, and still names the rename.
  expect([...left.values()]).toEqual([
    { base: read[0], value: null, created: "ready-for-dev", failure: null },
  ]);
  expect(values.has("label:usine/ready-for-agent")).toBe(true);
  expect(written(flowSaves(usine, left, null, [loop], flowStreams))).toEqual([
    key,
    "-label:usine/ready-for-agent",
  ]);
  // Once the loop is saved, the old label goes.
  const again = memoryStore(values);
  expect((await save(left, again.store, [loop])).size).toBe(0);
  expect(again.writes).toEqual([key, "-label:usine/ready-for-agent"]);
});

it("saves a label that is deleted and declared again as one change", async () => {
  const deleted = editLabel(none, read, "needs-design", null, "new:0");
  const drafts = editLabel(
    deleted,
    read,
    "needs-design",
    fields("needs-design", "d4c5f9"),
    "new:1",
  );
  const { store, writes, values } = memoryStore(stored());
  expect((await save(drafts, store)).size).toBe(0);
  expect(writes).toEqual(["label:usine/needs-design"]);
  expect(values.get("label:usine/needs-design")).toEqual({ name: "needs-design", color: "d4c5f9" });
});

it("creates a label that takes another label's old name after that label's delete", async () => {
  // needs-design becomes design, then ready-for-agent becomes needs-design.
  const first = editLabel(none, read, "needs-design", fields("design", "c5def5"), "new:0");
  const drafts = editLabel(
    first,
    read,
    "ready-for-agent",
    fields("needs-design", "1f883d"),
    "new:1",
  );
  expect(written(flowSaves(usine, drafts, null, [], flowStreams))).toEqual([
    "label:usine/design",
    "-label:usine/needs-design",
    "label:usine/needs-design",
    "-label:usine/ready-for-agent",
  ]);
  const { store, values } = memoryStore(stored());
  expect((await save(drafts, store)).size).toBe(0);
  expect(Object.fromEntries(values)).toEqual({
    "label:usine/design": { name: "design", color: "c5def5" },
    "label:usine/needs-design": { name: "needs-design", color: "1f883d" },
  });
});

it("keeps both labels when the delete that a create waits for is refused", async () => {
  const first = editLabel(none, read, "needs-design", fields("design", "c5def5"), "new:0");
  const drafts = editLabel(
    first,
    read,
    "ready-for-agent",
    fields("needs-design", "1f883d"),
    "new:1",
  );
  // Another member changed needs-design: its delete is stale.
  const { store, writes, values } = memoryStore(stored(), ["label:usine/needs-design"]);
  const left = await save(drafts, store);
  expect(writes).toEqual(["label:usine/design"]);
  expect([...values.keys()]).toContain("label:usine/ready-for-agent");
  expect(
    [...left.values()].map(({ base, value, created }) => [base?.name, value?.name, created]),
  ).toEqual([
    ["needs-design", undefined, "design"],
    ["ready-for-agent", "needs-design", null],
  ]);
});

it("keeps what a save didn't write of a label draft, with the first failure", () => {
  const draft = {
    base: read[1] ?? null,
    value: fields("design", "c5def5"),
    created: null,
    failure: null,
  };
  const result = (
    tag: "Saved" | "Stale",
    write: "create" | "remove",
    name: string,
  ): SaveResult => ({
    _tag: tag,
    id: `label:k:${write}`,
    key: entityKey("label", name),
  });
  const created = result("Saved", "create", "design");
  expect(
    labelAfterSave("k", draft, [created, result("Saved", "remove", "needs-design")]),
  ).toBeNull();
  // The new label exists; the old one is still to delete.
  const stale = result("Stale", "remove", "needs-design");
  expect(labelAfterSave("k", draft, [created, stale])).toEqual({
    base: read[1],
    value: null,
    created: "design",
    failure: stale,
  });
  // The new label exists, and the delete wasn't sent.
  expect(labelAfterSave("k", draft, [created])).toEqual({
    base: read[1],
    value: null,
    created: "design",
    failure: null,
  });
  // The new label wasn't created, so the old one wasn't deleted.
  const refused = result("Stale", "create", "design");
  expect(labelAfterSave("k", draft, [refused])).toEqual({ ...draft, failure: refused });
  expect(labelAfterSave("k", draft, [])).toBe(draft);
  // Another draft's results aren't this draft's.
  expect(labelAfterSave("other", draft, [created, stale])).toBe(draft);
});

it("drops a saved lanes draft and keeps a refused one with its failure", () => {
  const draft = editLanes(
    null,
    project,
    withLaneLabel(projectLanes, label("needs-design"), "Design"),
  );
  const failed: SaveResult = { _tag: "Failed", id: "lanes", key: project.key, message: "Refused." };
  expect(lanesAfterSave(draft, [{ _tag: "Saved", id: "lanes", key: project.key }])).toBeNull();
  expect(lanesAfterSave(draft, [failed])?.failure).toEqual(failed);
  expect(lanesAfterSave(draft, [])).toBe(draft);
  expect(lanesAfterSave(null, [failed])).toBeNull();
});
