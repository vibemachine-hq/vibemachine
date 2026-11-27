CREATE TABLE `git_providers` (
	`name` text PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`kind` text NOT NULL,
	`url` text,
	`owner` text,
	`token_secret` text,
	`is_default` integer DEFAULT false NOT NULL,
	`env` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `projects` ADD `git_provider` text;