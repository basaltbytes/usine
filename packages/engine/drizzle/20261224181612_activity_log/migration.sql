CREATE TABLE `usine_activity` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT,
	`type` text NOT NULL,
	`category` text NOT NULL,
	`failed` integer NOT NULL,
	`at` text NOT NULL,
	`repository` text,
	`item_key` text,
	`run_id` text,
	`loop_name` text,
	`actor_json` text,
	`details_json` text NOT NULL,
	`once_key` text CONSTRAINT `usine_activity_once_key` UNIQUE,
	CONSTRAINT "usine_activity_details_json_valid" CHECK(json_valid("details_json"))
);
--> statement-breakpoint
ALTER TABLE `usine_board_moves` ADD `moved_by` text;--> statement-breakpoint
ALTER TABLE `usine_board_moves` ADD `writer_json` text CONSTRAINT "usine_board_moves_writer_json_valid" CHECK(json_valid("writer_json"));--> statement-breakpoint
ALTER TABLE `usine_board_moves` ADD `answer_json` text CONSTRAINT "usine_board_moves_answer_json_valid" CHECK(json_valid("answer_json"));--> statement-breakpoint
ALTER TABLE `usine_board_moves` ADD `seen_json` text CONSTRAINT "usine_board_moves_seen_json_valid" CHECK(json_valid("seen_json"));--> statement-breakpoint
UPDATE `usine_board_moves` SET `answer_json` = json_object('accepted', json('true'), 'at', `moved_at`);--> statement-breakpoint
CREATE INDEX `usine_activity_repository` ON `usine_activity` (lower("repository"),`sequence`);--> statement-breakpoint
CREATE INDEX `usine_activity_category` ON `usine_activity` (`category`,`sequence`);--> statement-breakpoint
CREATE INDEX `usine_activity_item` ON `usine_activity` (`item_key`,`sequence`);--> statement-breakpoint
CREATE INDEX `usine_activity_run` ON `usine_activity` (`run_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `usine_activity_at` ON `usine_activity` (`at`);--> statement-breakpoint
INSERT INTO `usine_activity` (`type`, `category`, `failed`, `at`, `repository`, `item_key`, `run_id`, `loop_name`, `actor_json`, `details_json`, `once_key`)
SELECT `type`, `category`, `failed`, `at`, `repository`, `item_key`, `run_id`, `loop_name`, `actor_json`, `details_json`, `once_key`
FROM (
	SELECT
		0 AS `step`,
		'run.opened' AS `type`,
		'runs' AS `category`,
		0 AS `failed`,
		`run`.`opened_at` AS `at`,
		`run`.`repository`,
		`trigger`.`item_key`,
		`run`.`run_id`,
		`run`.`loop_name`,
		CASE
			WHEN `again`.`event_id` IS NULL THEN json_object('kind', 'usine', 'name', 'usine')
			WHEN `again`.`requested_by` IS NOT NULL THEN json_object('kind', 'member', 'name', `again`.`requested_by`)
		END AS `actor_json`,
		json_object('approval', json(CASE `trigger`.`approval` WHEN 'required' THEN 'true' ELSE 'false' END)) AS `details_json`,
		NULL AS `once_key`
	FROM `usine_runs` AS `run`
	INNER JOIN `usine_trigger_events` AS `trigger` ON `trigger`.`event_id` = `run`.`event_id`
	LEFT JOIN `usine_run_again_events` AS `again` ON `again`.`event_id` = `run`.`event_id`
	UNION ALL
	SELECT
		1, 'run.approved', 'runs', 0, `approval_event`.`received_at`,
		`run`.`repository`, `trigger`.`item_key`, `run`.`run_id`, `run`.`loop_name`,
		CASE WHEN `approval`.`approver` IS NOT NULL THEN json_object('kind', 'member', 'name', `approval`.`approver`) END,
		'{}',
		NULL
	FROM `usine_approvals` AS `approval`
	INNER JOIN `usine_events` AS `approval_event` ON `approval_event`.`event_id` = `approval`.`event_id`
	INNER JOIN `usine_runs` AS `run` ON `run`.`run_id` = `approval`.`run_id`
	INNER JOIN `usine_trigger_events` AS `trigger` ON `trigger`.`event_id` = `run`.`event_id`
	UNION ALL
	SELECT
		2, 'attempt.started', 'runs', 0, `attempt`.`started_at`,
		`run`.`repository`, `trigger`.`item_key`, `run`.`run_id`, `run`.`loop_name`,
		json_object('kind', 'agent', 'name', `attempt`.`agent`),
		json_object('number', `attempt`.`attempt_number`, 'worker', `attempt`.`worker_name`, 'harness', json_extract(`attempt`.`brain_json`, '$.harness')),
		NULL
	FROM `usine_attempts` AS `attempt`
	INNER JOIN `usine_runs` AS `run` ON `run`.`run_id` = `attempt`.`run_id`
	INNER JOIN `usine_trigger_events` AS `trigger` ON `trigger`.`event_id` = `run`.`event_id`
	UNION ALL
	SELECT
		3, 'item.moved', 'labels', 0, `move`.`moved_at`,
		`move`.`repository`, `move`.`item_key`, NULL, NULL,
		NULL,
		json_object('fromLane', `move`.`from_lane`, 'toLane', `move`.`to_lane`),
		NULL
	FROM `usine_board_moves` AS `move`
	UNION ALL
	SELECT
		4, 'item.merged', 'items', 0, `merge`.`merged_at`,
		`merge`.`repository`, `merge`.`item_key`, NULL, NULL,
		json_object('kind', 'member', 'name', `merge`.`merged_by`),
		'{}',
		'merged:' || `merge`.`item_key`
	FROM (
		SELECT `repository`, `item_key`, `merged_by`, min(`merged_at`) AS `merged_at`
		FROM `usine_pull_request_merges`
		GROUP BY `item_key`
	) AS `merge`
	UNION ALL
	SELECT
		5, 'run.closed', 'runs', json_extract(`run`.`state_json`, '$._tag') = 'Failed', `run`.`closed_at`,
		`run`.`repository`, `trigger`.`item_key`, `run`.`run_id`, `run`.`loop_name`,
		CASE
			WHEN json_extract(`run`.`state_json`, '$.reason._tag') = 'OperatorCanceled' THEN
				CASE WHEN json_extract(`run`.`state_json`, '$.reason.by') IS NOT NULL
					THEN json_object('kind', 'member', 'name', json_extract(`run`.`state_json`, '$.reason.by')) END
			WHEN json_extract(`run`.`state_json`, '$._tag') = 'Canceled' THEN json_object('kind', 'usine', 'name', 'usine')
			WHEN json_extract(`run`.`state_json`, '$._tag') = 'Succeeded' AND `last`.`attempt_id` = `run`.`resolved_failure_attempt_id` THEN
				CASE WHEN json_extract(`last`.`failure_resolution_json`, '$.operator') IS NOT NULL
					THEN json_object('kind', 'member', 'name', json_extract(`last`.`failure_resolution_json`, '$.operator')) END
			ELSE json_object('kind', 'agent', 'name', coalesce(`last`.`agent`, json_extract(`run`.`agent_json`, '$.name')))
		END,
		json_object(
			'state', json_extract(`run`.`state_json`, '$._tag'),
			'outcome', (SELECT json_extract(`step`.`result`, '$.outcome') FROM `usine_steps` AS `step` WHERE `step`.`run_id` = `run`.`run_id` LIMIT 1),
			'failure', CASE json_extract(`run`.`state_json`, '$._tag') WHEN 'Failed' THEN json_extract(`last`.`outcome_json`, '$.failure._tag') END,
			'fixRun', json_extract(`run`.`state_json`, '$.fixRunId')
		),
		NULL
	FROM `usine_runs` AS `run`
	INNER JOIN `usine_trigger_events` AS `trigger` ON `trigger`.`event_id` = `run`.`event_id`
	LEFT JOIN `usine_attempts` AS `last` ON `last`.`run_id` = `run`.`run_id`
		AND `last`.`attempt_number` = (SELECT max(`attempt_number`) FROM `usine_attempts` WHERE `run_id` = `run`.`run_id`)
	WHERE json_extract(`run`.`state_json`, '$._tag') IN ('Succeeded', 'HandedOff', 'Failed', 'Canceled')
		AND `run`.`closed_at` IS NOT NULL
)
WHERE `at` >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-90 days')
ORDER BY `at`, `step`;
