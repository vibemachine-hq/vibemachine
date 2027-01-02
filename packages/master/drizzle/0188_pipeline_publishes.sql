CREATE TABLE `pipeline_publishes` (
	`run_id` text NOT NULL,
	`step` text NOT NULL,
	`project_id` text NOT NULL,
	`repo_id` text NOT NULL,
	`remote` text NOT NULL,
	`branch` text NOT NULL,
	`base` text,
	`commit_sha` text,
	`tag` text,
	`state` text NOT NULL,
	`at` text NOT NULL,
	PRIMARY KEY(`run_id`, `step`),
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`repo_id`) REFERENCES `repos`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `pipeline_publishes_repo_idx` ON `pipeline_publishes` (`repo_id`,`branch`);