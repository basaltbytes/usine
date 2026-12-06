CREATE TABLE `usine_pull_request_merges` (
	`merge_id` integer PRIMARY KEY AUTOINCREMENT,
	`repository` text NOT NULL,
	`item_key` text NOT NULL,
	`pull_request` integer NOT NULL,
	`head` text NOT NULL,
	`commit` text NOT NULL,
	`method` text NOT NULL,
	`merged_by` text NOT NULL,
	`merged_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `usine_pull_request_merges_item` ON `usine_pull_request_merges` (`item_key`,`merged_at`);