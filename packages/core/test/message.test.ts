import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Result, Schema } from "effect";
import {
  checkEntry,
  MessageCode,
  messageNamespaces,
  type MessageEntry,
  MessageTemplate,
  renderFromCatalog,
  renderMessage,
  renderMessageResult,
  renderTitledFromCatalog,
} from "../src/message.ts";
import { RepositoryName } from "../src/repository.ts";

const PollRefusedData = Schema.Struct({
  repository: RepositoryName,
  status: Schema.Int,
  count: Schema.Int,
  retrying: Schema.Boolean,
  kind: Schema.Literals(["issue", "pull request"]),
  detail: Schema.optionalKey(Schema.String),
  response: Schema.Struct({ body: Schema.String }),
});

const entry = (
  template: string,
  title: Option.Option<string> = Option.none(),
): MessageEntry<typeof PollRefusedData.Type> => ({
  code: MessageCode.make("github.poll_refused"),
  data: PollRefusedData,
  template: MessageTemplate.make(template),
  title: Option.map(title, MessageTemplate.make),
});

const refuses = (template: string, reason: string) =>
  checkEntry(entry(template)).pipe(
    Effect.flip,
    Effect.map(({ message }) => expect(message).toContain(reason)),
  );

describe("checkEntry", () => {
  it.effect("accepts plain, plural, and select arguments of declared scalar keys", () =>
    checkEntry(
      entry(
        "{kind, select, issue {The issue} other {The pull request}} in {repository} got {status} {count, plural, =0 {never} one {once} other {# times}}{retrying, select, true {, retrying} other {}}.",
        Option.some("GitHub refused to list {repository}"),
      ),
    ),
  );

  it.effect("refuses a pattern that doesn't parse", () =>
    refuses("GitHub refused {repository", "doesn't parse"),
  );

  it.effect("refuses a date argument", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        checkEntry({
          code: MessageCode.make("github.refused_at"),
          data: Schema.Struct({ at: Schema.String }),
          template: MessageTemplate.make("GitHub refused the token at {at, date}."),
          title: Option.none(),
        }),
      );
      expect(error.message).toContain("date");
    }),
  );

  it.effect("refuses number, time, and selectordinal arguments", () =>
    Effect.gen(function* () {
      for (const template of [
        "Refused {status, number}",
        "Refused at {status, time}",
        "Refused {count, selectordinal, one {#st} other {#th}}",
      ]) {
        const error = yield* Effect.flip(checkEntry(entry(template)));
        expect(error._tag).toBe("MessageEntryError");
      }
    }),
  );

  it.effect("refuses a key that the data doesn't declare", () =>
    refuses("GitHub refused {owner}", "`owner`"),
  );

  it.effect("refuses an optional key, which the data may not hold", () =>
    refuses("GitHub said {detail}", "`detail`"),
  );

  it.effect("refuses an argument whose data is an object", () =>
    refuses("GitHub said {response}", "isn't a string, an integer, or a boolean"),
  );

  it.effect("refuses a plural over a string", () =>
    refuses("{repository, plural, one {#} other {#}}", "isn't an integer"),
  );

  it.effect("checks the title too", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        checkEntry(entry("GitHub refused {repository}.", Option.some("Refused <b>x</b>"))),
      );
      expect(error.message).toContain("title");
    }),
  );
});

