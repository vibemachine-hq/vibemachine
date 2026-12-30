CREATE TABLE `build_installs` (
	`id` text PRIMARY KEY NOT NULL,
	`build_id` text NOT NULL,
	`kind` text NOT NULL,
	`target` text NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`at` text NOT NULL,
	`by` text NOT NULL,
	FOREIGN KEY (`build_id`) REFERENCES `builds`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `build_installs_build_idx` ON `build_installs` (`build_id`);--> statement-breakpoint
CREATE TABLE `builds` (
	`id` text PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`project_id` text NOT NULL,
	`package` text NOT NULL,
	`number` integer NOT NULL,
	`build_version` text,
	`repo` text,
	`commit` text,
	`run_id` text,
	`artifact_id` text,
	`file` text,
	`image` text,
	`task_ids` text NOT NULL,
	`tests` text DEFAULT 'unknown' NOT NULL,
	`channel` text NOT NULL,
	`recommended` integer DEFAULT false NOT NULL,
	`notes` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	`created_by` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`artifact_id`) REFERENCES `artifacts`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `builds_number_ux` ON `builds` (`project_id`,`package`,`number`);--> statement-breakpoint
CREATE UNIQUE INDEX `builds_recommended_ux` ON `builds` (`project_id`,`package`,`channel`) WHERE recommended = 1;--> statement-breakpoint
CREATE INDEX `builds_artifact_idx` ON `builds` (`artifact_id`);