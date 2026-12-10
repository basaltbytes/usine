import { StreamView } from "@usine/api/configuration";
import { ConfigurationFormKind } from "@usine/config/folder-codec";
import { environmentFor } from "@usine/config/payload-slices";
import { Stream } from "@usine/core/trigger";
import { Field } from "@usine/core/display";
import { WORKER_KINDS } from "@usine/core/worker";
import { Option } from "effect";

/** The entity kinds that have a form; every other kind is edited as text. */
export const formKinds = ConfigurationFormKind.literals;

/** The worker kinds that a worker's `kind` can name. */
export const workerKinds = WORKER_KINDS;

const text = (
  key: string,
  label: string,
  required: boolean,
  help: string,
  fallback: string | null,
) =>
  Field.make({
    key,
    label,
    help: Option.some(help),
    input: { _tag: "Text" },
    required,
    default: fallback,
  });

type StreamFacts = Pick<StreamView, "label" | "pullRequests" | "labels" | "settings">;

const streams = {
  issue: { label: "Issues", pullRequests: false, labels: true, settings: [] },
  pr: { label: "Pull requests", pullRequests: true, labels: true, settings: [] },
  schedule: {
    label: "Schedule",
    pullRequests: false,
    labels: false,
    settings: [
      text(
        "cron",
        "Cron",
        true,
        "Five fields: minute, hour, day of month, month, day of week.",
        null,
      ),
      text("tz", "Time zone", false, "An IANA time zone, such as Europe/Paris.", "UTC"),
    ],
  },
} satisfies { readonly [S in Stream]: StreamFacts };

/**
 * The streams that the loop parser accepts, each with its settings and the CEL environment of a
 * loop's expressions on it.
 */
export const streamViews: ReadonlyArray<StreamView> = Stream.literals.map((name) =>
  StreamView.make({
    name,
    ...streams[name],
    environment: {
      types: environmentFor(name).types.map(({ name, fields }) => ({
        name,
        fields: fields.map((field) => ({
          name: field.name,
          type: field.type,
          nullable: field.nullable,
        })),
      })),
      variables: environmentFor(name).variables.map(({ name, type }) => ({ name, type })),
    },
  }),
);
