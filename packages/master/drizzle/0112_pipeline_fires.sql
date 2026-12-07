CREATE TABLE `pipeline_fires` (
	`pipeline_id` text NOT NULL,
	`key` text NOT NULL,
	`outcome` text NOT NULL,
	`run_id` text,
	`at` text NOT NULL,
	PRIMARY KEY(`pipeline_id`, `key`),
	FOREIGN KEY (`pipeline_id`) REFERENCES `pipelines`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `pipeline_fires_at_idx` ON `pipeline_fires` (`pipeline_id`,`at`);