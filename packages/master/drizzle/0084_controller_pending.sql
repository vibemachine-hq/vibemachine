CREATE TABLE `controller_pending` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`text` text NOT NULL,
	`actor` text NOT NULL,
	`inbox_item_id` text,
	`reason` text NOT NULL,
	`limited_until` text,
	`redelivery` integer DEFAULT false NOT NULL,
	`owner_noted` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `controller_pending_project_idx` ON `controller_pending` (`project_id`);