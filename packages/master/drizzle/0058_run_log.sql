CREATE TABLE `run_log` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`run_id` text NOT NULL,
	`step` text NOT NULL,
	`state` text NOT NULL,
	`at` text NOT NULL,
	`duration_ms` integer,
	`source` text NOT NULL,
	`detail` text,
	`output` text,
	`hint` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `run_log_run_idx` ON `run_log` (`run_id`,`seq`);