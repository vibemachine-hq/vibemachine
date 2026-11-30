CREATE TABLE `pause_points` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`trigger` text NOT NULL,
	`label` text NOT NULL,
	`focus` integer DEFAULT false NOT NULL,
	`allow` text NOT NULL,
	`recurring` integer DEFAULT false NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`fired_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `pause_points_project_idx` ON `pause_points` (`project_id`);