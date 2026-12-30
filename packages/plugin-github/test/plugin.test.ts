import { NodeServices } from "@effect/platform-node";
import { assert, describe, expect, it } from "@effect/vitest";
import { RepositoryName } from "@usine/core/repository";
import {
  ChangedPullRequest,
  ContentHash,
  PollCursor,
  PullRequestPayload,
  PullRequestSnapshot,
  RepositoryChanges,
  RepositoryLabelCatalog,
} from "@usine/github/polling";
import { manifestJson } from "@usine/plugin/manifest";
import { type Observation, Sources } from "@usine/plugin/source";
import { testLayer } from "@usine/plugin/testing";
import { DateTime, Deferred, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import defaultPlugin, { gitHubPlugin } from "../src/plugin.ts";
import { emptyIntake, fakePluginGitHub, sourceContext } from "./support.ts";

const Manifest = Schema.Struct({
  dependencies: Schema.Record(Schema.String, Schema.String),
  peerDependencies: Schema.Record(Schema.String, Schema.String),
});

describe("@usine/plugin-github", () => {
  it.effect("exports the github plugin as default, which uses the github host service", () =>
    Effect.gen(function* () {
      expect(defaultPlugin).toBe(gitHubPlugin);
      const manifest = yield* manifestJson(gitHubPlugin);
      expect(manifest.name).toBe("github");
      expect(manifest.uses).toEqual(["github"]);
      expect(manifest.egress).toEqual([]);
      expect(manifest.webhook).not.toBeNull();
      expect(manifest.streams.map(({ name }) => name)).toEqual(["github.issue", "github.pr"]);
    }),
  );

  it.effect(
    "depends on @usine/core, @usine/github and @usine/plugin, and imports no other @usine package",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = path.join(import.meta.dirname, "..");
        const manifest = yield* fs
          .readFileString(path.join(root, "package.json"))
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))));
        const usine = [
          ...Object.keys(manifest.dependencies),
          ...Object.keys(manifest.peerDependencies),
        ].filter((name) => name.startsWith("@usine/"));
        expect(usine).toEqual(["@usine/core", "@usine/github", "@usine/plugin"]);
        expect(Object.keys(manifest.peerDependencies)).toEqual(["@usine/plugin", "effect"]);

        const sources = yield* fs.readDirectory(path.join(root, "src"), { recursive: true });
        const imported = new Set<string>();
        for (const file of sources.filter((name) => name.endsWith(".ts"))) {
          const text = yield* fs.readFileString(path.join(root, "src", file));
          for (const [, specifier] of text.matchAll(/from "(@usine\/[^/"]+)/gu)) {
            if (specifier !== undefined) imported.add(specifier);
          }
        }
        expect([...imported].sort()).toEqual(["@usine/core", "@usine/github", "@usine/plugin"]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // Catches a plugin that doesn't register the handler, whose entries then show no growth.
  it.effect("reads the size and the latest review of the pull request that it polled", () => {
    const repository = RepositoryName.make("acme/demo");
    const reviewUrl = `https://github.com/${repository}/pull/7#pullrequestreview-2`;
    const updatedAt = "2026-12-29T12:00:00Z";
    const none = { totalCount: 0, nodes: [] };
    const github = fakePluginGitHub({
      polling: {
        changes: (_repository, cursor: PollCursor) =>
          Effect.succeed(
            RepositoryChanges.make({
              cursor,
              items: [
                ChangedPullRequest.make({ number: 7, updatedAt: DateTime.makeUnsafe(updatedAt) }),
              ],
              backlog: false,
              nextPollAt: Option.none(),
            }),
          ),
        labels: () =>
          Effect.succeed(RepositoryLabelCatalog.make({ labels: [], entityTag: Option.none() })),
        checkOpenIssues: () => Effect.succeed({ missing: [], changed: [] }),
        snapshot: () =>
          Schema.decodeEffect(PullRequestPayload)({
            number: 7,
            title: "Change",
            body: "",
            url: `https://github.com/${repository}/pull/7`,
            state: "OPEN",
            isDraft: false,
            merged: false,
            createdAt: updatedAt,
            updatedAt,
            mergedAt: null,
            author: null,
            baseRefName: "main",
            headRefName: "change",
            headRefOid: "a".repeat(40),
            additions: 412,
            deletions: 30,
            changedFiles: 9,
            reviewDecision: null,
            mergeable: "MERGEABLE",
            statusCheckRollup: null,
            labels: none,
            reviewRequests: none,
            reviews: {
              totalCount: 1,
              nodes: [
                {
                  author: null,
                  state: "COMMENTED",
                  body: "",
                  submittedAt: updatedAt,
                  url: reviewUrl,
                  commit: null,
                },
              ],
            },
            reviewThreads: none,
            comments: none,
            closingIssuesReferences: none,
          }).pipe(
            Effect.orDie,
            Effect.map((payload) =>
              PullRequestSnapshot.make({
                payload,
                contentHash: ContentHash.make("c".repeat(64)),
              }),
            ),
          ),
      },
    });
    return Effect.gen(function* () {
      const { source } = yield* Sources;
      assert(Option.isSome(source));
      const observed = yield* Deferred.make<Observation>();
      const intake = {
        ...emptyIntake,
        observe: (observation: Observation) =>
          Deferred.succeed(observed, observation).pipe(
            Effect.as({ submissions: [], revokedRuns: 0, failures: [] }),
          ),
      };
      yield* Effect.forkScoped(source.value.run(sourceContext([repository], intake)));
      const { stream, payload } = yield* Deferred.await(observed);
      const reading = source.value.pullRequest?.(stream, payload) ?? Option.none();
      assert(Option.isSome(reading));
      const { size, latestReview } = reading.value;
      assert.deepStrictEqual(
        { ...size },
        { additions: 412, deletions: 30, changedFiles: 9, head: "a".repeat(40) },
      );
      assert.strictEqual(Option.getOrNull(latestReview)?.href, reviewUrl);
    }).pipe(
      Effect.provide(
        testLayer(gitHubPlugin, {
          settings: { pollInterval: 60, webhooks: { mode: "off" } },
        }).pipe(Layer.provide(github)),
      ),
      Effect.scoped,
    );
  });
});
