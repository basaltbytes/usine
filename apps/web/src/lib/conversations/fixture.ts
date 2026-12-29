import { ChangeNotice } from "@usine/api/changes";
import type { ApiErrorCode, ApiErrorData } from "@usine/api/errors";
import { GitHubUserId, PermissionGrant, ProjectScope } from "@usine/core/access";
import { AgentName } from "@usine/core/agent";
import { Effort, BrainSpec, Harness, ModelId } from "@usine/core/agent/brain";
import {
  type AgentSessionEvent,
  type ContextUsage,
  ReasoningOutput,
  RoleName,
  RoleSession,
  SessionTokensUpdated,
  TextOutput,
  type TokenBreakdown,
  TokenCount,
  UsdAmount,
  ToolFinished,
  ToolStarted,
  AgentSessionId,
  HarnessSession,
  HarnessSessionId,
} from "@usine/core/agent/session";
import {
  ComputerId,
  ComputerName,
  ComputerPlace,
  HarnessReport,
  instancePlace,
  OfferedModel,
  type RanOn,
  SignInLabel,
} from "@usine/core/computer";
import {
  Canceled,
  Conversation,
  ConversationId,
  ConversationTitle,
  defaultFormat,
  EventSequence,
  Failed,
  Interrupted,
  MemberMessage,
  MessageBody,
  MessageSequence,
  Queued,
  Running,
  Succeeded,
  SupervisorMessage,
  TurnEvent,
  TurnId,
  TurnMember,
  type TurnSource,
  type TurnState,
  Waiting,
} from "@usine/core/conversation";
import { OperatorLogin } from "@usine/core/operator";
import { ProjectId } from "@usine/core/project";
import {
  ConversationArchiveView,
  ConversationEventsView,
  ConversationStatusView,
  ConversationsView,
  ReadMarkerView,
  ConversationView,
  EVENTS_PAGE,
  MessagePayload,
  PostedView,
  TurnView,
} from "@usine/api/conversation";
import { ComputerView, ComputersView } from "@usine/api/computer";
import { agentView, computerAvailability } from "@usine/api/computer/agents";
import { coreMessage } from "@usine/api/messages";
import { DateTime, Option, Schema } from "effect";

/** The project of `taskOverview`, whose repository is `basaltbytes/usine`. */
export const conversationProject = ProjectScope.make({
  project: ProjectId.make("basaltbytes-usine"),
});
/** The grants of a member who can talk to the supervisor in `conversationProject`. */
export const conversationOperator = (["read", "operate"] as const).map((permission) =>
  PermissionGrant.make({ permission, scope: conversationProject }),
);
export const ada = TurnMember.make({ id: GitHubUserId.make(7), login: OperatorLogin.make("ada") });
export const grace = TurnMember.make({
  id: GitHubUserId.make(8),
  login: OperatorLogin.make("grace"),
});
export const conversationId = ConversationId.make("c-1");
/** The notice that `conversationId` changed. */
export const conversationNotice = (revision: number) =>
  ChangeNotice.make({
    revision,
    reset: false,
    changes: [{ kind: "conversation", id: conversationId }],
  });

const signedIn = (harness: string, signIn: string, models: Readonly<Record<string, string>>) =>
  HarnessReport.make({
    harness: Harness.make(harness),
    found: true,
    version: Option.some("2.1.354"),
    minimumVersion: "2.1.300",
    meetsMinimum: true,
    signedIn: true,
    signIn: Option.some(SignInLabel.make(signIn)),
    problem: Option.none(),
    models: Object.entries(models).map(([id, label]) =>
      OfferedModel.make({ id: ModelId.make(id), label }),
    ),
  });

export const claudeReport = signedIn("claude", "Claude Max", {
  "claude-opus-5-6": "Opus 5.6",
  "claude-sonnet-5-5": "Sonnet 5.5",
});
const bothAgents = [
  claudeReport,
  signedIn("codex", "ChatGPT Plus", { "gpt-6-astra": "GPT-6 Astra" }),
];

type ComputerFields = {
  readonly id?: string;
  readonly name?: string;
  readonly connected?: boolean;
  readonly reports?: ReadonlyArray<HarnessReport>;
};

