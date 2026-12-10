import { assert, describe, it } from "@effect/vitest";
import { DeclaredLabel, GitHubLabelColor, GitHubLabelName } from "@usine/core/label";
import { RepositoryName } from "@usine/core/repository";
import type { GitHubLabelWriter } from "@usine/github/label-writer";
import { GitHubApiError, GitHubRateLimitError } from "@usine/github/github-app";
import { RepositoryLabel, RepositoryLabelColor, RepositoryLabelName } from "@usine/github/polling";
import { DateTime, Effect, Logger, Option } from "effect";
import { reconcileLabels } from "../src/plugins/bundled/github/polling/label-reconciliation.ts";

const repository = RepositoryName.make("basaltbytes/usine");
const declaration = (name: string, color?: string, description?: string) =>
  DeclaredLabel.make({
    name: GitHubLabelName.make(name),
    color: color === undefined ? Option.none() : Option.some(GitHubLabelColor.make(color)),
    description: Option.fromNullishOr(description),
  });
const createdLabel = (name: string, color = "ededed", description?: string) =>
  RepositoryLabel.make({
    name: RepositoryLabelName.make(name),
    color: RepositoryLabelColor.make(color),
    description: Option.fromNullishOr(description),
  });

describe("reconcileLabels", () => {
  it.effect("leaves a drifted existing label untouched and creates only the missing label", () => {
    const created: Array<string> = [];
    return Effect.gen(function* () {
      const logs: Array<{ readonly level: string; readonly message: string }> = [];
      const logger = Logger.make<unknown, void>(({ logLevel, message }) => {
        logs.push({
          level: logLevel,
          message: Array.isArray(message) ? message.map(String).join(" ") : String(message),
        });
      });
      const existing = createdLabel("ready", "000000", "Existing definition");
      const result = yield* reconcileLabels(
        {
          create: (_repository, label) =>
            Effect.sync(() => {
              created.push(label.name);
              return createdLabel(label.name);
            }),
        },
        repository,
        [declaration("ready", "ffffff", "Declared definition"), declaration("review")],
        [existing],
      ).pipe(Effect.withLogger(logger));

      assert.deepStrictEqual(created, ["review"]);
      assert.strictEqual(result.labels[0], existing);
      assert(logs.some(({ message }) => message.includes("left unchanged")));
    });
  });

  it.effect("reports one failed creation and continues creating sibling labels", () =>
    Effect.gen(function* () {
      const writer: GitHubLabelWriter["Service"] = {
        create: (_repository, label) =>
          label.name === "ready"
            ? Effect.fail(
                GitHubApiError.make({
                  operation: "create-repository-label",
                  status: Option.some(500),
                  message: "GitHub returned HTTP status 500",
                }),
              )
            : Effect.succeed(createdLabel(label.name)),
      };
      const result = yield* reconcileLabels(
        writer,
        repository,
        [declaration("ready"), declaration("review")],
        [],
      );

      assert.deepStrictEqual(
        result.labels.map(({ name }) => name),
        ["review"],
      );
      assert.deepStrictEqual(
        result.findings.map(({ repository, label, errorTag }) => ({
          repository,
          label,
          errorTag,
        })),
        [
          {
            repository: "basaltbytes/usine",
            label: "ready",
            errorTag: "GitHubApiError",
          },
        ],
      );
      assert.strictEqual(result.catalogChanged, true);
    }),
  );

  it.effect("defers remaining creations when GitHub rate-limits the repository", () => {
    const attempted: Array<string> = [];
    const retryAt = DateTime.makeUnsafe("2026-09-03T10:00:00Z");
    return Effect.gen(function* () {
      const result = yield* reconcileLabels(
        {
          create: (_repository, label) => {
            attempted.push(label.name);
            return Effect.fail(
              GitHubRateLimitError.make({
                operation: "create-repository-label",
                retryAt,
                message: "GitHub rate limit reached",
              }),
            );
          },
        },
        repository,
        [declaration("ready"), declaration("review")],
        [],
      );

      assert.deepStrictEqual(attempted, ["ready"]);
      assert.deepStrictEqual(
        result.findings.map(({ label }) => label),
        ["ready"],
      );
      assert.deepStrictEqual(Option.getOrNull(result.nextPollAt), retryAt);
    });
  });
});
