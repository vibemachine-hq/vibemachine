ALTER TABLE `owner` ADD `first_run_id` text;--> statement-breakpoint
ALTER TABLE `owner` ADD `first_run_at` text;--> statement-breakpoint
UPDATE `owner` SET `first_run_id` = (SELECT `id` FROM `runs` WHERE `status` = 'succeeded' AND `ended_at` IS NOT NULL ORDER BY `ended_at` LIMIT 1), `first_run_at` = (SELECT `ended_at` FROM `runs` WHERE `status` = 'succeeded' AND `ended_at` IS NOT NULL ORDER BY `ended_at` LIMIT 1);
