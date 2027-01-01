import { useQuery } from "@tanstack/react-query";
import type { ModelCatalog } from "@usine/core/agent/model-catalog";
import { useMember } from "~/hooks/use-conversation-access";
import { modelCatalogQuery, useModelCatalog } from "~/lib/configuration/model-catalog";
import { type Computer, instanceDetail, type PlaceDetail } from "~/lib/conversations/computers";
import { computersQuery, conversationStatusQuery } from "~/lib/conversations/queries";

export interface Places {
  /** The state of the instance's supervisor, or `undefined` while it loads. */
  readonly status: "ready" | "setup-required" | undefined;
  /** Whether the reads ended, so that a new conversation knows where it can run and how. */
  readonly loaded: boolean;
  readonly instance: PlaceDetail;
  /** The member's computers, none for a credential without a member. */
  readonly computers: ReadonlyArray<Computer>;
  /** The catalog that gives the default effort of a computer's model. */
  readonly catalog: ModelCatalog;
  /** Whether a message can run somewhere now: on the instance, or on a connected computer. */
  readonly available: boolean;
}

/** Returns where the signed-in member's supervisor turns can run. */
export const usePlaces = (): Places => {
  const member = useMember();
  const status = useQuery(conversationStatusQuery());
  const own = useQuery({ ...computersQuery(), enabled: member !== undefined });
  const catalog = useModelCatalog();
  const { isLoading } = useQuery(modelCatalogQuery());
  const instance = instanceDetail(status.data);
  const computers = own.data?.computers ?? [];
  return {
    status: status.data?.state,
    loaded: status.data !== undefined && !own.isLoading && !isLoading,
    instance,
    computers,
    catalog,
    available: instance.available || computers.some(({ available }) => available),
  };
};
