import { OperatorApi } from "@usine/api/operator";
import { Schema } from "effect";
import { object, string } from "./sections";

const endpoints = new Map<
  string,
  { readonly parameters: ReadonlyArray<string>; readonly hasPayload: boolean }
>(
  [
    ...Object.values(OperatorApi.groups.operator.endpoints),
    ...Object.values(OperatorApi.groups.operations.endpoints),
  ].map(({ identifier, path, payload }) => [
    identifier,
    {
      parameters: path
        .split("/")
        .filter((part) => part.startsWith(":"))
        .map((part) => part.slice(1)),
      hasPayload: payload.size > 0,
    },
  ]),
);

const isParameter = Schema.is(Schema.Union([Schema.Finite, Schema.NonEmptyString]));

/** The supervisor records bare endpoint names. Older MCP calls and Codex also name the server. */
export const operationSubject = (
  server: string | undefined,
  operation: string,
  input: Schema.Json | undefined,
): string | undefined => {
  if (server !== undefined && server !== "usine") return undefined;
  const endpoint = endpoints.get(operation);
  if (endpoint === undefined) return undefined;
  const args = object(input);
  const { parameters, hasPayload } = endpoint;
  if (parameters.length === 0) {
    if (hasPayload) return string(object(args.body).repository);
    return operation === "overview" ? (string(args.view) ?? "instance") : "instance";
  }

  if (parameters.includes("item") && isParameter(args.item)) {
    const body = object(args.body);
    const owner = string(args.owner);
    const repository = string(args.repository) ?? string(body.repository);
    const repo =
      owner === undefined || repository === undefined ? repository : `${owner}/${repository}`;
    const to = string(body.toLane);
    return `${repo ?? string(args.project) ?? ""}#${args.item}${to === undefined ? "" : ` → ${to}`}`;
  }
  const target = parameters.map((key) => args[key]).filter(isParameter);
  return target.length === 0 ? undefined : target.join(" / ");
};
