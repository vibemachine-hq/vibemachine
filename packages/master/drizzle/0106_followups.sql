CREATE TABLE `followups` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`task_id` text NOT NULL,
	`kind` text NOT NULL,
	`ref_id` text NOT NULL,
	`env` text,
	`for` text NOT NULL,
	`status` text NOT NULL,
	`when` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`fired_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `followups_status_idx` ON `followups` (`status`,`project_id`);--> statement-breakpoint
CREATE INDEX `followups_task_idx` ON `followups` (`task_id`);