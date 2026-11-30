ALTER TABLE `nodes` ADD `mounts` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `nodes` ADD `env` text DEFAULT '[]' NOT NULL;