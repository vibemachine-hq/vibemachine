CREATE TABLE `account_samples` (
	`account_id` text NOT NULL,
	`at` text NOT NULL,
	`five_hour` real,
	`weekly` real,
	`limited_min` integer DEFAULT 0 NOT NULL,
	`samples` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`account_id`, `at`)
);
--> statement-breakpoint
CREATE INDEX `account_samples_at` ON `account_samples` (`at`);