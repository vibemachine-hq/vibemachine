CREATE TABLE `pipelines` (
	`id` text PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`project_id` text,
	`name` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`triggers` text NOT NULL,
	`rules` text NOT NULL,
	`vars` text NOT NULL,
	`secrets` text NOT NULL,
	`steps` text NOT NULL,
	`rollback_steps` text NOT NULL,
	`approval` integer DEFAULT false NOT NULL,
	`runs_may_run` integer DEFAULT false NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pipelines_project_name_uq` ON `pipelines` (`project_id`,`name`);