CREATE TABLE `git_proxy_grants` (
	`hash` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`node` integer NOT NULL,
	`scope` text NOT NULL,
	`project_id` text,
	`branch` text,
	`expires_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `git_proxy_grants_session` ON `git_proxy_grants` (`session_id`,`node`);--> statement-breakpoint
CREATE TABLE `run_git_env` (
	`run_id` text PRIMARY KEY NOT NULL,
	`value_enc` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
