import { GitHubUserId } from "@usine/core/access";
import { ComputerId, ComputerName, HarnessReport } from "@usine/core/computer";
import { jsonKey } from "@usine/core/json-key";
import { type Brand, Context, type DateTime, type Effect, Option, Schema } from "effect";

/** A member's computer as the instance last heard from it. */
export class Computer extends Schema.Class<
  Computer,
  Brand.Brand<"@usine/orchestrator/computers/store/Computer">
>("@usine/orchestrator/Computer")({
  /** The member whose computer it is. `id` identifies it only together with them. */
  member: GitHubUserId,
  id: ComputerId,
  name: ComputerName,
  lastSeen: Schema.DateTimeUtc,
  harnesses: Schema.Array(HarnessReport),
}) {}

/** What the instance hears from a computer. */
export interface Sighting extends Pick<Computer, "member" | "id" | "harnesses"> {
  /** The name of a computer that isn't stored yet. */
  readonly name: ComputerName;
  readonly at: DateTime.Utc;
}

/** The key of a member's computer, whose ID identifies it only together with the member. */
export const computerKey = (member: GitHubUserId, id: ComputerId) => jsonKey([member, id]);

/** The computer store couldn't read or write. */
export class ComputerStoreError extends Schema.TaggedError<
  ComputerStoreError,
  Brand.Brand<"@usine/orchestrator/computers/store/ComputerStoreError">
>("@usine/orchestrator/ComputerStoreError")("ComputerStoreError", {
  operation: Schema.NonEmptyString,
  cause: Schema.Defect(),
}) {}

/** Stores members' computers. Every write is atomic. */
export class ComputerStore extends Context.Service<
  ComputerStore,
  {
    /** The computers of `member`, by name. */
    readonly list: (
      member: GitHubUserId,
    ) => Effect.Effect<ReadonlyArray<Computer>, ComputerStoreError>;
    readonly get: (
      member: GitHubUserId,
      id: ComputerId,
    ) => Effect.Effect<Option.Option<Computer>, ComputerStoreError>;
    /** Stores what a computer said, and returns it. A stored computer keeps its name. */
    readonly see: (sighting: Sighting) => Effect.Effect<Computer, ComputerStoreError>;
    /** Renames a stored computer, or returns `None` when the member has none with this ID. */
    readonly rename: (
      member: GitHubUserId,
      id: ComputerId,
      name: ComputerName,
    ) => Effect.Effect<Option.Option<Computer>, ComputerStoreError>;
    /** Removes a computer, and remembers its ID. Returns whether the member had it. */
    readonly remove: (
      member: GitHubUserId,
      id: ComputerId,
    ) => Effect.Effect<boolean, ComputerStoreError>;
    /** Whether the member removed a computer with this ID, which never comes back. */
    readonly isRemoved: (
      member: GitHubUserId,
      id: ComputerId,
    ) => Effect.Effect<boolean, ComputerStoreError>;
  }
>()("@usine/orchestrator/computers/store/ComputerStore") {}

/** Returns the computer after `sighting`, which keeps the name of the `stored` one. */
export const seen = ({ at, name, ...sighting }: Sighting, stored: Option.Option<Computer>) =>
  Computer.make({
    ...sighting,
    name: Option.getOrElse(
      Option.map(stored, (computer) => computer.name),
      () => name,
    ),
    lastSeen: at,
  });

/** The order of a member's computers: by name, then by ID. */
export const byName = (left: Computer, right: Computer) =>
  left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
