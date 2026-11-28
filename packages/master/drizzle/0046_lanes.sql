CREATE TABLE `lanes` (
	`id` text PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`project_id` text NOT NULL,
	`key` text NOT NULL,
	`name` text NOT NULL,
	`status` text DEFAULT 'open' NOT NULL,
	`task_ids` text NOT NULL,
	`filter` text,
	`owned_paths` text NOT NULL,
	`model` text,
	`node` text,
	`justification` text NOT NULL,
	`decision_id` text,
	`paused` text,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`closed_at` text,
	`closed_reason` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lanes_project_key_uq` ON `lanes` (`project_id`,`key`);--> statement-breakpoint
CREATE INDEX `lanes_project_status` ON `lanes` (`project_id`,`status`);