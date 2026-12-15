PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_pipeline_runs` (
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
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_pipeline_runs`("id", "version", "pipeline_id", "pipeline_name", "pipeline_version", "project_id", "trigger", "vars", "status", "steps", "rerun_of", "from_step", "job_id", "error", "created_by", "created_at", "started_at", "ended_at") SELECT "id", "version", "pipeline_id", "pipeline_name", "pipeline_version", "project_id", "trigger", "vars", "status", "steps", "rerun_of", "from_step", "job_id", "error", "created_by", "created_at", "started_at", "ended_at" FROM `pipeline_runs`;--> statement-breakpoint
DROP TABLE `pipeline_runs`;--> statement-breakpoint
ALTER TABLE `__new_pipeline_runs` RENAME TO `pipeline_runs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `pipeline_runs_pipeline_idx` ON `pipeline_runs` (`pipeline_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `pipeline_runs_status_idx` ON `pipeline_runs` (`status`);