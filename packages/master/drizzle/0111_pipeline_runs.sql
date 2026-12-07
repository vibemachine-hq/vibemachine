CREATE TABLE `pipeline_run_logs` (
	`run_id` text NOT NULL,
	`step` text NOT NULL,
	`text` text NOT NULL,
	PRIMARY KEY(`run_id`, `step`),
	FOREIGN KEY (`run_id`) REFERENCES `pipeline_runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `pipeline_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`pipeline_id` text NOT NULL,
	`pipeline_name` text NOT NULL,
	`pipeline_version` integer NOT NULL,
	`project_id` text,
	`trigger` text NOT NULL,
	`vars` text NOT NULL,
	`status` text NOT NULL,
	`steps` text NOT NULL,
	`rerun_of` text,
	`from_step` text,
	`job_id` text,
	`error` text,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`started_at` text,
	`ended_at` text,
	FOREIGN KEY (`pipeline_id`) REFERENCES `pipelines`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `pipeline_runs_pipeline_idx` ON `pipeline_runs` (`pipeline_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `pipeline_runs_status_idx` ON `pipeline_runs` (`status`);