/** Returns a computer of `ada` as the server shows it: connected with both agents by default. */
export const computerWith = ({
  id = "laptop",
  name = "MacBook Pro",
  connected = true,
  reports = bothAgents,
}: ComputerFields = {}): typeof ComputerView.Type => ({
  id: ComputerId.make(id),
  name: ComputerName.make(name),
  connected,
  lastSeen: DateTime.makeUnsafe("2026-11-17T09:00:00.000Z"),
  harnesses: reports.map(agentView),
  ...computerAvailability(connected, reports),
});

export const computerView = computerWith();

/** The place of `member`'s turns on `computerView`. */
export const onLaptop = (member: TurnMember) =>
  ComputerPlace.make({
    computer: computerView.id,
    name: computerView.name,
    member: member.id,
    brain: BrainSpec.make({
      harness: Harness.make("codex"),
      model: ModelId.make("gpt-6-astra"),
      effort: Effort.make("high"),
    }),
  });

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 10, 17, 9, minute));
const session = RoleSession.make({
  id: AgentSessionId.make("c-1"),
  role: RoleName.make("supervisor"),
  agent: AgentName.make("supervisor"),
  brain: BrainSpec.make({
    harness: Harness.make("claude"),
    model: ModelId.make("claude-sonnet-5-5"),
    effort: Effort.make("low"),
  }),
});

type Post = {
  readonly turn: string;
  readonly member: TurnMember;
  readonly text: string;
  readonly minute: number;
  readonly state: TurnState;
  readonly answer?: string;
  /** Where the turn runs, the instance by default. */
  readonly place?: ComputerPlace;
  /** Where the turn ran, or nothing before it starts. */
  readonly ranOn?: RanOn;
  /** Whether the turn started a new session and sent the earlier messages again. */
  readonly restarted?: boolean;
  /** The source that the answer read. */
  readonly sources?: ReadonlyArray<TurnSource>;
};

type ConversationFields = {
  readonly id?: string;
  readonly title?: string;
  readonly scope?: Conversation["scope"];
};

/** Returns the message of `post`, at `sequence`, and its turn. */
const postedOf = (conversation: ConversationId, post: Post, sequence: number) => {
  const turn = TurnId.make(post.turn);
  const message = MemberMessage.make({
    conversation,
    sequence: MessageSequence.make(sequence),
    turn,
    format: defaultFormat,
    body: MessageBody.make(post.text),
    createdAt: at(post.minute),
    role: "member",
    author: post.member.login,
  });
  return {
    message,
    turn: {
      id: turn,
      conversation,
      member: post.member,
      message: message.sequence,
      reply: defaultFormat,
      queuedAt: at(post.minute),
      place: post.place ?? instancePlace,
      ranOn: post.ranOn ?? null,
      state: post.state,
      notice: post.restarted === true ? coreMessage("conversation.session_restarted", {}) : null,
    },
  };
};

/** Returns a conversation view with one turn per post, answered when the post has an answer. */
export const conversationOf = (
  posts: ReadonlyArray<Post>,
  {
    id = conversationId,
    title = "Why is run 7431 waiting?",
    scope = conversationProject,
  }: ConversationFields = {},
): typeof ConversationView.Type => {
  const conversation = ConversationId.make(id);
  let sequence = 0;
  const messages: Array<MemberMessage | SupervisorMessage> = [];
  const turns = posts.map((post) => {
    sequence += 1;
    const { message, turn } = postedOf(conversation, post, sequence);
    messages.push(message);
    return {
      ...turn,
      answer: post.answer,
      sources: post.sources ?? [],
      minute: post.minute,
    };
  });
  for (const turn of turns)
    if (turn.answer !== undefined) {
      sequence += 1;
      messages.push(
        SupervisorMessage.make({
          conversation,
          sequence: MessageSequence.make(sequence),
          turn: turn.id,
          format: defaultFormat,
          body: MessageBody.make(turn.answer),
          createdAt: at(turn.minute + 1),
          role: "supervisor",
          sources: turn.sources,
        }),
      );
    }
  return {
    conversation: Conversation.make({
      id: conversation,
      title: ConversationTitle.make(title),
      scope,
      anchor: Option.none(),
      createdBy: posts[0]?.member.login ?? ada.login,
      createdAt: at(posts[0]?.minute ?? 0),
      place: posts.at(-1)?.place ?? instancePlace,
    }),
    messages,
    turns: turns.map(({ answer: _answer, sources: _sources, minute: _minute, ...turn }) => turn),
    requests: [],
  };
};

