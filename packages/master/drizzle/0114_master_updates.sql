CREATE TABLE `master_updates` (
	`id` text PRIMARY KEY NOT NULL,
	`at` text NOT NULL,
	`from_build` text,
	`to_build` text NOT NULL,
	`source` text NOT NULL,
	`project_id` text,
	`repo` text,
	`merges` integer DEFAULT 0 NOT NULL,
	`tasks` text NOT NULL,
	`inbox_id` text
);
--> statement-breakpoint
CREATE INDEX `master_updates_at_ix` ON `master_updates` (`at`);