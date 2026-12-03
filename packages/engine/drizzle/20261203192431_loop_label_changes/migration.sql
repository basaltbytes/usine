CREATE TABLE `usine_loop_label_changes` (
	`change_id` integer PRIMARY KEY AUTOINCREMENT,
	`run_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`loop_name` text NOT NULL,
	`repository` text NOT NULL,
	`item_key` text NOT NULL,
	`moment` text NOT NULL,
	`changed_at` text NOT NULL,
	`added_json` text NOT NULL,
	`removed_json` text NOT NULL,
	`failure` text,
	CONSTRAINT "usine_loop_label_changes_added_json_valid" CHECK(json_valid("added_json")),
	CONSTRAINT "usine_loop_label_changes_removed_json_valid" CHECK(json_valid("removed_json"))
);
--> statement-breakpoint
CREATE INDEX `usine_loop_label_changes_item` ON `usine_loop_label_changes` (`item_key`,`changed_at`);--> statement-breakpoint
CREATE INDEX `usine_loop_label_changes_attempt` ON `usine_loop_label_changes` (`attempt_id`);