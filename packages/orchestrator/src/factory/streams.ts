import { FactoryDepth, needStream, runStream } from "@usine/core/factory-event";
import {
  Environment,
  ObjectField,
  ObjectType,
  TypeReference,
  Variable,
  type StreamDescriptor,
} from "@usine/plugin/stream";
import { Effect, Schema } from "effect";

export const FactorySettings = Schema.Struct({
  depth: FactoryDepth.check(Schema.isGreaterThan(0)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(1)),
  ),
});
const field = (name: string, type = "string", nullable = false) =>
  ObjectField.make({ name, type: TypeReference.make(type), nullable });
const variable = (name: string, type: string) =>
  Variable.make({ name, type: TypeReference.make(type) });
const common = {
  subject: "item",
  condition: "required",
  labels: false,
  pullRequest: false,
  backfill: false,
  settings: FactorySettings,
  settingFields: [{ key: "depth", label: "Maximum event depth", default: 1 }],
  loopKeys: ["ci"],
} as const;
export const factoryStreams: ReadonlyArray<StreamDescriptor> = [
  {
    ...common,
    name: runStream,
    label: "closed run",
    repository: "source",
    environment: Environment.make({
      types: [
        ObjectType.make({
          name: "Handoff",
          fields: ["fixRun", "fixLoop", "head", "reason"].map((name) => field(name)),
        }),
        ObjectType.make({
          name: "ClosedRun",
          fields: [
            field("id"),
            field("loop"),
            field("state"),
            field("outcome", "string", true),
            field("failure", "string", true),
            field("attempts", "int"),
            field("openedAt"),
            field("closedAt"),
            field("handoff", "Handoff", true),
          ],
        }),
      ],
      variables: [
        variable("run", "ClosedRun"),
        variable("subject", "dyn"),
        variable("repository", "string"),
      ],
    }),
  },
  {
    ...common,
    name: needStream,
    label: "need",
    repository: "none",
    environment: Environment.make({
      types: [],
      variables: [
        variable("kind", "string"),
        variable("need", "dyn"),
        variable("run", "dyn"),
        variable("subject", "dyn"),
      ],
    }),
  },
];
