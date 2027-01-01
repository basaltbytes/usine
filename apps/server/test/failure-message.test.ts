import { WorkerName } from "@usine/core/worker";
import { WorkerCapabilityError } from "@usine/executor";
import { HttpDispatcherError } from "@usine/agents/http-dispatcher";
import { assert, describe, it } from "vitest";
import { failureMessage } from "../src/failure-message.ts";
import { MigrationBackupError } from "../src/instance/migration-backup.ts";
import { WindowsDriveInstanceError } from "../src/instance/windows-drive.ts";
import { PluginNotInstalledError } from "../src/plugins/add.ts";
import { NpmError } from "../src/plugins/folder.ts";
import { PluginNotRemovedError } from "../src/plugins/remove.ts";

describe("CLI failure messages", () => {
  it("names the Worker, the failed check, and the cause of a preflight refusal", () => {
    const message = failureMessage(
      WorkerCapabilityError.make({
        worker: WorkerName.make("eu-one"),
        capability: "machine",
        message: 'Can\'t connect to SSH worker "eu-one" at usine@10.0.0.2',
        cause: new Error("Permission denied (publickey).\nsecond line"),
      }),
    );
    assert.strictEqual(
      message,
      'usine up did not start: worker "eu-one" failed its machine check: Can\'t connect to SSH worker "eu-one" at usine@10.0.0.2 (Permission denied (publickey)). Fix the worker or its entry under workers in usine.yaml, then run usine up again.',
    );
  });

  it("names the proxy settings when the HTTP dispatcher can't be installed", () => {
    const message = failureMessage(
      HttpDispatcherError.make({
        operation: "install the HTTP dispatcher",
        message: "Invalid URL protocol: the URL must start with `http:` or `https:`.",
        cause: new TypeError("Invalid URL protocol: the URL must start with `http:` or `https:`."),
      }),
    );
    assert.strictEqual(
      message,
      "usine up did not start: could not install the HTTP dispatcher for the server's HTTP requests (Invalid URL protocol: the URL must start with `http:` or `https:`). Check the httpProxy value in the settings.json of Pi's agent folder (~/.pi/agent, or PI_CODING_AGENT_DIR), and the http_proxy, https_proxy, HTTP_PROXY, and HTTPS_PROXY variables (the lowercase ones take precedence), then run usine up again.",
    );
  });

  it("names the folder, the drive, and a Linux folder when the instance is on a Windows drive", () => {
    const message = failureMessage(
      WindowsDriveInstanceError.make({
        directory: "/mnt/c/Users/me/usine",
        mountPoint: "/mnt/c",
        source: "C:\\",
      }),
    );
    assert.include(message, "/mnt/c/Users/me/usine");
    assert.include(message, "the Windows drive C:\\, mounted at /mnt/c");
    assert.include(message, "~/usine-instance");
  });

  // npm ends some of its reasons with a period, and a plugin's reason comes as sentences.
  it("ends the message of each plugin command with one period", () => {
    const messages = [
      PluginNotInstalledError.make({ source: "github:acme/x", reason: "It has no plugin." }),
      PluginNotRemovedError.make({ message: "No plugin is named echo." }),
      NpmError.make({ reason: "No matching version found for x@9.0.0." }),
    ].map(failureMessage);
    assert.deepStrictEqual(messages, [
      "github:acme/x wasn't installed: It has no plugin.",
      "No plugin is named echo.",
      "npm failed: No matching version found for x@9.0.0.",
    ]);
  });

  // Catches a stopped start that doesn't say which disk is full.
  it("names the path and the reason when the backup before a migration fails", () => {
    const path = "/home/me/usine/.usine/backups/runtime-20270101T090000Z-before-2.0.0.sqlite";
    const message = failureMessage(
      MigrationBackupError.make({ path, reason: "database or disk is full" }),
    );
    assert.strictEqual(
      message,
      `usine up did not start: could not back up the runtime store to ${path} (database or disk is full). Check the folder's free space and permissions, then run usine up again.`,
    );
  });
});