export const reportedUsage = (
  tokens: number,
  costUsd?: number,
  {
    breakdown,
    context,
  }: { readonly breakdown?: TokenBreakdown; readonly context?: ContextUsage } = {},
) =>
  Option.some(
    SessionTokensUpdated.make({
      session,
      totalTokens: TokenCount.make(tokens),
      costUsd: costUsd === undefined ? Option.none() : Option.some(UsdAmount.make(costUsd)),
      breakdown: Option.fromNullishOr(breakdown),
      context: Option.fromNullishOr(context),
    }),
  );

export const running = (minute: number) => Running.make({ startedAt: at(minute) });
/** A turn that waits for `computer` to connect, or to have a place when it is `full`. */
export const waiting = (computer: string, minute: number, full = false) =>
  Waiting.make({
    full,
    computer: ComputerId.make("laptop"),
    name: ComputerName.make(computer),
    since: at(minute),
  });
export const queued = Queued.make({});
export const answered = (minute: number) =>
  Succeeded.make({
    startedAt: at(minute),
    endedAt: at(minute + 1),
    session: HarnessSession.make({
      id: HarnessSessionId.make("saved-conversation"),
      cwd: "/conversation",
    }),
    usage: Option.none(),
  });
export const interrupted = (minute: number) =>
  Failed.make({
    startedAt: at(minute),
    endedAt: at(minute + 1),
    failure: Interrupted.make({}),
    usage: Option.none(),
  });
export const canceledBy = (minute: number, by: TurnMember) =>
  Canceled.make({
    startedAt: Option.some(at(minute)),
    endedAt: at(minute + 1),
    by: by.login,
    usage: Option.none(),
  });

/** Returns a conversation with one answered turn. */
export const answeredConversation = (fields?: { readonly id: string; readonly title: string }) =>
  conversationOf(
    [
      {
        turn: "t-1",
        member: ada,
        text: "Why is run 7431 waiting?",
        minute: 1,
        state: answered(1),
        answer: "It waits for approval.",
      },
    ],
    fields,
  );
/** Returns another answered conversation, to list beside the first one. */
export const secondConversation = () =>
  answeredConversation({ id: "c-2", title: "Which loops are paused?" });

/** The events of one turn: some text, then a tool call that `finished` decides whether ended. */
export const turnEvents = (turn: string, first: number, finished: boolean) => {
  const id = TurnId.make(turn);
  const events = [
    TextOutput.make({ session, text: "Checking the overview for run 7431." }),
    ToolStarted.make({
      session,
      callId: "call-1",
      tool: "mcp__usine__overview",
      input: { view: "attention" },
    }),
    ...(finished
      ? [
          ToolFinished.make({
            session,
            callId: "call-1",
            tool: "mcp__usine__overview",
            output: '{"needsYou":[{"_tag":"ApprovalNeed","runId":"run-7431"}]}',
            isError: false,
          }),
          SessionTokensUpdated.make({ session, totalTokens: TokenCount.make(1200) }),
        ]
      : []),
  ];
  return events.map((event, index) =>
    TurnEvent.make({
      conversation: conversationId,
      sequence: EventSequence.make(first + index),
      turn: id,
      event,
    }),
  );
};

type Call = {
  readonly tool: string;
  readonly input: Schema.Json;
  /** Whether the call finished, failed, or is still running; `finished` by default. */
  readonly outcome?: "finished" | "failed" | "running";
};

const supervisorTools: ReadonlyArray<Call> = [
  { tool: "mcp__usine__overview", input: { view: "attention" } },
  { tool: "Read", input: { file_path: "packages/orchestrator/src/run/approval.ts" } },
  { tool: "Grep", input: { pattern: "awaitingApproval" } },
  { tool: "mcp__usine__detail", input: { runId: "run-7431" } },
  { tool: "Read", input: { file_path: "packages/config/src/loop.ts" } },
];

