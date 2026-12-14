import { OperatorApi } from "@usine/api/operator";
import { Schema } from "effect";
import { object, string } from "./sections";

const pathParameters = new Map<string, ReadonlyArray<string>>(
  [
    ...Object.values(OperatorApi.groups.operator.endpoints),
    ...Object.values(OperatorApi.groups.operations.endpoints),
  ].map(({ identifier, path }) => [
    identifier,
    path
      .split("/")
      .filter((part) => part.startsWith(":"))
      .map((part) => part.slice(1)),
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
  const args = object(input);
  const parameters = pathParameters.get(operation);
  if (parameters === undefined)
    return server === "usine" && operation === "run" ? string(args.run) : undefined;
  if (parameters.length === 0)
    return operation === "overview" ? (string(args.view) ?? "instance") : "instance";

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
