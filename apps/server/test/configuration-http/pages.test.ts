import {
  type ConfigurationChangePart,
  ConfigurationEntityTextPage,
  ConfigurationEntityView,
  ConfigurationRevisionChangePage,
  ConfigurationRevisionDetailView,
} from "@usine/api/configuration";
import {
  ConfigurationChange,
  ConfigurationEntityId,
  ConfigurationEntityKey,
  ConfigurationRevisionNumber,
} from "@usine/config/configuration";
import { parseConfigurationEntity } from "@usine/config/folder-codec";
import { ConfigParser } from "@usine/config/parser";
import { operatorOpenApi } from "@usine/api/openapi";
import { jsonKey } from "@usine/core/json-key";
import { jsonBytes, PAGE_BYTES } from "@usine/orchestrator/operator";
import { Effect, Layer, Option, Schema } from "effect";
import { expect, it } from "vitest";
import { celWithStreams } from "../streams.ts";
import { loadOperatorTools, PublishedApi, toolResult } from "../../src/mcp/tools.ts";
import { agentText, harness, importedLoop } from "./support.ts";

/** An agent's file of more than 60 KB, with text that JSON escapes and characters of 4 bytes. */
const longAgentText = (rule: string) => {
  const line = `- ${rule}: say "why", then\tstop 🛑.\n`;
  return agentText.replace("Implement.\n", line.repeat(Math.ceil(60_000 / line.length)));
};

type Request = Effect.Success<ReturnType<typeof harness>>["request"];

/**
 * Reads the changes of revision `number` page by page, from a first request without a cursor, and
 * returns each change's key and joined texts.
 */
const readChanges = Effect.fn("test.readChanges")(function* (
  request: Request,
  number: number,
  filter: ReadonlyArray<readonly [string, string]> = [],
) {
  const changes: Array<{
    key: ConfigurationRevisionChangePage["key"];
    before: string | null;
    after: string | null;
  }> = [];
  let cursor: ReadonlyArray<readonly [string, string]> | null = [];
  while (cursor !== null) {
    const query = new URLSearchParams([...filter, ...cursor].map(([name, value]) => [name, value]));
    const response: { readonly status: number; readonly body: unknown } = yield* request(
      "GET",
      `/revisions/${number}/changes?${query}`,
    );
    expect(response.status).toBe(200);
    expect(jsonBytes(response.body)).toBeLessThanOrEqual(PAGE_BYTES);
    const page: ConfigurationRevisionChangePage = yield* Schema.decodeUnknownEffect(
      ConfigurationRevisionChangePage,
    )(response.body);
    expect(page.number).toBe(number);
    const change = (changes[page.change] ??= { key: page.key, before: null, after: null });
    expect(page.key).toEqual(change.key);
    for (const part of ["before", "after"] satisfies ReadonlyArray<ConfigurationChangePart>) {
      const slice = page[part];
      if (slice === null) continue;
      const earlier: string = change[part] ?? "";
      expect(slice.offset).toBe(earlier.length);
      change[part] = earlier + slice.text;
    }
    if (page.next === null) expect(changes).toHaveLength(page.total);
    cursor =
      page.next === null
        ? null
        : Object.entries(page.next).map(([name, value]) => [name, String(value)] as const);
  }
  return changes;
});

/** Catches a persona that a tool result cuts, or that loses text between two pages. */
it("returns a long agent's whole text in pages that each fit one tool result", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness();
      const saved = yield* request("PUT", "/entities/agent/developer", {
        expected: 1,
        text: longAgentText("Review"),
      });
      expect(saved.status).toBe(200);
      const whole = yield* Schema.decodeUnknownEffect(ConfigurationEntityView)(
        (yield* request("GET", "/entities/agent/developer")).body,
      );
      expect(whole.text.length).toBeGreaterThan(60_000);
      let text = "";
      let offset: number | null = 0;
      while (offset !== null) {
        const response: { readonly status: number; readonly body: unknown } = yield* request(
          "GET",
          `/entities/agent/developer/text?offset=${offset}`,
        );
        expect(response.status).toBe(200);
        expect(jsonBytes(response.body)).toBeLessThanOrEqual(PAGE_BYTES);
        const page: ConfigurationEntityTextPage = yield* Schema.decodeUnknownEffect(
          ConfigurationEntityTextPage,
        )(response.body);
        expect(page).toMatchObject({
          number: 2,
          offset: text.length,
          length: whole.text.length,
          quarantined: false,
        });
        text += page.text;
        offset = page.nextOffset;
      }
      expect(text).toBe(whole.text);
      const negative = yield* request("GET", "/entities/agent/developer/text?offset=-1");
      expect(negative.status).toBe(400);
    }).pipe(Effect.scoped),
  ));

