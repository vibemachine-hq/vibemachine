ALTER TABLE `memories` ADD `reviewed_at` text;--> statement-breakpoint
UPDATE `memories` SET `reviewed_at` = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE `kind` = 'fact';
