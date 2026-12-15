import { NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { InstanceDirectory } from "@usine/core/instance";
import { DateTime, Effect, FileSystem, Option } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Port, ProviderCommand, SignInCommand } from "../src/cli.ts";
import { ServerOrigin } from "../src/deployment.ts";
import {
  InstanceLaunch,
  InstanceRecord,
  ProcessId,
  instanceFiles,
  writeRecord,
} from "../src/instance/record.ts";
import { signIn } from "../src/auth/cli.ts";
import { providerCommand } from "../src/providers/cli.ts";
import { localSecret } from "./auth/fixture.ts";

const fingerprint = Effect.flatMap(FileSystem.FileSystem, (fs) =>
  fs.readFileString(new URL("../../../packages/api/dist/contract.txt", import.meta.url).pathname),
).pipe(Effect.map((value) => value.trim()));

/** An instance of another release: it records each request's version header and answers 426. */
const otherRelease = (sent: Array<string | undefined>) =>
  HttpClient.make((request) => {
    sent.push(request.headers["x-usine-api-version"]);
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        Response.json(
          {
            code: "api.version_mismatch",
            data: { server: "9.9.9", client: "0.0.1" },
            message: "This app (0.0.1) and this instance (usine 9.9.9) must have the same version.",
          },
          { status: 426 },
        ),
      ),
    );
  });

it.live(
  "signs in with the API contract in the version header, and reports a version mismatch",
  () =>
    Effect.gen(function* () {
      const sent: Array<string | undefined> = [];
      const contract = yield* fingerprint;
      const refused = yield* signIn(
        InstanceDirectory.make("/nonexistent"),
        SignInCommand.make({
          action: "device",
          origin: ServerOrigin.make("https://usine.example"),
        }),
      ).pipe(Effect.provideService(HttpClient.HttpClient, otherRelease(sent)), Effect.flip);
      assert.deepStrictEqual(sent, [contract]);
      assert.strictEqual(refused._tag, "SignInError");
      assert.deepStrictEqual(
        refused._tag === "SignInError" ? refused.code : Option.none(),
        Option.some("api.version_mismatch"),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "connects a provider with the API contract in the version header, and reports a version mismatch",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped();
      const directory = InstanceDirectory.make(folder);
      const files = instanceFiles(directory);
      yield* fs.makeDirectory(files.folder);
      yield* fs.writeFileString(`${files.folder}/admin-token`, localSecret, { mode: 0o600 });
      yield* writeRecord(
        files,
        InstanceRecord.make({
          pid: ProcessId.make(process.pid),
          version: "9.9.9",
          startedAt: DateTime.nowUnsafe(),
          launch: InstanceLaunch.make({
            node: process.execPath,
            nodeOptions: [],
            script: "/usine/main.js",
            port: Port.make(4_100),
            logLevel: "Info",
            allowVolatileInstance: false,
          }),
        }),
      );
      const sent: Array<string | undefined> = [];
      const contract = yield* fingerprint;
      const refused = yield* providerCommand(
        directory,
        ProviderCommand.make({
          provider: "claude",
          action: "login",
          mode: "subscription",
          target: Option.none(),
        }),
      ).pipe(Effect.provideService(HttpClient.HttpClient, otherRelease(sent)), Effect.flip);
      assert.deepStrictEqual(sent, [contract]);
      assert.strictEqual(refused._tag, "ProviderCommandError");
      assert.include(refused.message, "(api.version_mismatch)");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
