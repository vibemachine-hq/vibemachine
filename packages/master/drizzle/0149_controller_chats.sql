CREATE TABLE `controller_chats` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`title` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` text NOT NULL,
	`closed_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `controller_chats_project_idx` ON `controller_chats` (`project_id`);--> statement-breakpoint
ALTER TABLE `controller_pending` ADD `chat_id` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `chat_id` text;