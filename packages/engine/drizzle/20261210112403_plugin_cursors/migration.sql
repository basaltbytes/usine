UPDATE `usine_cursors` SET `cursor_key` = 'plugin:github:poll:' || substr(`cursor_key`, 13) WHERE `cursor_key` LIKE 'github-poll:%';--> statement-breakpoint
UPDATE `usine_cursors` SET `cursor_key` = 'plugin:github:deliveries:' || substr(`cursor_key`, 19) WHERE `cursor_key` LIKE 'github-deliveries:%';
