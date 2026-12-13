import { OperatorApi } from "@usine/api/operator";
import { Schema } from "effect";
import { object, string } from "./sections";

const operatorTools = new Set([
  ...Object.keys(OperatorApi.groups.operator.endpoints),
  OperatorApi.groups.operations.endpoints.callOperation.name,
]);

const itemNumber = Schema.is(Schema.Union([Schema.Finite, Schema.NonEmptyString]));

/** The supervisor records bare endpoint names. Older MCP calls and Codex also name the server. */
export const operationSubject = (
  server: string | undefined,
  operation: string,
  input: Schema.Json | undefined,
): string | undefined => {
  const usine = server === undefined ? operatorTools.has(operation) : server === "usine";
  if (!usine) return undefined;

  const args = object(input);
  const body = object(args.body);
  const owner = string(args.owner);
  const repository = string(args.repository) ?? string(body.repository);
  const project = string(args.project);
  const lane = string(args.lane);
  if (itemNumber(args.item)) {
    const repo =
      owner === undefined || repository === undefined ? repository : `${owner}/${repository}`;
    const to = string(body.toLane);
    return `${repo ?? ""}#${args.item}${to === undefined ? "" : ` → ${to}`}`;
  }
  if (lane !== undefined) return project === undefined ? lane : `${project} / ${lane}`;
  return (
    string(args.runId) ??
    string(args.run) ??
    string(args.view) ??
    string(args.operation) ??
    string(args.loop) ??
    string(args.worker) ??
    string(args.identifier) ??
    string(args.name) ??
    string(args.sha) ??
    repository ??
    project ??
    "instance"
  );
};
