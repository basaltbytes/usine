import { useRouter } from "@tanstack/react-router";
import type { ConversationId } from "@usine/core/conversation";
import { toast } from "~/components/ui/toast";
import { linkCopied, linkNotCopied } from "~/lib/conversations/strings";

/**
 * Returns a function that copies the address that opens a conversation, and shows in a toast
 * whether the browser allowed it.
 */
export const useCopyConversationLink = () => {
  const router = useRouter();
  return async (conversation: ConversationId) => {
    const { href } = router.buildLocation({ to: "/", search: { conversation } });
    try {
      await navigator.clipboard.writeText(new URL(href, globalThis.location.origin).href);
      toast.add({ type: "success", title: linkCopied });
    } catch {
      toast.add({ type: "error", title: linkNotCopied });
    }
  };
};
