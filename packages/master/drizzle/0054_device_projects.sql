ALTER TABLE `devices` ADD `allowed_projects` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `devices` ADD `all_projects` integer DEFAULT false NOT NULL;