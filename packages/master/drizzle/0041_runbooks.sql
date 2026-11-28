CREATE TABLE `runbooks` (
	`id` text PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`prompt` text NOT NULL,
	`inputs` text NOT NULL,
	`requires` text NOT NULL,
	`expected_result` text DEFAULT '' NOT NULL,
	`policy` text DEFAULT 'ask' NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`last_run_id` text,
	`last_run_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `runbooks_project_name_idx` ON `runbooks` (`project_id`,`name`);