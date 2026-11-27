ALTER TABLE `schedules` ADD `last_status` text;--> statement-breakpoint
ALTER TABLE `schedules` ADD `last_error` text;--> statement-breakpoint
ALTER TABLE `schedules` ADD `created_by` text DEFAULT 'owner' NOT NULL;--> statement-breakpoint
ALTER TABLE `schedules` ADD `created_at` text DEFAULT '' NOT NULL;