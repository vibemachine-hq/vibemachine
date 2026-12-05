CREATE TABLE `config_sync` (
	`project_id` text PRIMARY KEY NOT NULL,
	`base` text,
	`git_sha` text,
	`status` text DEFAULT 'ok' NOT NULL,
	`error` text,
	`item_id` text,
	`item_git` text,
	`synced_at` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
