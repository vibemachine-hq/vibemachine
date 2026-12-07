CREATE TABLE `diagnoses` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`kind` text NOT NULL,
	`cause` text NOT NULL,
	`title` text NOT NULL,
	`facts` text NOT NULL,
	`target` text NOT NULL,
	`status` text NOT NULL,
	`count` integer NOT NULL,
	`run_ids` text NOT NULL,
	`outcome` text,
	`note` text,
	`ref` text,
	`notice_id` text,
	`created_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`done_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `diagnoses_cause_idx` ON `diagnoses` (`project_id`,`cause`,`last_seen_at`);--> statement-breakpoint
CREATE INDEX `diagnoses_created_idx` ON `diagnoses` (`project_id`,`created_at`);