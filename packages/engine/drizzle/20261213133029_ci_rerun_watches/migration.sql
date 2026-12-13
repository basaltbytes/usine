CREATE TABLE `usine_ci_rerun_watches` (
	`run_id` text PRIMARY KEY,
	`attempt_id` text NOT NULL,
	`deadline` integer NOT NULL,
	CONSTRAINT `fk_usine_ci_rerun_watches_run_id_usine_runs_run_id_fk` FOREIGN KEY (`run_id`) REFERENCES `usine_runs`(`run_id`)
);
--> statement-breakpoint
CREATE INDEX `usine_ci_rerun_watches_deadline` ON `usine_ci_rerun_watches` (`deadline`);