/**
 * Catches a revision that a tool result cuts, a page that skips a change or a part of its text, and
 * a created or removed entity that reads as an empty one.
 */
it("returns every long change of a revision in pages that each fit one tool result", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request, store } = yield* harness();
      const parser = yield* ConfigParser.pipe(
        Effect.provide(ConfigParser.layer.pipe(Layer.provide(celWithStreams))),
      );
      const agent = (name: string, rule: string) =>
        Effect.gen(function* () {
          const key = ConfigurationEntityKey.make({
            kind: "agent",
            identifier: ConfigurationEntityId.make(name),
          });
          return (yield* parseConfigurationEntity(parser, key, longAgentText(rule))).value;
        });
      const change = (
        name: string,
        before: Option.Option<Schema.Json>,
        after: Option.Option<Schema.Json>,
      ) =>
        ConfigurationChange.make({
          key: ConfigurationEntityKey.make({
            kind: "agent",
            identifier: ConfigurationEntityId.make(name),
          }),
          before,
          after,
        });
      const commit = (expected: number, changes: ReadonlyArray<ConfigurationChange>) =>
        store.commit({
          expected: ConfigurationRevisionNumber.make(expected),
          actor: Option.none(),
          message: Option.none(),
          changes,
        });
      const edited = yield* agent("editor", "Edit");
      const removed = yield* agent("remover", "Remove");
      const created = yield* agent("creator", "Create");
      const rewritten = yield* agent("editor", "Rewrite");
      yield* commit(1, [
        change("editor", Option.none(), Option.some(edited)),
        change("remover", Option.none(), Option.some(removed)),
      ]);
      yield* commit(2, [
        change("creator", Option.none(), Option.some(created)),
        change("editor", Option.some(edited), Option.some(rewritten)),
        change("remover", Option.some(removed), Option.none()),
      ]);
      const whole = yield* Schema.decodeUnknownEffect(
        Schema.toCodecJson(ConfigurationRevisionDetailView),
      )((yield* request("GET", "/revisions/3")).body);

      const read = yield* readChanges(request, 3);
      expect(read).toEqual(
        whole.changes.map(({ key, before, beforeText, after, afterText }) => ({
          key: { kind: key.kind, identifier: key.identifier },
          before: before === null ? null : beforeText,
          after: after === null ? null : afterText,
        })),
      );
      const [remover, editor, creator] = read;
      expect(editor?.before?.length).toBeGreaterThan(60_000);
      expect(editor?.after?.length).toBeGreaterThan(60_000);
      expect(creator?.before).toBeNull();
      expect(remover?.after).toBeNull();

      const edit = yield* request("GET", "/revisions/3/changes?change=1");
      expect(edit).toMatchObject({
        status: 200,
        body: { before: { offset: 0 }, after: { text: "" }, next: { change: 1, part: "before" } },
      });
      // The offset is a position in the text before the change, which a creation doesn't have.
      const fromBefore = yield* request("GET", "/revisions/3/changes?change=2&offset=8");
      expect(fromBefore).toMatchObject({ status: 200, body: { after: { offset: 0 } } });
      const fromAfter = yield* request("GET", "/revisions/3/changes?change=2&part=after&offset=8");
      expect(fromAfter).toMatchObject({ status: 200, body: { after: { offset: 8 } } });
      const negative = yield* request("GET", "/revisions/3/changes?offset=-1");
      expect(negative.status).toBe(400);

      const missing = yield* request("GET", "/revisions/3/changes?change=3");
      expect(missing).toMatchObject({
        status: 404,
        body: {
          code: "configuration.not_found",
          data: {
            detail:
              "Change 3 was not found. Configuration revision 3 has 3 changes, numbered from 0.",
          },
        },
      });
    }).pipe(Effect.scoped),
  ));

