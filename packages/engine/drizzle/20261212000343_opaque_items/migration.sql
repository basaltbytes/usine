CREATE TABLE `usine_run_issues` (
	`repository` text NOT NULL COLLATE NOCASE,
	`issue_number` integer NOT NULL,
	`run_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`item_key` text NOT NULL,
	`created_at` text NOT NULL,
	CONSTRAINT `usine_run_issues_pk` PRIMARY KEY(`repository`, `issue_number`)
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_usine_item_projections` (
	`item_key` text PRIMARY KEY,
	`repository` text,
	`source` text NOT NULL,
	`stream` text NOT NULL,
	`settled_at` text,
	`ordinal` integer NOT NULL,
	`content_hash` text NOT NULL,
	`payload_json` text NOT NULL,
	`gone_at` text,
	CONSTRAINT "usine_item_projections_payload_json_valid" CHECK(json_valid("payload_json"))
);
--> statement-breakpoint
INSERT INTO `__new_usine_item_projections`
 SELECT item_key, repository, 'github', source,
 CASE WHEN json_extract(payload_json, '$.state') <> 'OPEN' THEN coalesce(
 json_extract(payload_json, '$.mergedAt'), json_extract(payload_json, '$.closedAt'),
 json_extract(payload_json, '$.updatedAt')) END,
 item_number, content_hash, payload_json, gone_at FROM usine_item_projections;--> statement-breakpoint
DROP TABLE `usine_item_projections`;--> statement-breakpoint
ALTER TABLE `__new_usine_item_projections` RENAME TO `usine_item_projections`;--> statement-breakpoint
CREATE TABLE `__new_usine_item_cycle_budgets` (
	`item_key` text PRIMARY KEY,
	`source` text NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL,
	`ask_json` text,
	`reset_pending` integer DEFAULT false NOT NULL,
	`reset_ci_seen` integer DEFAULT false NOT NULL,
	CONSTRAINT "usine_item_cycle_generation" CHECK("generation" >= 0),
	CONSTRAINT "usine_item_cycle_ask_json" CHECK("ask_json" is null or json_valid("ask_json"))
);--> statement-breakpoint
INSERT INTO `__new_usine_item_cycle_budgets`
 SELECT item_key, 'github', generation, ask_json, reset_pending, reset_ci_seen FROM usine_item_cycle_budgets;--> statement-breakpoint
DROP TABLE usine_item_cycle_budgets;--> statement-breakpoint
ALTER TABLE __new_usine_item_cycle_budgets RENAME TO usine_item_cycle_budgets;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `usine_item_projection_repository` ON `usine_item_projections` (`repository`,`ordinal`);--> statement-breakpoint
CREATE INDEX `usine_run_issues_run` ON `usine_run_issues` (`run_id`);--> statement-breakpoint
UPDATE usine_trigger_events SET item_key = json_array('schedule', lower(json_extract(item_key, '$[1]')))
 WHERE CASE WHEN json_valid(item_key) THEN json_array_length(item_key) = 2 AND json_extract(item_key, '$[0]') = 'github' ELSE 0 END;--> statement-breakpoint
UPDATE usine_loop_items SET item_key = json_array('schedule', lower(json_extract(item_key, '$[1]')))
 WHERE CASE WHEN json_valid(item_key) THEN json_array_length(item_key) = 2 AND json_extract(item_key, '$[0]') = 'github' ELSE 0 END;--> statement-breakpoint
CREATE TRIGGER `usine_projection_cycle_budgets_insert` AFTER INSERT ON `usine_item_cycle_budgets` BEGIN
 UPDATE `usine_projection_revision` SET `revision` = `revision` + 1 WHERE `singleton` = 1;
END;--> statement-breakpoint
CREATE TRIGGER `usine_projection_cycle_budgets_update` AFTER UPDATE ON `usine_item_cycle_budgets` BEGIN
 UPDATE `usine_projection_revision` SET `revision` = `revision` + 1 WHERE `singleton` = 1;
END;--> statement-breakpoint
CREATE TRIGGER `usine_projection_cycle_budgets_delete` AFTER DELETE ON `usine_item_cycle_budgets` BEGIN
 UPDATE `usine_projection_revision` SET `revision` = `revision` + 1 WHERE `singleton` = 1;
END;--> statement-breakpoint
CREATE TRIGGER `usine_projection_items_insert` AFTER INSERT ON `usine_item_projections` BEGIN
	UPDATE `usine_projection_revision` SET `revision` = `revision` + 1 WHERE `singleton` = 1;
END;--> statement-breakpoint
CREATE TRIGGER `usine_projection_items_update` AFTER UPDATE ON `usine_item_projections` BEGIN
	UPDATE `usine_projection_revision` SET `revision` = `revision` + 1 WHERE `singleton` = 1;
END;--> statement-breakpoint
CREATE TRIGGER `usine_projection_items_delete` AFTER DELETE ON `usine_item_projections` BEGIN
	UPDATE `usine_projection_revision` SET `revision` = `revision` + 1 WHERE `singleton` = 1;
END;
