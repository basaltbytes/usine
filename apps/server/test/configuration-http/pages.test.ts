import {
  ConfigurationChangeCursor,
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
import { jsonBytes, PAGE_BYTES } from "@usine/orchestrator/operator";
import { Effect, Layer, Option, Schema } from "effect";
import { expect, it } from "vitest";
import { celWithStreams } from "../streams.ts";
import { agentText, harness } from "./support.ts";

/** An agent's file of more than 60 KB, with text that JSON escapes and characters of 4 bytes. */
const longAgentText = (rule: string) => {
  const line = `- ${rule}: say "why", then\tstop 🛑.\n`;
  return agentText.replace("Implement.\n", line.repeat(Math.ceil(60_000 / line.length)));
};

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

      const read = new Map<string, { before: string | null; after: string | null }>();
      let next: ConfigurationChangeCursor | null = ConfigurationChangeCursor.make({
        change: 0,
        part: "before",
        offset: 0,
      });
      while (next !== null) {
        const response: { readonly status: number; readonly body: unknown } = yield* request(
          "GET",
          `/revisions/3/changes?change=${next.change}&part=${next.part}&offset=${next.offset}`,
        );
        expect(response.status).toBe(200);
        expect(jsonBytes(response.body)).toBeLessThanOrEqual(PAGE_BYTES);
        const page: ConfigurationRevisionChangePage = yield* Schema.decodeUnknownEffect(
          ConfigurationRevisionChangePage,
        )(response.body);
        expect(page.total).toBe(3);
        const texts = read.get(page.key.key) ?? { before: null, after: null };
        for (const part of ["before", "after"] as const) {
          const slice = page[part];
          if (slice !== null) {
            const earlier: string = texts[part] ?? "";
            expect(slice.offset).toBe(earlier.length);
            texts[part] = earlier + slice.text;
          }
        }
        read.set(page.key.key, texts);
        next = page.next;
      }
      expect([...read]).toEqual(
        whole.changes.map(({ key, before, beforeText, after, afterText }) => [
          key.key,
          {
            before: before === null ? null : beforeText,
            after: after === null ? null : afterText,
          },
        ]),
      );
      expect(read.get("agent:creator")?.before).toBeNull();
      expect(read.get("agent:remover")?.after).toBeNull();
      expect(read.get("agent:editor")?.after?.length).toBeGreaterThan(60_000);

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
