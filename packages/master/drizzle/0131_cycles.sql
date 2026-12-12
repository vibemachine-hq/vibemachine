CREATE TABLE `cycles` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`seq` integer NOT NULL,
	`state` text NOT NULL,
	`size` integer NOT NULL,
	`opened_at` text NOT NULL,
	`full_at` text,
	`test_started_at` text,
	`done_at` text,
	`closed_by` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cycles_project_seq_uq` ON `cycles` (`project_id`,`seq`);--> statement-breakpoint
CREATE INDEX `cycles_state_idx` ON `cycles` (`project_id`,`state`);--> statement-breakpoint
ALTER TABLE `tasks` ADD `cycle_seq` integer;