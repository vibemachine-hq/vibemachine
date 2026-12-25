ALTER TABLE `memories` ADD `superseded_at` text;--> statement-breakpoint
UPDATE `memories` SET `superseded_at` = max(`created_at`, coalesce((SELECT `m`.`created_at` FROM `memories` `m` WHERE `m`.`id` = `memories`.`superseded_by`), `created_at`)) WHERE `superseded_by` IS NOT NULL;
