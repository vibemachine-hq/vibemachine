CREATE TABLE `git_links` (
	`id` text PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`project_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`kind` text NOT NULL,
	`number` integer NOT NULL,
	`url` text NOT NULL,
	`title` text NOT NULL,
	`state` text NOT NULL,
	`run_id` text,
	`task_ids` text DEFAULT '[]' NOT NULL,
	`head` text,
	`base` text,
	`seen` text DEFAULT '{"comment":0,"review":0}' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `git_links_repo_kind_number_uq` ON `git_links` (`repo_id`,`kind`,`number`);--> statement-breakpoint
CREATE INDEX `git_links_project_idx` ON `git_links` (`project_id`,`state`);--> statement-breakpoint
ALTER TABLE `repos` ADD `integration` text DEFAULT 'direct' NOT NULL;--> statement-breakpoint
ALTER TABLE `repos` ADD `issue_sync` integer DEFAULT false NOT NULL;