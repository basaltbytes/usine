// @module-tag timing
import { hasUpgradeTools, run, slowCli } from "../helper-fixture.ts";

import { describe, expect, it } from "@effect/vitest";

describe.skipIf(!hasUpgradeTools)("upgrade helper handover (requires GNU tools and flock)", () => {
  it("lets the server finish its handover when a question about its state fails", slowCli, () => {
    const result = run("query-fails-once");
    expect(result.failed, result.output).toBe(false);
    expect(result.output).toContain("reason=state-unavailable");
    expect(result.record.status).toBe("good");
    expect(result.running).toBe("@usine/server@2.0.0");
    expect(result.output).not.toContain("reason=handover-exceeded");
    expect(result.commands, "no signal cuts the handover short").not.toContain("MainPID");
  });

  it.each(["exit-term", "exit-kill"] as const)(
    "asks again for the process of a server that outlives its handover: %s",
    slowCli,
    (shutdown) => {
      const result = run("pid-fails-once", shutdown);
      expect(result.failed, result.output).toBe(false);
      expect(result.output).toContain("reason=pid-unavailable");
      expect(result.record.status).toBe("good");
    },
  );

  it.each(["exit-term", "exit-kill"] as const)(
    "finishes an upgrade when the server disappears before %s",
    slowCli,
    (shutdown) => {
      const upgraded = run("good", shutdown);
      expect(upgraded.failed).toBe(false);
      expect(upgraded.record.status).toBe("good");
      expect(upgraded.output).toContain("reason=handover-exceeded limit_seconds=390");
    },
  );

  it.each(["exit-term", "exit-kill"] as const)(
    "finishes a rollback when the server disappears before %s",
    slowCli,
    (shutdown) => {
      const recovered = run("bad-api", shutdown);
      expect(recovered.failed).toBe(false);
      expect(recovered.record.status).toBe("rolled-back");
      expect(recovered.commands).toContain("@usine/server@1.0.0");
    },
  );
});
