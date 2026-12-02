ALTER TABLE `devices` ADD `share` text DEFAULT 'exclusive' NOT NULL;--> statement-breakpoint
ALTER TABLE `devices` ADD `max_shared_runs` integer;--> statement-breakpoint
ALTER TABLE `devices` ADD `shared_run_ids` text DEFAULT '[]' NOT NULL;