import type { ComputerView } from "@usine/api/computer";
import { agentView, computerAvailability } from "@usine/api/computer/agents";
import type { ComputerEntry } from "./computers.ts";

/** The API view of a member's computer. */
export const computerView = ({
  computer: { id, name, lastSeen, harnesses },
  connected,
}: ComputerEntry): typeof ComputerView.Type => ({
  id,
  name,
  connected,
  lastSeen,
  ...computerAvailability(connected, harnesses),
  harnesses: harnesses.map(agentView),
});
