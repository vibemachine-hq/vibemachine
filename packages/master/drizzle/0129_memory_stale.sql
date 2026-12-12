ALTER TABLE `memories` ADD `stale_at` text;--> statement-breakpoint
ALTER TABLE `memories` ADD `stale_reason` text;--> statement-breakpoint
ALTER TABLE `memories` ADD `keep` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `memories` ADD `until` text;--> statement-breakpoint
ALTER TABLE `memories` ADD `until_task_id` text;--> statement-breakpoint
ALTER TABLE `memories` ADD `lane_id` text;