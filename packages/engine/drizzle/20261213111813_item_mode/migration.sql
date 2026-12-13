ALTER TABLE `usine_trigger_events` ADD `item_mode` text;
--> statement-breakpoint
UPDATE `usine_trigger_events` SET `item_mode` = 'exclusive' WHERE `cycle_limit` IS NOT NULL;
