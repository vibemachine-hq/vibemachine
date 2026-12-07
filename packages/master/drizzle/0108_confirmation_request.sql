ALTER TABLE `confirmations` ADD `request` text;--> statement-breakpoint
ALTER TABLE `confirmations` ADD `state` text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE `confirmations` ADD `result` text;--> statement-breakpoint
ALTER TABLE `confirmations` ADD `reason` text;--> statement-breakpoint
ALTER TABLE `confirmations` ADD `job_id` text;--> statement-breakpoint
ALTER TABLE `confirmations` ADD `finished_at` text;--> statement-breakpoint
ALTER TABLE `confirmations` ADD `delivered_at` text;--> statement-breakpoint
CREATE INDEX `confirmations_job_idx` ON `confirmations` (`job_id`);