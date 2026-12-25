import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type ConversationId, defaultFormat, type TurnId } from "@usine/core/conversation";
import { instancePlace } from "@usine/core/computer";
import { conversationApi } from "~/lib/api";
import type { PlaceChoice, TurnAction } from "~/lib/conversations/computers";
import { conversationKey, conversationsQuery } from "~/lib/conversations/queries";
import type { TurnEntry } from "~/lib/conversations/timeline";

/** Returns where `turn` ran, for a message that runs there again. */
const samePlace = ({ place }: TurnEntry["turn"]): PlaceChoice =>
  place._tag === "Computer"
    ? { _tag: "Computer", computer: place.computer, brain: place.brain }
    : instancePlace;

/**
 * Returns what the member can do about the turns of the conversation `id`. **Try again** posts the
 * turn's message again where it ran. **Run on the instance** moves a waiting turn there, and posts
 * the message of a failed one again there.
 */
export const useTurnActions = (id: ConversationId) => {
  const queryClient = useQueryClient();
  const onSettled = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: conversationKey(id) }),
      queryClient.invalidateQueries({ queryKey: conversationsQuery().queryKey }),
    ]);
  const cancel = useMutation({
    mutationFn: (turn: TurnId) =>
      conversationApi((client) => client.cancelTurn({ params: { conversation: id, turn } })),
    onSettled,
  });
  const run = useMutation({
    mutationFn: async ({ entry, action }: { entry: TurnEntry; action: TurnAction }) => {
      const { turn, message } = entry;
      if (turn.state._tag === "Waiting") {
        await conversationApi((client) =>
          client.moveTurnToInstance({ params: { conversation: id, turn: turn.id } }),
        );
        return;
      }
      if (message === undefined) return;
      await conversationApi((client) =>
        client.postMessage({
          params: { conversation: id },
          payload: {
            body: message.body,
            format: message.format,
            reply: { format: defaultFormat },
            place: action === "tryAgain" ? samePlace(turn) : instancePlace,
          },
        }),
      );
    },
    onSettled,
  });
  return { cancel, run };
};
