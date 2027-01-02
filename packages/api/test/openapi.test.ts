import { describe, expect, it } from "@effect/vitest";
import { MessageCode } from "@usine/core/message";
import { Schema } from "effect";
import type { OpenApi } from "effect/http-api";
import { apiErrors } from "../src/errors/errors.ts";
import { catalog, coreNamespaces } from "../src/messages/messages.ts";
import { operatorOpenApi } from "../src/openapi.ts";

const document = operatorOpenApi();
const codes: ReadonlySet<string> = new Set(Object.keys(catalog));
const errorClassNames: ReadonlySet<string> = new Set(apiErrors.map(({ name }) => name));
const isCode = Schema.is(MessageCode);

interface Description {
  readonly where: string;
  readonly text: string;
  /** The codes of each declared response status of the operation, if the text is an operation's. */
  readonly responses?: ReadonlyMap<string, ReadonlySet<string>>;
}

const methods: ReadonlyArray<OpenApi.OpenAPISpecMethodName> = [
  "get",
  "put",
  "post",
  "delete",
  "patch",
];

const operationTexts = (): ReadonlyArray<Description> =>
  Object.entries(document.paths).flatMap(([path, item]) =>
    methods.flatMap((method) => {
      const operation = item[method];
      if (operation === undefined) return [];
      const where = `${method.toUpperCase()} ${path}`;
      const responses = new Map(
        Object.entries(operation.responses).map(([status, response]) => [
          status,
          new Set(response.description.split(" | ")),
        ]),
      );
      return [
        { where, text: operation.summary ?? "", responses },
        { where, text: operation.description ?? "", responses },
        ...operation.parameters.map((parameter) => ({
          where: `${where} ${parameter.name}`,
          text: parameter.description ?? "",
        })),
      ];
    }),
  );

const descriptions: ReadonlyArray<Description> = [
  ...operationTexts(),
  ...(document.tags ?? []).map((tag) => ({
    where: `tag ${tag.name}`,
    text: tag.description ?? "",
  })),
];

const matches = (code: string, candidates: Iterable<string>) =>
  code.endsWith(".*")
    ? [...candidates].some((candidate) => candidate.startsWith(code.slice(0, -1)))
    : [...candidates].includes(code);

describe("the OpenAPI document's descriptions", () => {
  it("name no error tag", () => {
    const tags = descriptions.flatMap(({ where, text }) =>
      [...text.matchAll(/\b[A-Za-z]+\b/gu)]
        .map(([word]) => word)
        .filter((word) => /.Error$/u.test(word) || errorClassNames.has(word))
        .map((word) => `${where}: ${word}`),
    );
    expect(tags).toEqual([]);
  });

  it("name only codes of the catalog", () => {
    const unknown = descriptions.flatMap(({ where, text }) =>
      [...text.matchAll(/`([^`]+)`/gu)]
        .map(([, token = ""]) => token)
        .filter(
          (token) =>
            isCode(token.replace(/\.\*$/u, ".x")) &&
            coreNamespaces.has(token.slice(0, token.indexOf("."))) &&
            !matches(token, codes),
        )
        .map((token) => `${where}: ${token}`),
    );
    expect(unknown).toEqual([]);
  });

  it("give each status the code that the operation declares for it", () => {
    const undeclared = descriptions.flatMap(({ where, text, responses }) =>
      responses === undefined
        ? []
        : [...text.matchAll(/\b([1-5]\d\d) (?:and (?:the )?)?`([^`]+)`/gu)]
            .filter(([, status = "", code = ""]) => !matches(code, responses.get(status) ?? []))
            .map(([phrase]) => `${where}: ${phrase}`),
    );
    expect(undeclared).toEqual([]);
  });
});

describe("GET /api/auth/info", () => {
  // The sign-in page shows the command in a sentence, which has a gap when the key is absent.
  it("always returns the sign-in link command", () => {
    const response = document.paths["/api/auth/info"]?.get?.responses[200];
    expect(response?.content?.["application/json"]?.schema).toMatchObject({
      properties: { signInLinkCommand: { type: "string" } },
      required: expect.arrayContaining(["signInLinkCommand"]),
    });
  });
});
