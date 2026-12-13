CREATE TABLE `usine_factory_events` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT,
	`kind` text NOT NULL,
	`subject_key` text NOT NULL,
	`depth` integer NOT NULL,
	`baseline` integer DEFAULT false NOT NULL,
	`payload_json` text NOT NULL,
	`recorded_at` text NOT NULL,
	CONSTRAINT "factory_event_depth" CHECK("depth" >= 1),
	CONSTRAINT "factory_event_kind" CHECK("kind" in ('run.closed','need.opened','need.closed')),
	CONSTRAINT "factory_event_baseline" CHECK("baseline" in (0,1)),
	CONSTRAINT "factory_event_payload" CHECK(json_valid("payload_json"))
);
--> statement-breakpoint
ALTER TABLE `usine_trigger_events` ADD `factory_depth` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `usine_trigger_events` ADD `subject_json` text;--> statement-breakpoint
CREATE UNIQUE INDEX `usine_factory_events_subject` ON `usine_factory_events` (`kind`,`subject_key`);