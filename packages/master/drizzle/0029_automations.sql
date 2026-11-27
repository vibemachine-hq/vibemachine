CREATE TABLE `automation_executions` (
	`id` text PRIMARY KEY NOT NULL,
	`automation_id` text NOT NULL,
	`event_seq` integer NOT NULL,
	`event_type` text NOT NULL,
	`project_id` text,
	`status` text NOT NULL,
	`result` text,
	`error` text,
	`started_at` text NOT NULL,
	`ended_at` text,
	FOREIGN KEY (`automation_id`) REFERENCES `automations`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `automation_executions_event_uq` ON `automation_executions` (`automation_id`,`event_seq`);--> statement-breakpoint
CREATE INDEX `automation_executions_started_idx` ON `automation_executions` (`automation_id`,`started_at`);--> statement-breakpoint
CREATE TABLE `automations` (
	`id` text PRIMARY KEY NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`project_id` text,
	`name` text NOT NULL,
	`enabled` integer DEFAULT true NOT NULL,
	`when` text NOT NULL,
	`then` text NOT NULL,
	`max_per_hour` integer DEFAULT 20 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `automations_project_idx` ON `automations` (`project_id`);