describe("renderMessage", () => {
  const data = {
    repository: "acme/api",
    status: 403,
    count: 2,
    retrying: false,
    kind: "issue",
    response: { body: "[x](http://evil) <script>" },
  };

  it.effect("builds the sentence and the title from the data", () =>
    Effect.gen(function* () {
      const rendered = yield* renderMessage(
        entry(
          "GitHub answered {status} {count, plural, one {once} other {# times}} for {repository}.",
          Option.some("GitHub refused to list {repository}"),
        ),
        data,
      );
      expect(rendered).toEqual({
        message: "GitHub answered 403 2 times for acme/api.",
        title: Option.some("GitHub refused to list acme/api"),
      });
    }),
  );

  it.effect("escapes Markdown in the sentence's string arguments and not in the title", () =>
    Effect.gen(function* () {
      const rendered = yield* renderMessage(entry("Found {kind}.", Option.some("Found {kind}")), {
        ...data,
        kind: "pull request",
      });
      expect(rendered.message).toBe("Found pull request.");
      const link = yield* renderMessage(
        {
          code: MessageCode.make("github.said"),
          data: Schema.Struct({ said: Schema.String }),
          template: MessageTemplate.make("GitHub said {said}"),
          title: Option.some(MessageTemplate.make("GitHub said {said}")),
        },
        { said: "[x](http://evil) <script>" },
      );
      expect(link.message).toBe("GitHub said \\[x\\]\\(http\\://evil\\) \\<script\\>");
      expect(link.title).toEqual(Option.some("GitHub said [x](http://evil) <script>"));
      const address = yield* renderMessage(
        {
          code: MessageCode.make("github.said"),
          data: Schema.Struct({ said: Schema.String }),
          template: MessageTemplate.make("GitHub said {said}"),
          title: Option.none(),
        },
        { said: "open https://github.com/orgs/acme/sso?authorization_request=a_b or www.acme.dev" },
      );
      expect(address.message).toBe(
        "GitHub said open https\\://github.com/orgs/acme/sso?authorization\\_request=a\\_b or www\\.acme.dev",
      );
    }),
  );

  it("selects on the raw value of a string and escapes it where the sentence shows it", () => {
    const state: MessageEntry<{ readonly state: string }> = {
      code: MessageCode.make("run.state"),
      data: Schema.Struct({ state: Schema.String }),
      template: MessageTemplate.make(
        "{state, select, wall_clock {Time limit reached.} other {State {state}.}}",
      ),
      title: Option.none(),
    };
    expect(
      Result.map(renderMessageResult(state, { state: "wall_clock" }), (r) => r.message),
    ).toEqual(Result.succeed("Time limit reached."));
    expect(
      Result.map(renderMessageResult(state, { state: "token_ceiling" }), (r) => r.message),
    ).toEqual(Result.succeed("State token\\_ceiling."));
  });

  it("renders without an effect as renderMessage does", () => {
    const rendered = renderMessageResult(entry("GitHub answered {status} for {repository}."), data);
    expect(rendered).toEqual(
      Result.succeed({ message: "GitHub answered 403 for acme/api.", title: Option.none() }),
    );
    expect(Result.isFailure(renderMessageResult(entry("{repository}"), { repository: 1 }))).toBe(
      true,
    );
  });

  it.effect("fails for data that doesn't decode with the entry's schema", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        renderMessage(entry("GitHub refused {repository}."), { repository: "acme/api" }),
      );
      expect(error._tag).toBe("MessageRenderError");
    }),
  );
});

describe("messageNamespaces", () => {
  it("returns the first segment of each code once", () => {
    expect(
      [
        ...messageNamespaces([
          entry("GitHub refused {repository}."),
          { ...entry("Other."), code: MessageCode.make("github.other") },
          { ...entry("Gone."), code: MessageCode.make("code_host.token_expired") },
        ]),
      ].sort(),
    ).toEqual(["code_host", "github"]);
  });

  it("lets a catalog hold entries with different data", () => {
    const catalog: ReadonlyArray<MessageEntry> = [
      entry("GitHub refused {repository}."),
      {
        code: MessageCode.make("schedule.missed"),
        data: Schema.Struct({ loop: Schema.String }),
        template: MessageTemplate.make("{loop} missed a tick."),
        title: Option.none(),
      },
    ];
    expect(catalog).toHaveLength(2);
  });
});

describe("renderTitledFromCatalog", () => {
  const titled = entry("GitHub answered {status}.", Option.some("{repository} refused"));
  const untitled: MessageEntry = { ...entry("Untitled."), code: MessageCode.make("github.other") };
  const catalog: ReadonlyArray<MessageEntry> = [titled, untitled];
  const data = {
    repository: "acme/api",
    status: 403,
    count: 1,
    retrying: false,
    kind: "issue",
    response: { body: "" },
  };

  it.effect("builds the title and the sentence of the entry of a code", () =>
    Effect.gen(function* () {
      const rendered = yield* renderTitledFromCatalog(catalog, "github.poll_refused", data);
      expect(rendered).toEqual({ title: "acme/api refused", message: "GitHub answered 403." });
    }),
  );

  it.effect("fails for a code outside the catalog, an entry without a title, and bad data", () =>
    Effect.gen(function* () {
      const failures = yield* Effect.forEach(
        [
          renderTitledFromCatalog(catalog, "github.missing", data),
          renderTitledFromCatalog(catalog, "github.other", data),
          renderTitledFromCatalog(catalog, "github.poll_refused", { ...data, status: "403" }),
        ],
        (rendered) => Effect.flip(rendered),
      );
      expect(failures.map(({ message }) => message)).toEqual([
        "The code github.missing isn't in the catalog",
        "The catalog entry of github.other has no title",
        expect.stringContaining("The data of github.poll_refused doesn't decode"),
      ]);
      const untitledRendered = yield* renderFromCatalog(catalog, "github.other", data);
      expect(untitledRendered).toEqual({ message: "Untitled.", title: Option.none() });
    }),
  );
});
