CREATE TABLE `controller_events` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`source` text NOT NULL,
	`source_run_id` text,
	`title` text NOT NULL,
	`text` text NOT NULL,
	`urgent` integer DEFAULT false NOT NULL,
	`state` text NOT NULL,
	`note` text,
	`tell_owner` integer DEFAULT false NOT NULL,
	`inbox_item_id` text,
	`diagnosis_id` text,
	`thread` text NOT NULL,
	`run_ids` text NOT NULL,
	`created_at` text NOT NULL,
	`started_at` text,
	`settled_at` text,
	`needs_owner_at` text,
	`queued` integer NOT NULL,
	`turn_run` text,
	`back_to` text,
	`failures` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `controller_events_project_idx` ON `controller_events` (`project_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `controller_events_item_idx` ON `controller_events` (`inbox_item_id`);