// @module-tag timing
// @module-tag git
import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it("requires the Git 2.46 config get subcommand", () => {
  const name = execFileSync("git", ["config", "get", "user.name"], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_VALUE_0: "Test",
    },
  });
  expect(name.trim()).toBe("Test");
});
