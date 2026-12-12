CREATE TABLE `usine_effect_applications` (
	`application_id` integer PRIMARY KEY AUTOINCREMENT,
	`application_key` text NOT NULL,
	`run_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`moment` text NOT NULL,
	`outcome` text,
	`loop_name` text NOT NULL,
	`effect` text NOT NULL,
	`origin` text NOT NULL,
	`target_key` text,
	`target_json` text,
	`context_json` text,
	`repository` text NOT NULL,
	`args_json` text NOT NULL,
	`state` text NOT NULL,
	`deferred` integer DEFAULT false NOT NULL,
	`idempotent` integer DEFAULT true NOT NULL,
	`failure` text,
	`started_at` text NOT NULL,
	`ended_at` text,
	`result_json` text,
	`reverts` integer,
	CONSTRAINT `fk_usine_effect_applications_reverts_usine_effect_applications_application_id_fk` FOREIGN KEY (`reverts`) REFERENCES `usine_effect_applications`(`application_id`),
	CONSTRAINT "usine_effect_applications_args_valid" CHECK(json_valid("args_json")),
	CONSTRAINT "usine_effect_applications_result_valid" CHECK("result_json" is null or json_valid("result_json"))
);
--> statement-breakpoint
CREATE TABLE `usine_effect_moments` (
	`moment_id` integer PRIMARY KEY AUTOINCREMENT,
	`run_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`moment` text NOT NULL,
	`outcome` text,
	`recorded_at` text NOT NULL,
	`expanded_at` text
);
--> statement-breakpoint
DROP INDEX `usine_loop_label_changes_item`;--> statement-breakpoint
DROP INDEX `usine_loop_label_changes_attempt`;--> statement-breakpoint
CREATE INDEX `usine_effect_applications_target` ON `usine_effect_applications` (`target_key`,`started_at`);--> statement-breakpoint
CREATE INDEX `usine_effect_applications_attempt` ON `usine_effect_applications` (`attempt_id`);--> statement-breakpoint
CREATE INDEX `usine_effect_applications_key` ON `usine_effect_applications` (`application_key`);--> statement-breakpoint
CREATE INDEX `usine_effect_applications_state` ON `usine_effect_applications` (`state`,`application_id`);--> statement-breakpoint
CREATE INDEX `usine_effect_moments_due` ON `usine_effect_moments` (`expanded_at`,`moment_id`);--> statement-breakpoint
INSERT INTO usine_effect_applications (application_key,run_id,attempt_id,loop_name,effect,moment,origin,target_key,repository,args_json,state,failure,started_at,ended_at)
SELECT 'legacy:' || change_id,run_id,attempt_id,loop_name,'github.labels',moment,'driver',item_key,repository,
 json_object('add',json(added_json),'remove',json(removed_json)),
 CASE WHEN failure IS NULL THEN 'applied' ELSE 'failed' END,failure,changed_at,changed_at
FROM usine_loop_label_changes ORDER BY change_id;
--> statement-breakpoint
DROP TABLE `usine_loop_label_changes`;
--> statement-breakpoint
CREATE TRIGGER `usine_projection_effect_insert` AFTER INSERT ON `usine_effect_applications` BEGIN
  UPDATE `usine_projection_revision` SET `revision` = `revision` + 1 WHERE `singleton` = 1;
END;

--> statement-breakpoint
CREATE TRIGGER `usine_projection_effect_update` AFTER UPDATE ON `usine_effect_applications` BEGIN
  UPDATE `usine_projection_revision` SET `revision` = `revision` + 1 WHERE `singleton` = 1;
END;
