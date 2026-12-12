CREATE TABLE `flaky_tests` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`file` text NOT NULL,
	`name` text NOT NULL,
	`occurrences` integer DEFAULT 0 NOT NULL,
	`first_seen_at` text NOT NULL,
	`last_seen_at` text NOT NULL,
	`runs` text NOT NULL,
	`last_error` text,
	`task_id` text,
	`quarantined` integer DEFAULT false NOT NULL,
	`quarantined_by` text,
	`quarantined_at` text,
	`quarantine_reason` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `flaky_tests_test_uq` ON `flaky_tests` (`project_id`,`file`,`name`);--> statement-breakpoint
CREATE INDEX `flaky_tests_seen_idx` ON `flaky_tests` (`project_id`,`last_seen_at`);