/** Returns `count` finished calls that cycle through the supervisor's usual tools. */
export const supervisorCalls = (count: number): ReadonlyArray<Call> =>
  Array.from({ length: count }, (_, index) => index).flatMap(
    (index) => supervisorTools[index % supervisorTools.length] ?? [],
  );

/**
 * The events of one turn: `steps` in order, where a string is a text and a call is started and,
 * unless it is running, finished.
 */
export const stepEvents = (
  turn: string,
  first: number,
  steps: ReadonlyArray<string | Call | { readonly reasoning: string }>,
) => {
  const id = TurnId.make(turn);
  const events = steps.flatMap((step, index): ReadonlyArray<AgentSessionEvent> => {
    if (Schema.is(Schema.String)(step)) return [TextOutput.make({ session, text: step })];
    if ("reasoning" in step) return [ReasoningOutput.make({ session, text: step.reasoning })];
    const callId = `call-${index + 1}`;
    const started = ToolStarted.make({ session, callId, tool: step.tool, input: step.input });
    if (step.outcome === "running") return [started];
    const failed = step.outcome === "failed";
    return [
      started,
      ToolFinished.make({
        session,
        callId,
        tool: step.tool,
        output: failed ? "Run run-9999 was not found." : "{}",
        isError: failed,
      }),
    ];
  });
  return events.map((event, index) =>
    TurnEvent.make({
      conversation: conversationId,
      sequence: EventSequence.make(first + index),
      turn: id,
      event,
    }),
  );
};

export const markdownAnswer = [
  "Run 7431 is **waiting for approval**. The `start-dev` loop is gated:",
  "",
  "1. Open the run from **Needs attention**.",
  "2. Approve it, or cancel it if the issue is stale.",
].join("\n");

/**
 * An answer that names tasks, runs, a source line, configuration, and labels of `summaryOverview`'s
 * project in a heading, paragraphs, a list, and a table with a pull request and an issue column.
 */
export const referenceAnswer = [
  "### Where #40 stands",
  "",
  "#40 waits on review: `run-again` is running, and `run-approve` waits for approval. Its pull request carries `ready-for-review`.",
  "",
  "#1337 (React Compiler, issue #1321) passed its last two reviews and merged this morning.",
  "",
  "- #12 waits in the backlog with no run.",
  "- #1342 runs again after its first review asked for a test of the shutdown order.",
  "- #1338 was already fixed in #1321, so the failed run can be closed.",
  "- The reader keeps its place in `basaltbytes/usine/apps/web/src/components/runs/transcript/reader-line.tsx:48`.",
  "- `review-pr` runs with the `developer` agent on `eu-1`.",
  "",
  "| PR | Issue | Run | Label | Reviews | Result |",
  "| --- | --- | --- | --- | --- | --- |",
  "| #42 | #40 | `run-again` | `ready-for-review` | 1 | Waits on review |",
  "| #1359 | #1342 | None | `bug` | 1 | Fixing the review |",
  "| #1337 | #1321 | None | None | 2 | Merged |",
  "| #1352 | #1327 | None | None | 2 | Merged |",
  "",
  "Open [the task list](/projects/basaltbytes-usine/tasks) for the rest.",
].join("\n");