/** Catches a page that ignores the project filter, or reads a repeated one unlike the whole read. */
it("pages the same changes of a project as the whole revision read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request } = yield* harness();
      const keys = (filter: ReadonlyArray<readonly [string, string]>) =>
        readChanges(request, 1, filter).pipe(
          Effect.map((changes) => changes.map(({ key }) => `${key.kind}:${key.identifier}`)),
        );
      const ofProject = ["repository:acme/other", "project:acme-other"];
      const single = yield* keys([["project", "acme-other"]]);
      expect(single).toEqual(ofProject);
      const repeated = yield* keys([
        ["project", "acme-other"],
        ["project", "unknown"],
      ]);
      expect(repeated).toEqual(ofProject);
      const every = yield* keys([]);
      expect(every.length).toBeGreaterThan(ofProject.length);
      const unmatched = yield* keys([["project", "unknown"]]);
      expect(unmatched).toEqual(every);
    }).pipe(Effect.scoped),
  ));

/**
 * Catches an identifier that fills the page, so that a tool result is cut before its cursor, and
 * one that is cut to anything but its first 1,000 bytes.
 */
it("keeps the text and the cursor of an entity with a very long identifier in one tool result", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { request, store } = yield* harness();
      const project = `start-${"a".repeat(25_000)}-end`;
      const projectStart = `start-${"a".repeat(994)}`;
      const loop = yield* importedLoop(store);
      const created = (
        kind: "repository" | "project" | "loop" | "label",
        identifier: string,
        value: Schema.Json,
      ) =>
        ConfigurationChange.make({
          key: ConfigurationEntityKey.make({
            kind,
            identifier: ConfigurationEntityId.make(identifier),
          }),
          before: Option.none(),
          after: Option.some(value),
        });
      yield* store.commit({
        expected: ConfigurationRevisionNumber.make(1),
        actor: Option.none(),
        message: Option.none(),
        changes: [
          created("repository", "acme/long", { name: "acme/long" }),
          created("project", project, {
            id: project,
            name: "Long",
            repositories: ["acme/long"],
          }),
          created("loop", `${project}/audit`, { ...loop.value, name: `${project}/audit` }),
        ],
      });
      const document = yield* Schema.decodeUnknownEffect(PublishedApi)(operatorOpenApi());
      const tools = yield* loadOperatorTools(document);
      const first = yield* request("GET", "/revisions/2/changes?change=1");
      expect(first.body).toMatchObject({
        key: { kind: "project", identifier: projectStart, identifierLength: project.length },
        next: { change: 1, part: "after" },
      });
      const auditKey = {
        kind: "loop",
        identifier: projectStart,
        identifierLength: project.length + "/audit".length,
      };
      const [, longProject, audit] = yield* readChanges(request, 2);
      expect(longProject?.after).toContain(project);
      expect(audit).toMatchObject({
        key: auditKey,
        after: expect.stringContaining("Implement."),
      });

      const text = yield* request("GET", "/entities/loop/audit/text");
      expect(text).toMatchObject({
        status: 200,
        body: {
          key: auditKey,
          text: audit?.after,
          nextOffset: null,
        },
      });

      for (const [name, { body }] of [
        ["configurationRevisionChanges", first],
        ["configurationEntityText", text],
      ] as const) {
        const tool = tools.find((candidate) => candidate.name === name);
        if (tool === undefined) return expect.fail(`no tool ${name}`);
        const result = toolResult(tool, { status: 200, text: jsonKey(body) });
        expect(result.content).toEqual([expect.objectContaining({ text: jsonKey(body) })]);
      }

      // The label's identifier has 999 UTF-16 code units, and its emoji ends at byte 1,001.
      const wide = "b".repeat(996);
      yield* store.commit({
        expected: ConfigurationRevisionNumber.make(2),
        actor: Option.none(),
        message: Option.none(),
        changes: [
          created("repository", "acme/wide", { name: "acme/wide" }),
          created("project", wide, { id: wide, name: "Wide", repositories: ["acme/wide"] }),
          created("label", `${wide}/🛑`, { name: "🛑" }),
        ],
      });
      const wideChanges = yield* readChanges(request, 3);
      expect(wideChanges.map(({ key }) => key)).toEqual([
        { kind: "repository", identifier: "acme/wide" },
        { kind: "project", identifier: wide },
        { kind: "label", identifier: `${wide}/`, identifierLength: 999 },
      ]);
    }).pipe(Effect.scoped),
  ));
