CREATE TABLE `node_samples` (
	`node_id` text NOT NULL,
	`by` text NOT NULL,
	`at` text NOT NULL,
	`heartbeats` integer DEFAULT 0 NOT NULL,
	`cpu_sum` real DEFAULT 0 NOT NULL,
	`cpu_n` integer DEFAULT 0 NOT NULL,
	`cpu_max` real,
	`load_sum` real DEFAULT 0 NOT NULL,
	`load_n` integer DEFAULT 0 NOT NULL,
	`mem_used_sum` real DEFAULT 0 NOT NULL,
	`mem_n` integer DEFAULT 0 NOT NULL,
	`mem_used_max` real,
	`mem_total_mb` real,
	`disk_used_sum` real DEFAULT 0 NOT NULL,
	`disk_n` integer DEFAULT 0 NOT NULL,
	`disk_total_mb` real,
	`temp_max` real,
	PRIMARY KEY(`node_id`, `by`, `at`),
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `node_samples_by_at_idx` ON `node_samples` (`by`,`at`);