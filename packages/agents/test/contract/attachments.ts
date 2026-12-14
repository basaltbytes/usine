import { HarnessSession, HarnessSessionId } from "@usine/core/agent/session";
import { Effect } from "effect";
import { catalog } from "../../src/harness/catalog.ts";
import { continuationPolicy } from "../../src/harness/continuation.ts";
import {
  type PromptAttachment,
  type Start,
  StartPrompt,
  StartResume,
} from "../../src/harness/contract.ts";
import { admitChild, childRestart, childSpec } from "../../src/harness/launch.ts";
import type { HarnessRuntime } from "../../src/harness/runtime.ts";
import { taskTurn } from "../../src/harness/user-turn.ts";
import { type ChildRequest, ChildSessionJournal } from "../../src/runtime.ts";

const attachments: ReadonlyArray<PromptAttachment> = [
  {
    type: "image",
    mediaType: "image/png",
    name: "shot.png",
    path: "/work/1.png",
    data: new Uint8Array([0, 255]),
  },
  {
    type: "file",
    mediaType: "application/pdf",
    name: "spec.pdf",
    path: "/work/2.pdf",
    data: new Uint8Array([1]),
  },
  {
    type: "file",
    mediaType: "text/plain",
    name: "log.txt",
    path: "/work/3.txt",
    data: new Uint8Array([2]),
  },
];

const text = "Compare these.";

export const attachmentStarts = (request: ChildRequest, id: string) => [
  StartPrompt.make({ text, attachments }),
  StartResume.make({
    reference: HarnessSession.make({ id: HarnessSessionId.make(id), cwd: request.cwd }),
    attachments,
  }),
];

export const sendAttachments = (runtime: HarnessRuntime, request: ChildRequest, start: Start) =>
  Effect.gen(function* () {
    const admitted = yield* admitChild(catalog, request);
    const spec = childSpec(request, admitted);
    const policy = yield* continuationPolicy(spec, text, childRestart(request)).pipe(
      Effect.provideService(ChildSessionJournal, ChildSessionJournal.noop),
    );
    const session = yield* runtime.open(spec, start, {
      ...policy,
      recover: (_state, _tools, _unread, _emit, send) => send(taskTurn(text)),
    });
    if (start._tag === "StartResume") yield* session.recover([]);
  });
