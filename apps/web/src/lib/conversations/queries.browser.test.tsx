// @module-tag timing
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { ConversationId } from "@usine/core/conversation";
import { ChangeNotice } from "@usine/api/changes";
import { afterEach, expect, it, vi } from "vitest";
import { connectChanges, invalidateChanges } from "~/lib/changes";
import {
  conversationEventsQuery,
  conversationQuery,
  conversationsQuery,
  conversationStatusQuery,
  unreadConversationsQuery,
} from "~/lib/conversations/queries";
import {
  ada,
  answered,
  conversationId,
  conversationOf,
  conversationServer,
  turnEvents,
} from "~/lib/conversations/fixture";
import { overviewQuery } from "~/lib/overview";
import { taskOverview } from "~/lib/tasks/fixture";
import { overviewViewAnswer } from "~/lib/testing/views";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
});

it("keeps a connected inbox idle and reads only new events after a conversation change", async () => {
  const overviewReads: Array<string> = [];
  const fake = conversationServer(async (url) => {
    overviewReads.push(url.pathname);
    return Response.json(overviewViewAnswer(taskOverview(), url.pathname) ?? null);
  });
  globalThis.fetch = fake.fetch;
  const other = ConversationId.make("c-2");
  const record = conversationOf([
    { turn: "t-1", member: ada, text: "Hello", minute: 1, state: answered(1), answer: "Hi." },
  ]);
  fake.server.conversations.set(conversationId, record);
  fake.server.conversations.set(other, {
    ...record,
    conversation: { ...record.conversation, id: other },
  });
  fake.server.events.set(conversationId, turnEvents("t-1", 1, false));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ignore = () => undefined;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const disconnect = connectChanges(client, {
    connect(on) {
      on.state("connected");
      return ignore;
    },
  });
  const observed = [
    new QueryObserver(client, conversationStatusQuery()).subscribe(ignore),
    new QueryObserver(client, unreadConversationsQuery()).subscribe(ignore),
    new QueryObserver(client, conversationQuery(conversationId)).subscribe(ignore),
    new QueryObserver(client, conversationEventsQuery(client, conversationId)).subscribe(ignore),
    new QueryObserver(client, conversationsQuery()).subscribe(ignore),
    new QueryObserver(client, conversationQuery(other)).subscribe(ignore),
    new QueryObserver(client, overviewQuery()).subscribe(ignore),
  ];
  try {
    await expect.poll(() => client.isFetching()).toBe(0);
    expect(
      client.getQueryData(conversationEventsQuery(client, conversationId).queryKey),
    ).toHaveLength(2);
    fake.server.requests.length = 0;
    overviewReads.length = 0;
    await vi.advanceTimersByTimeAsync(300_000);
    await invalidateChanges(
      client,
      ChangeNotice.make({
        revision: 1,
        reset: false,
        changes: [{ kind: "project", id: "factory" }],
      }),
    );
    expect(fake.server.requests).toEqual([]);
    fake.server.events.set(conversationId, turnEvents("t-1", 1, true));
    await invalidateChanges(
      client,
      ChangeNotice.make({
        revision: 2,
        reset: false,
        changes: [{ kind: "conversation", id: conversationId }],
      }),
    );
    await expect.poll(() => client.isFetching()).toBe(0);
    expect([...fake.server.requests].sort()).toEqual(
      [
        "GET /api/conversations",
        "GET /api/conversations/unread",
        `GET /api/conversations/${conversationId}`,
        `GET /api/conversations/${conversationId}/events?after=2`,
      ].sort(),
    );
    expect(overviewReads).toEqual([]);
    expect(
      client.getQueryData(conversationEventsQuery(client, conversationId).queryKey),
    ).toHaveLength(4);
  } finally {
    disconnect();
    for (const unsubscribe of observed) unsubscribe();
    client.clear();
  }
});
