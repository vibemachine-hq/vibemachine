CREATE TABLE `chat_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`run_id` text NOT NULL,
	`kind` text NOT NULL,
	`spec` text NOT NULL,
	`state` text NOT NULL,
	`answer` text,
	`summary` text,
	`resolved_by` text,
	`delivered_to` text,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`resolved_at` text,
	`expires_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `chat_requests_run_idx` ON `chat_requests` (`run_id`);--> statement-breakpoint
CREATE INDEX `chat_requests_state_idx` ON `chat_requests` (`state`);