/** Returns a JSON response with `value` encoded by `schema`. */
export const encodedResponse = <T, E>(schema: Schema.Codec<T, E>, value: T, status = 200) =>
  new Response(JSON.stringify(Schema.encodeSync(schema)(value)), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Returns the operator API error `code` with `data` and `message`, answered with `status`. */
export const errorResponse = <Code extends ApiErrorCode>(
  code: Code,
  data: ApiErrorData<Code>,
  message: string,
  status: number,
) => Response.json({ code, data, message }, { status });

/** What the fake server answers; tests change it between steps. */
export interface ConversationServer {
  status: typeof ConversationStatusView.Type;
  conversations: Map<string, typeof ConversationView.Type>;
  events: Map<string, ReadonlyArray<TurnEvent>>;
  /** Answers a post. The default response is a 404 for an unknown conversation. */
  post: (conversation: string, body: Schema.Json | undefined) => Promise<Response>;
  /** The read marker of `ada`, the signed-in member, per conversation. */
  readonly reads: Map<string, number>;
  /** Lists for a credential without a member, whose rows have no unread or archived state. */
  memberless: boolean;
  /** The computers of `ada`. */
  computers: ReadonlyArray<typeof ComputerView.Type>;
  /** The conversations that `ada` archived. */
  readonly archives: Set<string>;
  readonly requests: Array<string>;
}

/**
 * Makes `server` take the messages of `ada` as the instance does: each queues a turn, and the
 * conversation keeps the place that a message names.
 */
export const takePosts = (server: ConversationServer) => {
  server.post = async (id, body) => {
    const record = server.conversations.get(id);
    if (record === undefined)
      return errorResponse(
        "conversation.not_found",
        { conversation: id },
        `Conversation ${id} was not found.`,
        404,
      );
    const payload = Schema.decodeUnknownSync(MessagePayload)(body);
    const { place: chosen } = payload;
    const place =
      chosen?._tag === "Computer"
        ? ComputerPlace.make({
            ...chosen,
            name:
              server.computers.find((computer) => computer.id === chosen.computer)?.name ??
              ComputerName.make(chosen.computer),
            member: ada.id,
          })
        : (chosen ?? record.conversation.place);
    const count = record.messages.length + 1;
    const posted = postedOf(
      record.conversation.id,
      {
        turn: `t-${count}`,
        member: ada,
        text: String(payload.body),
        minute: count,
        state: queued,
        ...(place._tag === "Computer" && { place }),
      },
      count,
    );
    server.conversations.set(id, {
      ...record,
      conversation: Conversation.make({ ...record.conversation, place }),
      messages: [...record.messages, posted.message],
      turns: [...record.turns, posted.turn],
    });
    return encodedResponse(PostedView, posted);
  };
};

/** The list row of `record` for `ada`, as the server computes it. */
const summaryOf = (
  record: typeof ConversationView.Type,
  through: number | undefined,
  archived: boolean,
): (typeof ConversationsView.Type)["conversations"][number] => {
  const last = record.messages.at(-1);
  const body = last?.body;
  const times = [
    record.conversation.createdAt,
    ...record.messages.map(({ createdAt }) => createdAt),
  ];
  return {
    conversation: record.conversation,
    lastTurn: record.turns.at(-1) ?? null,
    running: record.turns.some(({ state }) => state._tag === "Running"),
    lastMessage: last?.sequence ?? MessageSequence.make(1),
    lastActivity: times.reduce((latest, time) => DateTime.max(latest, time)),
    preview: Schema.is(Schema.String)(body)
      ? body
          .replaceAll(/[*_`#]+/gu, "")
          .replaceAll(/\s+/gu, " ")
          .trim()
      : "",
    unread:
      record.messages.some(
        (message) =>
          message.sequence > (through ?? 0) &&
          !(message.role === "member" && message.author === ada.login),
      ) ||
      (through === undefined && record.turns.some(({ state }) => state._tag === "Failed")),
    archived,
  };
};

const readyStatus: typeof ConversationStatusView.Type = {
  state: "ready",
  reason: null,
  placement: "container",
  tools: "read",
  refusal: null,
};

/** Returns a fake operator API for the conversation group, with `fallback` for other paths. */
export const conversationServer = (
  fallback: (url: URL, init: RequestInit | undefined) => Promise<Response>,
) => {
  const server: ConversationServer = {
    status: readyStatus,
    conversations: new Map(),
    events: new Map(),
    post: (conversation) =>
      Promise.resolve(
        errorResponse(
          "conversation.not_found",
          { conversation },
          `Conversation ${conversation} was not found.`,
          404,
        ),
      ),
    reads: new Map(),
    memberless: false,
    computers: [],
    archives: new Set(),
    requests: [],
  };
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(
      input instanceof Request ? input.url : String(input),
      globalThis.location.href,
    );
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (url.pathname.startsWith("/api/computers")) {
      server.requests.push(`${method} ${url.pathname}`);
      if (method === "GET") return encodedResponse(ComputersView, { computers: server.computers });
      const [, , , id] = url.pathname.split("/");
      if (method === "DELETE") {
        server.computers = server.computers.filter((computer) => computer.id !== id);
        return new Response(null, { status: 204 });
      }
      const { name } = await new Response(init?.body).json();
      const renamed = { ...computerView, name: ComputerName.make(String(name)) };
      server.computers = server.computers.map((computer) =>
        computer.id === id ? renamed : computer,
      );
      return encodedResponse(ComputerView, renamed);
    }
    if (!url.pathname.startsWith("/api/conversations")) return fallback(url, init);
    server.requests.push(`${method} ${url.pathname}${url.search}`);
    if (url.pathname === "/api/conversations/status")
      return encodedResponse(ConversationStatusView, server.status);
    if (url.pathname === "/api/conversations" || url.pathname === "/api/conversations/unread") {
      const summaries = [...server.conversations.values()].map((record) =>
        summaryOf(
          record,
          server.reads.get(record.conversation.id),
          server.archives.has(record.conversation.id),
        ),
      );
      if (url.pathname === "/api/conversations/unread")
        return Response.json({ count: summaries.filter(({ unread }) => unread).length });
      return encodedResponse(ConversationsView, {
        conversations: summaries
          .sort(
            (left, right) =>
              DateTime.toEpochMillis(right.lastActivity) -
              DateTime.toEpochMillis(left.lastActivity),
          )
          .map((row) => (server.memberless ? { ...row, unread: null, archived: null } : row)),
      });
    }
    const [, , , id, part] = url.pathname.split("/");
    const record = id === undefined ? undefined : server.conversations.get(id);
    if (id === undefined || record === undefined)
      return errorResponse(
        "conversation.not_found",
        { conversation: String(id) },
        `Conversation ${id} was not found.`,
        404,
      );
    if (part === "events") {
      const after = Number(url.searchParams.get("after") ?? "0");
      const events = (server.events.get(id) ?? []).filter(({ sequence }) => sequence > after);
      const page = events.slice(0, EVENTS_PAGE);
      return encodedResponse(ConversationEventsView, {
        events: page,
        next: page.at(-1)?.sequence ?? (after === 0 ? 0 : EventSequence.make(after)),
      });
    }
    if (part === "read" && method === "POST") {
      const { through } = await new Response(init?.body).json();
      const last = record.messages.at(-1)?.sequence ?? 1;
      const marked = Math.max(server.reads.get(id) ?? 0, Math.min(Number(through), last));
      server.reads.set(id, marked);
      return encodedResponse(ReadMarkerView, {
        conversation: record.conversation.id,
        through: MessageSequence.make(marked),
        readAt: DateTime.nowUnsafe(),
      });
    }
    if (part === "archive" && method === "DELETE") {
      server.archives.delete(id);
      return new Response(null, { status: 204 });
    }
    if (part === "archive" && method === "POST") {
      const through = record.messages.at(-1)?.sequence ?? MessageSequence.make(1);
      server.archives.add(id);
      server.reads.set(id, through);
      return encodedResponse(ConversationArchiveView, {
        conversation: record.conversation.id,
        through,
        at: DateTime.nowUnsafe(),
      });
    }
    if (part === "messages" && method === "POST")
      return server.post(
        id,
        init?.body === undefined || init.body === null
          ? undefined
          : await new Response(init.body).json(),
      );
    if (part === "turns" && method === "POST") {
      const [, , , , , turn, action] = url.pathname.split("/");
      const change =
        action === "move" ? { state: queued, place: instancePlace } : { state: canceledBy(2, ada) };
      const turns = record.turns.map((entry) =>
        entry.id === turn ? { ...entry, ...change } : entry,
      );
      server.conversations.set(id, { ...record, turns });
      const updated = turns.find((entry) => entry.id === turn);
      return encodedResponse(Schema.UndefinedOr(TurnView), updated);
    }
    return encodedResponse(ConversationView, record);
  };
  return { server, fetch };
};
