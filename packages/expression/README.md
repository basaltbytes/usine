# @usine/expression

Typed Common Expression Language (CEL) checking and evaluation for [usine](https://github.com/basaltbytes/usine). Describe object types and root variables in an `Environment`, then type-check and evaluate boolean trigger conditions, integer priority rules, and scalar prompt interpolations against plain JSON.

This package is on 0.x; APIs can change between minor releases.

## Installation

Requires Node.js 22 or newer and `effect` as a peer dependency.

```sh
npm install @usine/expression effect
# or
pnpm add @usine/expression effect
```

## Usage

Define a typed environment, then run `ExpressionEngine` with `MarcbachmannCelLayer`:

```ts
import {
  Environment,
  ExpressionEngine,
  ObjectField,
  ObjectType,
  Source,
  TypeReference,
  Variable,
} from "@usine/expression/expression-engine";
import { MarcbachmannCelLayer } from "@usine/expression/marcbachmann-cel";
import { Effect } from "effect";

const environment = Environment.make({
  types: [
    ObjectType.make({
      name: "Issue",
      fields: [
        ObjectField.make({ name: "state", type: TypeReference.make("string") }),
        ObjectField.make({ name: "title", type: TypeReference.make("string") }),
      ],
    }),
  ],
  variables: [Variable.make({ name: "item", type: TypeReference.make("Issue") })],
});

const program = Effect.gen(function* () {
  const engine = yield* ExpressionEngine;
  return yield* engine.evaluateBoolean(
    Source.make('item.state == "OPEN"'),
    environment,
    { item: { state: "OPEN", title: "Fix login timeout" } },
  );
}).pipe(Effect.provide(MarcbachmannCelLayer));
```

Nullable fields accept `null` or absent keys and support CEL optional syntax such as `item.?milestone.?title.orValue("none")`. JSON integers declared as `int` are converted to `bigint` before evaluation.

## Exports

| Subpath | Description |
| --- | --- |
| `@usine/expression/expression-engine` | `ExpressionEngine` service contract, `Scalar`, `ExpressionCheckError`, `ExpressionEvaluationError`, `ExpressionError`, and re-exported environment descriptors (`Environment`, `ObjectType`, `ObjectField`, `Variable`, `TypeReference`, `Source`). |
| `@usine/expression/marcbachmann-cel` | `MarcbachmannCelLayer` and `makeExpressionEngine()`, backed by `@marcbachmann/cel-js`. |

## Documentation

- [Expressions reference](https://docs.usine.dev/reference/configuration/expressions/)
- [Loops reference](https://docs.usine.dev/reference/configuration/loops/)
- [Storage and configuration architecture](https://github.com/basaltbytes/usine/blob/main/docs/architecture/storage-and-config.mdx)

## Contributing

From the [usine](https://github.com/basaltbytes/usine) monorepo root:

```sh
pnpm install
pnpm exec turbo run check --filter=@usine/expression
pnpm exec turbo run test --filter=@usine/expression
```

See [CONTRIBUTING.md](https://github.com/basaltbytes/usine/blob/main/CONTRIBUTING.md) for guidelines and open issues at [basaltbytes/usine/issues](https://github.com/basaltbytes/usine/issues).

## License

[AGPL-3.0-only](https://github.com/basaltbytes/usine/blob/main/LICENSE)
