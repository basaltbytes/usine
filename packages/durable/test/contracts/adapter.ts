import { Effect, type Layer, type Scope } from "effect";

import { StoredRequest } from "../../src/attempt-runtime.ts";
import { AttemptJournal } from "../../src/coordinator/journal.ts";
import { attemptRequest } from "../support.ts";

export interface JournalFixture {
  /** Opens the same journal in a fresh scope, preserving committed records. */
  readonly open: Layer.Layer<AttemptJournal>;
}

/** A fixture whose storage can fail a write in the middle of a transaction. */
export interface FailingJournalFixture extends JournalFixture {
  /** Makes every outbox insert fail until the returned effect runs. */
  readonly rejectOutboxInsert: Effect.Effect<Effect.Effect<void>>;
  /** Makes every insert of a queued operator input fail. */
  readonly rejectInputInsert: Effect.Effect<void>;
}

export interface JournalAdapter<Fixture extends JournalFixture = JournalFixture> {
  readonly name: string;
  /** Allocates isolated storage and removes it after the test. */
  readonly fixture: Effect.Effect<Fixture, never, Scope.Scope>;
}

export const storedRequest = (attemptId: string, cwd = "/workspace/usine") => {
  const { spec, worker } = attemptRequest(attemptId);
  return StoredRequest.make({ spec, worker, cwd });
};

/** Runs `work` with the fixture's journal open. */
export const using = <A, E>(fixture: JournalFixture, work: Effect.Effect<A, E, AttemptJournal>) =>
  work.pipe(Effect.provide(fixture.open));

export const journal = Effect.service(AttemptJournal);
