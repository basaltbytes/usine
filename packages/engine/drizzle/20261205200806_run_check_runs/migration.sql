CREATE TABLE `usine_run_check_runs` (
	`run_id` text PRIMARY KEY,
	`repository` text NOT NULL,
	`head` text NOT NULL,
	`name` text NOT NULL,
	`check_run_id` integer NOT NULL,
	`state` text NOT NULL,
	`posted_at` text NOT NULL,
	CONSTRAINT `fk_usine_run_check_runs_run_id_usine_runs_run_id_fk` FOREIGN KEY (`run_id`) REFERENCES `usine_runs`(`run_id`)
);
--> statement-breakpoint
ALTER TABLE `usine_trigger_events` ADD `check_name` text;--> statement-breakpoint
CREATE INDEX `usine_run_check_runs_state` ON `usine_run_check_runs` (`state`);