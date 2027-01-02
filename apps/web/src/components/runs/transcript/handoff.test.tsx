import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AttemptView, SandboxWorkerAccess } from "@usine/api/run";
import { sessionView } from "@usine/api/session";
import { HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
import { Option } from "effect";
import { renderToStaticMarkup } from "react-dom/server";
import { assert, describe, it } from "vitest";
import { SessionHandoff } from "~/components/runs/transcript/handoff";
import { capabilitiesQuery } from "~/lib/configuration/capabilities";
import { capabilitiesFixture } from "~/lib/configuration/fixture";
import { endedAttempt, liveAttempt, parent } from "~/lib/runs/transcript/fixture";

const saved = HarnessSession.make({
  id: HarnessSessionId.make("native-session"),
  cwd: "/worker/repo",
});

const markup = (attempt: AttemptView, harnessSession = Option.some(saved)) => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(capabilitiesQuery().queryKey, capabilitiesFixture());
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <SessionHandoff
        session={{ session: sessionView(parent), harnessSession }}
        attempt={attempt}
      />
    </QueryClientProvider>,
  );
};

const unavailable = "Available after the attempt ends.";

describe("resume command", () => {
  it("isn't offered while another program can still write to the session", () => {
    const html = markup(liveAttempt);
    assert.include(html, unavailable);
    assert.notInclude(html, "codex resume");
    assert.notInclude(html, "Copy command");
  });

  it("is offered after the attempt ends", () => {
    const html = markup(endedAttempt);
    assert.include(html, "codex resume");
    assert.include(html, "Copy command");
    assert.notInclude(html, unavailable);
  });

  it("isn't promised for a running attempt whose session can never be resumed", () => {
    const sandboxed = AttemptView.make({
      ...liveAttempt,
      workerAccess: SandboxWorkerAccess.make({}),
    });
    assert.notInclude(markup(sandboxed), unavailable);
    assert.notInclude(markup(liveAttempt, Option.none()), unavailable);
  });

  it("is replaced by the reason when no harness session was saved", () => {
    const html = markup(endedAttempt, Option.none());
    assert.include(html, "No saved harness session");
    assert.notInclude(html, "Copy command");
  });
});
