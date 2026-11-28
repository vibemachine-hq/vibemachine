ALTER TABLE `devices` ADD `name` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `devices` ADD `dev_path` text;--> statement-breakpoint
ALTER TABLE `devices` ADD `last_seen_at` text;